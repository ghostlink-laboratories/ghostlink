/** Owner actions on a real validator: what a sweep leaves behind, an expired proof, and the timelock. */
import assert from "node:assert/strict";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { TIMELOCK_MIN_SLOTS, TIMELOCK_SECS, bytesToHex, policyHash, type Policy } from "@ghostlink/common";
import { RelayerRequestError, SweepIncompleteError, type GhostLink, type GhostLinkInstruction, type OwnerActionParams, type OwnerAuthorization } from "@ghostlink/sdk";
import { TOKEN, ataAddress, createAtaIdempotentIx, initializeMint2Ix, mintToIx } from "@ghostlink/service-kit";

/** programs/pocket/src/state.rs PocketError, as a transaction reports it. */
const TIMELOCK_ACTIVE = 6036, OWNER_PROOF_EXPIRED = 6051;

export interface OwnerActionDrill {
  connection: Connection; payer: Keypair; wallet: Keypair; pocket: PublicKey; policy: Policy; gl: GhostLink;
  identity: OwnerActionParams["identity"]; witness: OwnerActionParams["witness"];
  send(instructions: TransactionInstruction[], signers: Keypair[]): Promise<unknown>;
  web3(instructions: GhostLinkInstruction[]): TransactionInstruction[];
}

/** The program's error code when `payer` sends these instructions now, or undefined if they would succeed. */
async function refusal(x: OwnerActionDrill, instructions: TransactionInstruction[]): Promise<number | undefined> {
  const tx = new Transaction({ feePayer: x.payer.publicKey, ...await x.connection.getLatestBlockhash("confirmed") }).add(...instructions);
  tx.sign(x.payer);
  const { err } = (await x.connection.simulateTransaction(tx)).value;
  if (!err) return undefined;
  const code = (err as { InstructionError?: [number, { Custom?: number }] }).InstructionError?.[1].Custom;
  if (code === undefined) throw new Error(`refused for another reason: ${JSON.stringify(err)}`);
  return code;
}

/** A sweep of two tokens, one of them frozen by its issuer: the other goes home, and the SDK names the frozen one. */
export async function exerciseFrozenSweep(x: OwnerActionDrill): Promise<void> {
  const { connection, payer, wallet, pocket, gl, send } = x;
  const [frozen, plain] = [Keypair.generate(), Keypair.generate()].map(mint =>
    ({ mint, source: ataAddress(pocket, mint.publicKey), home: ataAddress(wallet.publicKey, mint.publicKey) })) as [Held, Held];
  type Held = { mint: Keypair; source: PublicKey; home: PublicKey };
  const lamports = await connection.getMinimumBalanceForRentExemption(82);
  for (const { mint, source } of [frozen, plain]) {
    const initialize = initializeMint2Ix(mint.publicKey, 6, payer.publicKey);
    // The builder makes a mint without a freeze authority; this one gets the payer.
    if (mint === frozen.mint) initialize.data = Buffer.concat([initialize.data.subarray(0, 34), Buffer.from([1]), payer.publicKey.toBuffer()]);
    await send([SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: mint.publicKey, lamports, space: 82, programId: TOKEN }),
      initialize, createAtaIdempotentIx(payer.publicKey, pocket, mint.publicKey), mintToIx(mint.publicKey, source, payer.publicKey, 1_000_000n)], [mint]);
  }
  /** SPL FreezeAccount is instruction 10, ThawAccount 11. */
  const setFrozen = (on: boolean) => send([new TransactionInstruction({ programId: TOKEN, data: Buffer.from([on ? 10 : 11]), keys: [
    { pubkey: frozen.source, isSigner: false, isWritable: true }, { pubkey: frozen.mint.publicKey, isSigner: false, isWritable: false },
    { pubkey: payer.publicKey, isSigner: true, isWritable: false }] })], []);
  await setFrozen(true);

  const pairs = (held: Held[]) => held.map(h => ({ source: h.source.toBytes(), mint: h.mint.publicKey.toBytes() }));
  const prove = () => gl.proveOwnerAction({ identity: x.identity, witness: x.witness, action: "sweep" });
  const incomplete = await gl.submitOwnerAction(await prove(), { tokenPairs: pairs([frozen, plain]) }).then(
    () => { throw new Error("a sweep that left a frozen account behind was reported as complete"); }, (error: unknown) => error);
  if (!(incomplete instanceof SweepIncompleteError)) throw incomplete;
  assert.deepEqual(incomplete.notSwept, [{ source: frozen.source.toBase58(), mint: frozen.mint.publicKey.toBase58(), state: "frozen", amount: 1_000_000n }]);
  assert(incomplete.message.includes(`${frozen.source.toBase58()} (frozen by the token's issuer)`), incomplete.message);
  assert.equal(incomplete.receipt.tokenPairs?.find(p => p.source === frozen.source.toBase58())?.skipped, "frozen");
  assert.equal(await connection.getAccountInfo(plain.source, "confirmed"), null);
  assert.equal((await connection.getTokenAccountBalance(plain.home, "confirmed")).value.amount, "1000000");
  assert.equal((await connection.getTokenAccountBalance(frozen.source, "confirmed")).value.amount, "1000000");

  await setFrozen(false);
  await gl.submitOwnerAction(await prove(), { tokenPairs: pairs([frozen]) });
  assert.equal(await connection.getAccountInfo(frozen.source, "confirmed"), null);
  assert.equal((await connection.getTokenAccountBalance(frozen.home, "confirmed")).value.amount, "1000000");
  console.log("✓ a sweep brought one token home and named the other, frozen account; after it was released a second sweep brought that home too");
}

/** Proves a sweep that is good for a minute, and shows that the program would accept it now. */
export async function shortLivedSweep(x: OwnerActionDrill): Promise<OwnerAuthorization> {
  const sweep = await x.gl.proveOwnerAction({ identity: x.identity, witness: x.witness, action: "sweep", validForSecs: 60 });
  assert.equal(await refusal(x, x.web3(x.gl.ownerActionInstructions(sweep, { payer: x.payer.publicKey.toBytes() }))), undefined);
  return sweep;
}

/** Waits for the cluster clock to pass the proof's time; then the program and the relayer both refuse it. */
export async function exerciseExpiredProof(x: OwnerActionDrill, sweep: OwnerAuthorization): Promise<void> {
  const deadline = Date.now() + 120_000;
  while ((await x.gl.clusterClock()).unixTimestamp <= sweep.validUntil) {
    if (Date.now() > deadline) throw new Error("the cluster clock did not pass the proof's time");
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  assert.equal(await refusal(x, x.web3(x.gl.ownerActionInstructions(sweep, { payer: x.payer.publicKey.toBytes() }))), OWNER_PROOF_EXPIRED);
  const paid = await x.connection.getBalance(x.payer.publicKey, "confirmed");
  // The SDK sends it on, so this is the relayer's own answer after it simulated the transaction.
  await assert.rejects(() => x.gl.submitOwnerAction(sweep, { timeoutMs: 10_000 }),
    (error: unknown) => error instanceof RelayerRequestError && error.status === 422 && error.code === "simulation_failed");
  assert.equal(await x.connection.getBalance(x.payer.publicKey, "confirmed"), paid, "the relayer paid for a proof the program refuses");
  console.log("✓ an owner proof that was good for one minute was accepted before and refused after it, at no cost to the relayer");
}

/** A policy change through app-submitted SDK instructions: staged, too early to execute, cancelled. */
export async function exercisePolicyChange(x: OwnerActionDrill): Promise<void> {
  const { gl, identity, witness, pocket, policy, send, web3 } = x, payer = x.payer.publicKey.toBytes();
  const hash = (p: Policy) => bytesToHex(policyHash(p)), tighter: Policy = { ...policy, dailyCapUsdE6: policy.dailyCapUsdE6 / 2n };
  const before = (await gl.pocketState(pocket.toBytes()))!;
  const proposal = await gl.proveOwnerAction({ identity, witness, action: "propose", change: { policy: tighter } });
  await send(web3(gl.ownerActionInstructions(proposal, { payer })), []);
  const clock = await gl.clusterClock(), staged = (await gl.pocketState(pocket.toBytes()))!, pending = staged.pending;
  assert(pending && "policy" in pending.change && hash(pending.change.policy) === hash(tighter), "the proposed policy was not staged");
  assert.equal(pending.id, before.changeCount); assert.equal(proposal.changeId, pending.id); assert.equal(staged.changeCount, pending.id + 1n);
  assert.equal(pending.executableFromSlot, pending.proposedSlot + TIMELOCK_MIN_SLOTS);
  assert(pending.executableAt > clock.unixTimestamp && pending.executableAt <= clock.unixTimestamp + TIMELOCK_SECS);
  assert.equal(hash(staged.policy), hash(policy));
  // Anybody may send this, and nobody can make it land before both waits are over.
  assert.equal(await refusal(x, web3(gl.executeChangeInstructions(pocket.toBytes(), payer))), TIMELOCK_ACTIVE);

  await send(web3(gl.ownerActionInstructions(await gl.proveOwnerAction({ identity, witness, action: "cancel" }), { payer })), []);
  const after = (await gl.pocketState(pocket.toBytes()))!;
  assert.equal(after.pending, undefined); assert.equal(after.changeCount, pending.id + 1n); assert.equal(hash(after.policy), hash(policy));
  console.log("✓ app-submitted owner proofs staged a policy change; executing it was refused as too early, and it was cancelled");
}
