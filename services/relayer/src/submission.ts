import { Connection, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import { relayerRequestDigest, type RelayerRoute } from "@ghostlink/common";
import { assertDeploymentGenesis } from "@ghostlink/common";
import { DEPLOYMENT, HttpError, POCKET, REGISTRY, CENSUS } from "@ghostlink/service-kit";
import bs58 from "bs58";
import { neverLanded } from "./expiry.js";
import { RelayerJournal, type RelayerPacket, type RelayerReceipt, type RelayerRecord, type RelayerWork } from "./journal.js";

/** Bound to exact JSON content, independent of object-key ordering. Proof regeneration is a new request. */
export function requestIdentity(route: string, request: Record<string, unknown>) {
  const { requestIdHex } = request;
  const digest = relayerRequestDigest(route as RelayerRoute, request);
  if (route === "/snapshot" && requestIdHex === undefined) throw new Error("snapshot requires a requestIdHex reused only for retries");
  const id = requestIdHex ?? digest;
  if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) throw new Error("requestIdHex must be 32 bytes of lowercase hex");
  return { id, digest };
}
function context(slot: number, minimum = 0): number {
  if (!Number.isSafeInteger(slot) || slot < minimum) throw new Error("stale relayer context"); return slot;
}
export function validateRelayerPacket(packet: RelayerPacket, payer: string): Transaction {
  const bytes = Buffer.from(packet.rawBase64, "base64"), tx = Transaction.from(bytes);
  if (bytes.length > 1232 || bytes.toString("base64") !== packet.rawBase64 || !tx.verifySignatures() ||
    !tx.feePayer?.equals(new PublicKey(payer)) || tx.recentBlockhash !== packet.blockhash ||
    bs58.encode(tx.signature!) !== packet.signature) throw new Error("relayer packet identity mismatch");
  context(packet.minContextSlot); context(packet.lastValidBlockHeight);
  return tx;
}

export class RelayerSubmission {
  constructor(private readonly chain: Connection, readonly journal: RelayerJournal,
    private readonly minimumReserveLamports = 50_000_000n, private readonly preparationGuard: (work: RelayerWork) => void = () => {}) {
    if (minimumReserveLamports < 0n) throw new Error("invalid relayer reserve");
    if (journal.scope.pocket !== POCKET.toBase58() || journal.scope.registry !== REGISTRY.toBase58() || journal.scope.census !== CENSUS.toBase58()) throw new Error("relayer journal program mismatch");
    assertDeploymentGenesis(DEPLOYMENT, journal.scope.genesisHash);
  }
  #validate(packet: RelayerPacket): Transaction {
    return validateRelayerPacket(packet, this.journal.scope.payer);
  }
  /**
   * Proofs and signatures inside the instructions are only checked on chain, and a preflight
   * failure after the reservation would keep its fee/rent charged with no landing transaction.
   * So the exact signed message must simulate cleanly before anything is reserved. As in the
   * solver, the provider gets that message with zeroed signatures and sigVerify off: no
   * broadcastable transaction leaves this process before its journal record exists. The payer
   * and auxiliary signatures were already verified locally.
   */
  async #simulate(packet: RelayerPacket, signed: Transaction): Promise<void> {
    const unsigned = VersionedTransaction.deserialize(Buffer.from(packet.rawBase64, "base64"));
    unsigned.signatures = unsigned.signatures.map(signature => new Uint8Array(signature.length));
    if (!Buffer.from(unsigned.message.serialize()).equals(signed.serializeMessage())) throw new Error("relayer simulation message mismatch");
    let failed: boolean;
    try {
      const result = await this.chain.simulateTransaction(unsigned, { commitment: "confirmed", minContextSlot: packet.minContextSlot,
        sigVerify: false, replaceRecentBlockhash: false });
      context(result.context.slot, packet.minContextSlot);
      if ("replacementBlockhash" in result.value && result.value.replacementBlockhash) throw new Error("substituted simulation blockhash");
      failed = result.value.err !== null;
    } catch { throw new HttpError(503, "transaction simulation unavailable; nothing was reserved; retry the same request"); }
    if (failed) throw new HttpError(422, "transaction failed simulation; nothing was reserved or broadcast");
  }
  async #genesis() {
    if (await this.chain.getGenesisHash() !== this.journal.scope.genesisHash) throw new Error("relayer chain mismatch");
  }
  async status(id: string): Promise<RelayerReceipt> {
    const record = this.journal.get(id); if (!record) throw new Error("relayer operation not found");
    const base = { requestIdHex: id, signature: record.packet?.signature, tokenPairs: record.packet?.tokenPairs };
    try {
      await this.#genesis();
      if (!record.packet || record.expired || record.observation.confirmationStatus === "finalized") return record.observation;
      this.#validate(record.packet);
      const response = await this.chain.getSignatureStatuses([record.packet.signature], { searchTransactionHistory: true });
      const slot = context(response.context.slot, record.observedSlot);
      if (response.value.length !== 1) throw new Error("invalid relayer signature response");
      const status = response.value[0];
      if (status && ["confirmed", "finalized"].includes(status.confirmationStatus ?? "")) {
        context(status.slot, record.packet.minContextSlot);
        if (status.slot > slot) throw new Error("invalid relayer status context");
        return this.journal.observe(id, { ...base, state: status.err === null ? status.confirmationStatus as "confirmed" | "finalized" : "failed",
          slot: status.slot, confirmationStatus: status.confirmationStatus as "confirmed" | "finalized" }, slot);
      }
      // Signature statuses answer at the processed head, which the confirmed head trails. Height
      // is a confirmed read, so its floor is the packet's own confirmed slot, never that one.
      const height = context(await this.chain.getBlockHeight({ commitment: "confirmed", minContextSlot: record.packet.minContextSlot }));
      if (height <= record.packet.lastValidBlockHeight) return this.journal.observe(id, { ...base, state: "pending" }, slot);
      const observed = this.journal.observe(id, { ...base, state: "unknown", reason: "blockhash_expired_outcome_unavailable" }, slot);
      if (status || observed.confirmationStatus) return observed;
      const absentAt = await neverLanded(this.chain, record.packet);
      return absentAt === undefined ? observed : this.journal.expire(id, absentAt);
    } catch { return { ...base, state: "unknown", reason: "rpc_or_journal_evidence_unavailable" }; }
  }
  /** `admit` may still refuse a new packet that simulated cleanly, just before money is reserved for it. */
  async submit(id: string, digest: string, prepare: () => Promise<RelayerPacket>, work: RelayerWork = "general", admit: () => void = () => {}): Promise<RelayerReceipt> {
    this.journal.assertSubmissionAllowed();
    await this.#genesis(); this.journal.checkWritable();
    const claim = this.journal.claim(id, digest, work); let record: RelayerRecord = claim.record;
    if (claim.token) {
      try {
        this.preparationGuard(work); const packet = await prepare();
        await this.#simulate(packet, this.#validate(packet)); // Refusal releases the claim below: no reservation, no record.
        const balance = await this.chain.getBalanceAndContext(new PublicKey(this.journal.scope.payer), { commitment: "confirmed", minContextSlot: packet.minContextSlot });
        context(balance.context.slot, packet.minContextSlot);
        if (!Number.isSafeInteger(balance.value) || balance.value < 0) throw new Error("invalid relayer payer balance");
        this.preparationGuard(work); admit();
        record = this.journal.prepare(id, claim.token, packet, { balanceLamports: BigInt(balance.value), slot: balance.context.slot, minimumReserveLamports: this.minimumReserveLamports });
      }
      catch (e) { this.journal.release(id, claim.token); throw e; }
    }
    if (!record.packet) return record.observation;
    const receipt = await this.status(id);
    if (receipt.state !== "pending") return receipt;
    const packet = record.packet;
    try {
      // The journal is immutable after preparation: repeated requests cannot select new blockhashes or sweep accounts.
      // Preflight is a confirmed read too: a processed floor here gets the packet refused instead of broadcast.
      const ack = await this.chain.sendRawTransaction(Buffer.from(packet.rawBase64, "base64"), {
        maxRetries: 0, skipPreflight: false, preflightCommitment: "confirmed", minContextSlot: packet.minContextSlot,
      });
      if (ack !== packet.signature) return { ...receipt, state: "unknown", reason: "rpc_signature_mismatch" };
      const abort = new AbortController(), timeout = setTimeout(() => abort.abort(), 8000);
      try { await this.chain.confirmTransaction({ signature: packet.signature, blockhash: packet.blockhash,
        lastValidBlockHeight: packet.lastValidBlockHeight, abortSignal: abort.signal }, "confirmed"); }
      finally { clearTimeout(timeout); abort.abort(); }
    } catch { /* Outcome stays tied to the durable packet even when the reply is lost. */ }
    return this.status(id);
  }
}
