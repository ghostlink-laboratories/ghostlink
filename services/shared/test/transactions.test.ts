/** Reading GhostLink's own instructions out of a confirmed transaction, with and without a complete log. */
import { describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionMessage, AddressLookupTableAccount, type TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import { conservativePolicy } from "@ghostlink/common";
import {
  BorshWriter, CENSUS, LOG_TRUNCATED, POCKET, REGISTRY, bindingPda, cancelChangeIx, censusFeeVaultPda, decodeLogs, eventDisc, executeChangeIx, fillBeginIx, fillEndIx,
  frameAsProgramLogs, ghostLinkInstructions, initializeIx, instructionFacts, openSessionIx, parseLogOverrides, pocketPda, proposeChangeIx, readBindingAccount,
  UnreadableTransactionError, readListedTransaction, readTransaction, registerIx, revokeSessionIx, setSnapshotFeeIx, snapshotIx, sweepHomeIx, withdrawSnapshotFeesIx, writeChange,
} from "../src/index.js";

/** The policies below need price feeds to be able to trade. */
const FEEDS = [1, 2].map(b => ({ mint: new Uint8Array(32).fill(b), feedId: new Uint8Array(32).fill(b + 2), decimals: 6 }));

const key = () => Keypair.generate().publicKey, payer = key(), blockhash = key().toBase58();
const legacy = (instructions: TransactionInstruction[], logMessages: string[] | null = []) => ({
  transaction: { signatures: [], message: new Transaction({ feePayer: payer, recentBlockhash: blockhash }).add(...instructions).compileMessage() },
  meta: { err: null, logMessages } as any,
});
const revoked = (pocket: PublicKey) => frameAsProgramLogs(POCKET.toBase58(), ["Program data: " + Buffer.concat([eventDisc("SessionRevoked"), pocket.toBuffer()]).toString("base64")]);
const revoke = (pocket: PublicKey) => revokeSessionIx({ payer, pocket, auth: {} });
const naming = (program: PublicKey) => { const ix = SystemProgram.transfer({ fromPubkey: payer, toPubkey: key(), lamports: 1 }); ix.keys.push({ pubkey: program, isSigner: false, isWritable: false }); return ix; };
const system = [`Program ${SystemProgram.programId} invoke [1]`, `Program ${SystemProgram.programId} success`];

describe("log framing", () => {
  it.each(["success", "failed: custom program error: 0x1", "invoke [1]", "invoke [2]"])("is not confused by a program that logs %j", text => {
    const pocket = key(), other = key().toBase58();
    const logs = [...frameAsProgramLogs(other, [`Program log: ${text}`]), ...revoked(pocket)];
    expect(decodeLogs(logs)).toEqual([{ kind: "SessionRevoked", pocket: pocket.toBase58() }]);
    expect(readTransaction({ ...legacy([naming(REGISTRY), revoke(pocket)]), meta: { logMessages: [...frameAsProgramLogs(other, [`Program log: ${text}`]), ...revoked(pocket)] } as any })
      .map(record => record.events)).toEqual([decodeLogs(logs)]);
  });
});

describe("GhostLink instructions of a transaction", () => {
  it("ignores a transaction that only names a GhostLink program, whatever its log says or lacks", () => {
    for (const logs of [null, [LOG_TRUNCATED], ["Program log: Log truncated"], ["x".repeat(100_000)], revoked(key())]) {
      expect(readTransaction(legacy([naming(REGISTRY), naming(POCKET)], logs))).toEqual([]);
    }
  });
  it("resolves accounts from lookup tables", () => {
    const pocket = key(), table = new AddressLookupTableAccount({ key: key(), state: { deactivationSlot: 0n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [key(), pocket] } });
    const message = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: [revoke(pocket)] }).compileToV0Message([table]);
    expect(message.staticAccountKeys.some(k => k.equals(pocket))).toBe(false);
    const tx = { transaction: { signatures: [], message }, meta: { logMessages: revoked(pocket), loadedAddresses: { writable: [pocket], readonly: [] } } as any };
    expect(ghostLinkInstructions(tx)[0]!.accounts[1]).toBe(pocket.toBase58());
    expect(() => ghostLinkInstructions({ ...tx, meta: { logMessages: [] } as any })).toThrow(/unknown account/);
  });
  it("keeps the events before a cut log and reports what comes after as missing", () => {
    const [a, b, c] = [key(), key(), key()], instructions = [revoke(a), naming(CENSUS), revoke(b), revoke(c)];
    const read = (logs: string[]) => readTransaction(legacy(instructions, logs)).map(r => r.events?.map(e => "pocket" in e && e.pocket) ?? null);
    const full = [...revoked(a), ...system, ...revoked(b), ...revoked(c)];
    expect(read(full)).toEqual([[a.toBase58()], [b.toBase58()], [c.toBase58()]]);
    expect(read([...revoked(a), ...system, revoked(b)[0]!, LOG_TRUNCATED])).toEqual([[a.toBase58()], null, null]);
    // Lines after the marker have gaps, so they are never paired with an instruction.
    expect(read([...revoked(a), LOG_TRUNCATED, ...revoked(c)])).toEqual([[a.toBase58()], null, null]);
    expect(read([...revoked(a), `Program log: ${"x".repeat(70_000)}`])).toEqual([[a.toBase58()], null, null]);
    expect(read([...frameAsProgramLogs(POCKET.toBase58(), ["Program log: Log truncated", revoked(a)[1]!]), ...full.slice(3)])).toHaveLength(3);
  });
  it("refuses a log that is absent, inconsistent or belongs to other instructions", () => {
    const pocket = key();
    for (const [logs, reason] of [[null, /unavailable/], [[], /do not match/], [[revoked(pocket)[0]!], /before invocation completion/], [[...revoked(pocket), ...revoked(pocket)], /do not match/],
      [frameAsProgramLogs(REGISTRY.toBase58(), []), /do not match/], [frameAsProgramLogs(POCKET.toBase58(), ["Program data: aGVsbG8gd29ybGQ="]), /unknown or malformed/]] as const) {
      expect(() => readTransaction(legacy([revoke(pocket)], logs as string[] | null))).toThrow(reason);
    }
  });
});

it("names the transaction when a reply is absent, another one, failed or unreadable", () => {
  const pocket = key(), good = { ...legacy([revoke(pocket)], revoked(pocket)), slot: 7 } as any; good.transaction.signatures = ["S"];
  expect(readListedTransaction("S", 7, good)).toHaveLength(1);
  for (const [tx, reason] of [[null, /metadata/], [{ ...good, meta: null }, /metadata/], [{ ...good, slot: 8 }, /identity or slot/], [{ ...good, transaction: { ...good.transaction, signatures: ["T"] } }, /identity or slot/],
    [{ ...good, meta: { ...good.meta, err: "failed" } }, /status contradicts/], [{ ...good, meta: { ...good.meta, err: undefined } }, /status contradicts/], [{ ...good, meta: { ...good.meta, logMessages: null } }, /logs unavailable/]] as const) {
    const read = () => readListedTransaction("S", 7, tx as any);
    expect(read).toThrow(UnreadableTransactionError); expect(read).toThrow(/^transaction S cannot be read: /); expect(read).toThrow(reason);
  }
});

describe("facts read from an instruction", () => {
  const read = (instruction: TransactionInstruction) => instructionFacts(ghostLinkInstructions(legacy([instruction]))[0]!);
  const proof = { proofA: new Uint8Array(64), proofB: new Uint8Array(128), proofC: new Uint8Array(64), registryRoot: new Uint8Array(32), validUntil: 1_800_001_800n };
  it("matches what the instruction builders wrote", () => {
    const wallet = key(), holding = key(), pocket = key(), home = key(), commitment = Uint8Array.from(randomBytes(32)), appId = Uint8Array.from(randomBytes(32));
    const name = pocket.toBase58();
    expect(read(registerIx(payer, wallet, commitment))).toEqual({ kind: "Registered", wallet: wallet.toBase58(), commitment, binding: bindingPda(wallet).toBase58() });
    expect(read(snapshotIx(payer, wallet, holding, 5n))).toEqual({ kind: "SnapshotTaken", payer: payer.toBase58(), wallet: wallet.toBase58(),
      holding: holding.toBase58(), feeVault: censusFeeVaultPda().toBase58() });
    expect(read(openSessionIx(payer, { ...proof, censusRoot: new Uint8Array(32), domainHash: new Uint8Array(32), appId, mint: key(), threshold: 1n, minSlot: 2n,
      claimHoldings: true, sessionKind: 1, sessionKey: new Uint8Array(33), sessionExpirySlot: 987_654n, home, policy: conservativePolicy({ oracleFeeds: FEEDS }) })))
      .toEqual({ kind: "SessionOpened", pocket: pocketPda(appId).toBase58(), appId, sessionExpirySlot: 987_654n });
    const intent = { nonce: 7n, inMint: key(), inMax: 123n, outMint: key(), outMin: 1n, deadlineSlot: 9n, policyHash: new Uint8Array(32) };
    expect(read(fillBeginIx({ solver: payer, pocket, pocketIn: key(), solverIn: key(), pocketOut: key(), inPrice: key(), intent }))).toBeNull();
    expect(read(fillEndIx({ solver: payer, pocket, pocketOut: key(), intent }))).toEqual({ kind: "Filled", pocket: name,
      inMint: intent.inMint.toBase58(), inMax: 123n, outMint: intent.outMint.toBase58() });
    const swept = { kind: "SweptHome", pocket: name, home: home.toBase58() }, tokenPairs = [0, 1].map(() => ({ source: key(), destination: key() }));
    expect(read(sweepHomeIx({ payer, pocket, home, auth: {}, tokenPairs: [] }))).toEqual({ ...swept, sources: [], byOwner: false });
    expect(read(sweepHomeIx({ payer, pocket, home, auth: proof, tokenPairs }))).toEqual({ ...swept, sources: tokenPairs.map(pair => pair.source.toBase58()), byOwner: true });
    for (const change of [{ home }, { policy: conservativePolicy({ oracleFeeds: FEEDS }) }]) {
      const w = new BorshWriter(); writeChange(w, change); const bytes = w.out(), fact = read(proposeChangeIx({ payer, pocket, change, proof }));
      expect(fact).toEqual({ kind: "ChangeProposed", pocket: name, args: expect.any(Uint8Array) });
      if (fact?.kind !== "ChangeProposed") throw new Error("unreachable"); expect(fact.args).toHaveLength(bytes.length + 296); expect(fact.args.subarray(0, bytes.length)).toEqual(Uint8Array.from(bytes));
    }
    expect(read(cancelChangeIx({ payer, pocket, proof }))).toEqual({ kind: "ChangeCanceled", pocket: name });
    expect(read(executeChangeIx(payer, pocket))).toEqual({ kind: "ChangeExecuted", pocket: name });
    expect(read(revoke(pocket))).toEqual({ kind: "SessionRevoked", pocket: name });
    for (const quiet of [initializeIx("registry", payer), initializeIx("census", payer), setSnapshotFeeIx(payer, 1n), withdrawSnapshotFeesIx(payer, wallet, 1n)]) expect(read(quiet)).toBeNull();
  });
  it.each([REGISTRY, CENSUS, POCKET])("reads Anchor's own interface instruction to %s as one without an event", program => {
    const instruction = executeChangeIx(payer, key()), tag = Buffer.from("40f4bc78a7e9690a", "hex"); instruction.programId = program;
    for (const data of [tag, Buffer.concat([tag, randomBytes(40)])]) { instruction.data = data; expect(read(instruction)).toBeNull(); }
    for (const data of [tag.subarray(0, 7), Buffer.from(tag).reverse(), Buffer.alloc(0)]) { instruction.data = data; expect(() => read(instruction)).toThrow(/unknown GhostLink instruction/); }
  });
  it("refuses an instruction it does not know or that is too short", () => {
    const unknown = executeChangeIx(payer, key()); unknown.data = Buffer.from(randomBytes(8));
    expect(() => read(unknown)).toThrow(/unknown GhostLink instruction/);
    const short = registerIx(payer, key(), new Uint8Array(32)); short.data = short.data.subarray(0, 20);
    expect(() => read(short)).toThrow(/shorter than its layout/);
    // An owner action without its expiry has the length of an earlier program's instruction.
    for (const action of [proposeChangeIx({ payer, pocket: key(), change: { home: key() }, proof }), cancelChangeIx({ payer, pocket: key(), proof })]) {
      expect(read(action)).not.toBeNull(); action.data = action.data.subarray(0, action.data.length - 8); expect(() => read(action)).toThrow(/shorter than its layout/);
    }
  });
  it("reads a registration account and refuses anything else", () => {
    const commitment = randomBytes(32), data = Buffer.alloc(56);
    createHash("sha256").update("account:Binding").digest().copy(data, 0, 0, 8); data.writeBigUInt64LE(42n, 8); commitment.copy(data, 16); data.writeBigUInt64LE(300n, 48);
    const info = { data, owner: REGISTRY, executable: false, lamports: 1 };
    expect(readBindingAccount(info)).toEqual({ leafIndex: 42n, commitment: Uint8Array.from(commitment), slot: 300n });
    for (const bad of [null, { ...info, owner: CENSUS }, { ...info, data: data.subarray(1) }, { ...info, data: Buffer.alloc(56) }]) expect(() => readBindingAccount(bad)).toThrow(/binding/);
  });
});

it("accepts operator logs only when they are whole and keyed by a signature", () => {
  const signature = bs58.encode(randomBytes(64)), pocket = key();
  expect(parseLogOverrides(JSON.stringify({ [signature]: revoked(pocket) })).get(signature)).toEqual([{ kind: "SessionRevoked", pocket: pocket.toBase58() }]);
  expect(parseLogOverrides(JSON.stringify({ [signature]: [] })).get(signature)).toEqual([]);
  for (const bad of ["", "[]", "null", JSON.stringify({ nope: [] }), JSON.stringify({ [signature]: [...revoked(pocket), LOG_TRUNCATED] }),
    JSON.stringify({ [signature]: "text" }), JSON.stringify({ [signature]: system })]) expect(() => parseLogOverrides(bad)).toThrow();
});
