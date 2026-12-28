import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { assertDeploymentGenesis, timelockPassed } from "@ghostlink/common";
import { DEPLOYMENT, executeChangeIx, pocketPda, POCKET, readClusterClock, readPocketAccount } from "@ghostlink/service-kit";
import bs58 from "bs58";
import { CrankJournal, terminalCrankStates, type CrankAttempt } from "./journal.js";

function context(slot: number, floor = 0): number {
  if (!Number.isSafeInteger(slot) || slot < floor) throw new Error("stale crank context");
  return slot;
}
/** Names one proposal of a pocket. The id alone tells two proposals of the same change apart. */
export const proposalId = (change: { changeId: bigint | string; executableAt: bigint | string; proposedSlot: bigint | string }) =>
  [change.changeId, change.executableAt, change.proposedSlot].join(":");

/**
 * Only the recorded signed packet may be retried until finalized expiry is proved.
 *
 * Processed, confirmed and finalized slots run apart (finalized trails by about 32), so each read is
 * held only to a slot seen at its own level: signature statuses to `observedSlot` (processed), pocket
 * and blockhash reads to the packet's confirmed `minContextSlot`. Finalized reads start only once the
 * confirmed height is past the packet's last valid block, about 150 blocks after that slot.
 */
export class DurableCranker {
  #busy = new Set<string>();
  constructor(private readonly chain: Connection, private readonly payer: Keypair, readonly journal: CrankJournal) {
    if (journal.scope.payer !== payer.publicKey.toBase58() || journal.scope.pocketProgram !== POCKET.toBase58()) throw new Error("crank identity mismatch");
    assertDeploymentGenesis(DEPLOYMENT, journal.scope.genesisHash);
  }
  async #account(pocket: string, minimum: number, commitment: "confirmed" | "finalized" = "confirmed") {
    const response = await this.chain.getAccountInfoAndContext(new PublicKey(pocket), { commitment, minContextSlot: minimum });
    context(response.context.slot, minimum);
    if (!response.value) throw new Error("crank pocket unavailable");
    const account = readPocketAccount(response.value);
    if (pocketPda(account.appId).toBase58() !== pocket) throw new Error("invalid crank pocket PDA");
    return { account, slot: response.context.slot, proposal: account.pending && proposalId({ ...account.pending, changeId: account.pending.id }) };
  }
  #validate(record: CrankAttempt): void {
    const p = record.packet, bytes = Buffer.from(p.rawBase64, "base64");
    if (bytes.length > 1232 || bytes.toString("base64") !== p.rawBase64) throw new Error("invalid crank packet");
    const tx = Transaction.from(bytes);
    // Compile the expected message: a fee payer is globally writable even when the instruction marks it read-only.
    const expected = new Transaction({ feePayer: this.payer.publicKey, recentBlockhash: p.blockhash })
      .add(executeChangeIx(this.payer.publicKey, new PublicKey(record.pocket)));
    if (!tx.verifySignatures() || tx.signatures.length !== 1 || !tx.feePayer?.equals(this.payer.publicKey) ||
      tx.recentBlockhash !== p.blockhash || bs58.encode(tx.signature!) !== p.signature || !tx.serializeMessage().equals(expected.serializeMessage())) {
      throw new Error("crank packet identity mismatch");
    }
    context(p.lastValidBlockHeight); context(p.minContextSlot);
  }
  /** `live`: the chain has not seen the packet and it can still land, so the same bytes may be sent again. */
  async #reconcile(record: CrankAttempt): Promise<{ record: CrankAttempt; live: boolean }> {
    if (terminalCrankStates.includes(record.state)) return { record, live: false };
    const p = record.packet;
    const response = await this.chain.getSignatureStatuses([p.signature], { searchTransactionHistory: true });
    const slot = context(response.context.slot, record.observedSlot);
    if (response.value.length !== 1) throw new Error("invalid crank signature response");
    const status = response.value[0];
    if (status) {
      context(status.slot, p.minContextSlot);
      if (status.slot > slot) throw new Error("invalid crank signature context");
      const state = status.confirmationStatus === "finalized" ? (status.err === null ? "finalized" : "failed") :
        status.confirmationStatus === "confirmed" ? "confirmed" : "pending";
      return { record: this.journal.observe(record.pocket, p.signature, state, slot), live: false };
    }
    const waiting = (live: boolean) => ({ record: this.journal.observe(record.pocket, p.signature, "pending", slot), live });
    const height = async (commitment: "confirmed" | "finalized") => context(await this.chain.getBlockHeight({ commitment, minContextSlot: p.minContextSlot }));
    if (await height("confirmed") <= p.lastValidBlockHeight) return waiting(true);
    if (await height("finalized") <= p.lastValidBlockHeight) return waiting(false); // Too late to land, but not final yet.
    const valid = await this.chain.isBlockhashValid(p.blockhash, { commitment: "finalized", minContextSlot: p.minContextSlot });
    context(valid.context.slot, p.minContextSlot);
    if (valid.value !== false) throw new Error("conflicting crank expiry evidence");
    // The packet can never land now. With the same finalized proposal it provably did not execute it
    // (expired; replaceable). A changed or absent proposal (the owner executed or cancelled it first,
    // or our execution's status history was pruned) leaves the outcome unknown: never invent a receipt,
    // but close the moot attempt with its fee still counted, or it would block this pocket forever and
    // fill every crank admission slot.
    const current = await this.#account(record.pocket, valid.context.slot, "finalized");
    // Recorded at the processed slot of the absent status: the finalized slots above are older and must not lower that floor.
    return { record: this.journal.observe(record.pocket, p.signature, current.proposal === record.proposal ? "expired" : "superseded", slot), live: false };
  }
  async execute(pocket: string): Promise<void> {
    if (this.#busy.has(pocket)) return;
    this.#busy.add(pocket);
    try {
      if (await this.chain.getGenesisHash() !== this.journal.scope.genesisHash) throw new Error("crank genesis mismatch");
      this.journal.checkWritable();
      let record = this.journal.get(pocket);
      if (record) this.#validate(record);
      // Evaluate the current proposal before reconciling an older attempt: that attempt is then either
      // still live (blocks), replaceable (expired) or moot (superseded) and no longer blocks this change.
      const minimum = context(await this.chain.getSlot("confirmed"), record?.packet.minContextSlot ?? 0);
      const current = await this.#account(pocket, minimum);
      let live = true;
      if (record) ({ record, live } = await this.#reconcile(record));
      const { pending } = current.account; if (!pending || !current.proposal) return;
      // Neither wait can run backwards, so what the clock shows here still holds when the packet lands.
      if (!timelockPassed(pending, await readClusterClock(this.chain, "confirmed", current.slot))) return;
      // The pocket refuses a new policy while a speculative position is open. Wait for its sale instead of paying to be refused.
      if ("policy" in pending.change && current.account.speculativePositions.length) return;
      if (record && record.proposal !== current.proposal && !terminalCrankStates.includes(record.state)) return;
      if (!record || record.proposal !== current.proposal || record.state === "expired" || record.state === "superseded") {
        const latest = await this.chain.getLatestBlockhashAndContext({ commitment: "confirmed", minContextSlot: current.slot });
        context(latest.context.slot, current.slot); context(latest.value.lastValidBlockHeight);
        const tx = new Transaction({ feePayer: this.payer.publicKey, ...latest.value })
          .add(executeChangeIx(this.payer.publicKey, new PublicKey(pocket)));
        tx.sign(this.payer);
        const fee = await this.chain.getFeeForMessage(tx.compileMessage(), "confirmed");
        context(fee.context.slot, latest.context.slot);
        if (fee.value === null) throw new Error("crank fee unavailable");
        record = this.journal.prepare(pocket, current.proposal, { rawBase64: tx.serialize().toString("base64"),
          signature: bs58.encode(tx.signature!), blockhash: latest.value.blockhash,
          lastValidBlockHeight: latest.value.lastValidBlockHeight, minContextSlot: latest.context.slot }, fee.value);
        live = true;
      }
      if (!live || record.state !== "pending" || record.proposal !== current.proposal) return;
      this.#validate(record);
      // Recheck both chain state and the durable row after asynchronous preparation; another worker may have progressed.
      const fresh = await this.#account(pocket, Math.max(current.slot, record.packet.minContextSlot));
      const saved = this.journal.get(pocket);
      if (fresh.proposal !== record.proposal || saved?.packet.signature !== record.packet.signature || saved.state !== "pending") return;
      this.journal.observe(pocket, record.packet.signature, "pending", Math.max(fresh.slot, saved.observedSlot));
      const p = record.packet;
      const ack = await this.chain.sendRawTransaction(Buffer.from(p.rawBase64, "base64"), {
        maxRetries: 0, skipPreflight: false, preflightCommitment: "confirmed", minContextSlot: fresh.slot,
      });
      if (ack !== p.signature) throw new Error("crank acknowledgment mismatch");
      const abort = new AbortController(), timeout = setTimeout(() => abort.abort(), 8000);
      try { await this.chain.confirmTransaction({ signature: p.signature, blockhash: p.blockhash,
        lastValidBlockHeight: p.lastValidBlockHeight, abortSignal: abort.signal }, "confirmed"); }
      finally { clearTimeout(timeout); abort.abort(); }
      await this.#reconcile(this.journal.get(pocket)!);
    } finally { this.#busy.delete(pocket); }
  }
}
