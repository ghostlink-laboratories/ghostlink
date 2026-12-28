import { createHash, randomBytes } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { HttpError } from "@ghostlink/service-kit";
import { EncryptedSqlite } from "@ghostlink/service-kit/storage";
import type { RelayerReceipt } from "@ghostlink/common";
export type { RelayerReceipt };

export interface RelayerScope { genesisHash: string; payer: string; pocket: string; registry: string; census: string }
export interface RelayerPacket {
  rawBase64: string; signature: string; blockhash: string; lastValidBlockHeight: number; minContextSlot: number;
  feeLamports: string; rentLamports: string; tokenPairs?: RelayerReceipt["tokenPairs"];
  /**
   * What only one packet at a time may be paid to do, such as creating one pocket or revoking on
   * one pocket. The daily limits on repeats and on sweep rent count by it too.
   */
  exclusive?: string;
  /** Sweeps: what the owner proof allows, and the token accounts this packet works on. */
  sweep?: { authorization: string; sources: string[] };
}
/**
 * Which limits a request falls under. `owner` is revoking or cancelling on a pocket that already
 * exists. `sweep` is owner work too, but anyone holding a valid proof may ask for one again, so it
 * must leave revoke and cancel their part. `snapshot` is general work with its own daily total.
 */
export type RelayerWork = "general" | "snapshot" | "sweep" | "owner";
export const isOwnerWork = (work: RelayerWork) => work === "owner" || work === "sweep";
/** How the daily budget and the record limit are split. With nothing set, nothing is reserved. */
export interface RelayerLimits {
  /** Part of the daily budget, and of the payer balance behind it, that only owner work may use. */
  ownerReserve?: bigint;
  /** Retained records that only owner work may add. Sweeps must leave the unused part of one half to revoke and cancel. */
  ownerRecords?: number;
  /**
   * Rent paid for new home token accounts per rolling 24 hours. It counts as owner work and must
   * stay below the reserve; default half of the reserve, or the whole budget without one.
   */
  sweepRentBudget?: bigint;
  /**
   * The part of it one pocket may use. Default a fifth, but never less than one full sweep needs
   * while the budget allows that.
   */
  pocketSweepRent?: bigint;
  /** Packets paid for per rolling 24 hours under one `exclusive` key, so per pocket and action. Default 20. */
  dailyRepeats?: number;
  /** Snapshots paid for per rolling 24 hours. Default a fifth of the record limit. */
  dailySnapshots?: number;
}
/** Rent for the four new home token accounts that fit in one sweep (2,039,280 lamports each), rounded up. */
const FULL_SWEEP_RENT = 8_200_000n;
export interface RelayerRecord {
  id: string; digest: string; lease?: { token: string; until: number }; packet?: RelayerPacket;
  /** Absent for general work. */
  work?: "owner";
  /** The part of its work this counts under. Records written before these limits have none. */
  part?: "sweep" | "snapshot";
  chargedAt?: number; observation: RelayerReceipt;
  /** Proven never to have landed, so its charge and reservation are over. */
  expired?: true;
  /** Newest processed slot at which this signature was looked up. Never a floor for a confirmed or finalized read. */
  observedSlot: number;
}
export interface FundingEvidence { balanceLamports: bigint; slot: number; minimumReserveLamports: bigint }
const hex32 = (s: string) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const SPENDING_WINDOW_MS = 86_400_000;
/** Blocks after its own in which a blockhash can still be used. */
const BLOCKHASH_BLOCKS = 150;
/** What the totals need from one record, kept in memory so that no probe or request decrypts retained records. */
interface Entry {
  /** Fee plus rent; undefined until a packet is saved. */
  cost?: bigint;
  chargedAt?: number;
  leaseUntil?: number;
  work: RelayerWork;
  /** Rent inside `cost`, for owner work. */
  sweepRent: bigint;
  /** A balance read at or after this slot already includes the packet's final effect. */
  finalSlot?: number;
  /** Set unless the packet is proven expired. */
  exclusive?: string;
  /** Set unless the packet is proven expired or failed on chain. */
  sweep?: RelayerPacket["sweep"];
  /** Where the packet was seen confirmed or finalized. */
  landedSlot?: number;
  /** The last block height at which the packet could land. */
  lastHeight?: number;
}
function entryOf(record: RelayerRecord): Entry {
  const work = record.part ?? record.work ?? "general";
  if (!record.packet) return { leaseUntil: record.lease?.until, work, sweepRent: 0n };
  if (record.expired) return { cost: 0n, chargedAt: record.chargedAt, work, sweepRent: 0n, finalSlot: 0 };
  const { confirmationStatus, slot, state } = record.observation, final = confirmationStatus === "finalized" && Number.isSafeInteger(slot);
  // A transaction that failed for good paid its network fee and no rent.
  const rent = final && state === "failed" ? 0n : BigInt(record.packet.rentLamports);
  return { cost: BigInt(record.packet.feeLamports) + rent, chargedAt: record.chargedAt, work, sweepRent: isOwnerWork(work) ? rent : 0n,
    finalSlot: final ? slot : undefined, exclusive: record.packet.exclusive,
    sweep: state === "failed" ? undefined : record.packet.sweep,
    landedSlot: confirmationStatus && Number.isSafeInteger(slot) ? slot : undefined, lastHeight: record.packet.lastValidBlockHeight };
}
/**
 * Whether a packet was built without seeing the result of an earlier one under the same key. It
 * saw it if its own blockhash is from after the earlier one landed, or from after the last block
 * in which the earlier one could land, even when nothing has yet proven which of the two happened.
 */
const unseen = (earlier: Entry, packet: RelayerPacket) => earlier.landedSlot !== undefined
  ? earlier.landedSlot > packet.minContextSlot : packet.lastValidBlockHeight - BLOCKHASH_BLOCKS < earlier.lastHeight!;
const inWindow = (entry: Entry, now: number) => entry.chargedAt !== undefined && now - entry.chargedAt < SPENDING_WINDOW_MS;
/**
 * A record that can no longer affect spending, liquidity or a broadcast: a finalized receipt whose
 * slot this balance read covers, or a packet proven never to have landed, once a day has passed
 * since it was charged; or an expired claim that never saved a packet (nothing is sent before its
 * packet is saved). Other packets never qualify; they stay reserved until reconciled.
 */
function settled(entry: Entry, balanceSlot: number, now: number): boolean {
  if (entry.cost === undefined) return entry.leaseUntil !== undefined && entry.leaseUntil <= now;
  return entry.finalSlot !== undefined && entry.finalSlot <= balanceSlot && entry.chargedAt !== undefined && !inWindow(entry, now);
}
function journalNamespace(scope: RelayerScope): string {
  const ordered = { genesisHash: scope.genesisHash, payer: scope.payer, pocket: scope.pocket, registry: scope.registry, census: scope.census };
  for (const id of Object.values(ordered)) if (typeof id !== "string" || new PublicKey(id).toBase58() !== id) throw new Error("invalid relayer scope");
  return "ghostlink:relayer:v1:" + createHash("sha256").update(JSON.stringify(ordered)).digest("hex");
}

export class RelayerJournal {
  readonly scope: Readonly<RelayerScope>;
  readonly dailyBudget: bigint;
  readonly limits: Readonly<Required<RelayerLimits>>;
  #storage: EncryptedSqlite;
  #openedInstanceId?: string;
  #entries?: Map<string, Entry>;
  /** SQLite's counter of other connections' commits, as of `#entries`. */
  #dataVersion?: number;
  constructor(path: string, key: Uint8Array, scope: RelayerScope, dailyBudget = 2_000_000_000n,
    private readonly clock = Date.now, private readonly maximumRecords = 10_000,
    private readonly mode: "active" | "maintenance" = "active", existing = false, limits: RelayerLimits = {}) {
    this.scope = Object.freeze({ genesisHash: scope.genesisHash, payer: scope.payer, pocket: scope.pocket, registry: scope.registry, census: scope.census }); this.dailyBudget = dailyBudget;
    if (dailyBudget < 0n || !Number.isSafeInteger(maximumRecords) || maximumRecords < 1) throw new Error("invalid relayer journal limits");
    const { ownerReserve = 0n, ownerRecords = 0, dailyRepeats = 20, dailySnapshots = Math.ceil(maximumRecords / 5) } = limits;
    const { sweepRentBudget = ownerReserve ? ownerReserve / 2n : dailyBudget } = limits;
    const fifth = sweepRentBudget / 5n, least = sweepRentBudget < FULL_SWEEP_RENT ? sweepRentBudget : FULL_SWEEP_RENT;
    const { pocketSweepRent = fifth > least ? fifth : least } = limits;
    if (ownerReserve < 0n || ownerReserve > dailyBudget || sweepRentBudget < 0n || (ownerReserve && sweepRentBudget >= ownerReserve) ||
      !Number.isSafeInteger(ownerRecords) || ownerRecords < 0 || ownerRecords > maximumRecords) throw new Error("invalid relayer owner limits");
    if (pocketSweepRent < 0n || pocketSweepRent > sweepRentBudget || !Number.isSafeInteger(dailyRepeats) || dailyRepeats < 1 ||
      !Number.isSafeInteger(dailySnapshots) || dailySnapshots < 0) throw new Error("invalid relayer daily limits");
    this.limits = Object.freeze({ ownerReserve, ownerRecords, sweepRentBudget, pocketSweepRent, dailyRepeats, dailySnapshots });
    if (mode !== "active" && mode !== "maintenance") throw new Error("invalid relayer journal mode");
    const namespace = journalNamespace(this.scope);
    this.#storage = new EncryptedSqlite(path, key, namespace, { existing });
    try {
      if (this.#storage.recoveryId && mode !== "maintenance") throw new Error("restored relayer journal requires operator reconciliation");
      if (existing) this.#storage.db.prepare("SELECT id,record FROM operations LIMIT 0").all();
      else this.#storage.transaction(() => {
        this.#storage.db.exec("CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, record BLOB NOT NULL) STRICT");
        if (!this.instanceId) this.#storage.db.prepare("INSERT INTO metadata VALUES ('relayer-instance-v1', ?)")
          .run(this.#storage.seal(Buffer.from(randomBytes(32).toString("hex")), this.#instanceAad()));
      });
      this.#openedInstanceId = this.instanceId;
      if (mode === "active" && !this.#openedInstanceId) throw new Error("relayer journal identity missing; reconcile legacy state before cutover");
      // Authenticates every retained record before any paid work. Maintenance reads what is intact, page by page.
      if (mode === "active") this.#index();
    } catch (e) { this.#storage.close(); throw e; }
  }
  close(): void { this.#storage.close(); }
  /** False once the database connection is closed or was retired after a failed rollback. */
  get open(): boolean { return !this.#storage.closed; }
  checkWritable(): void { this.#storage.checkWritable(); }
  get recoveryId(): string | undefined { return this.#storage.recoveryId; }
  #instanceAad(): string { return journalNamespace(this.scope) + ":instance:v1"; }
  get instanceId(): string | undefined {
    const row = this.#storage.db.prepare("SELECT value FROM metadata WHERE name='relayer-instance-v1'").get();
    if (!row) return;
    const plain = this.#storage.open(row.value as Uint8Array, this.#instanceAad());
    try { const id = plain.toString(); if (!hex32(id)) throw new Error("invalid relayer journal identity"); return id; }
    finally { plain.fill(0); }
  }
  /** Hosted opening: authenticate existing state and match its independently pinned identity. */
  static openExisting(path: string, key: Uint8Array, scope: RelayerScope, expectedId: string, dailyBudget = 2_000_000_000n, limits: RelayerLimits = {}): RelayerJournal {
    if (!hex32(expectedId)) throw new Error("expected relayer journal identity required");
    const journal = new RelayerJournal(path, key, scope, dailyBudget, Date.now, 10_000, "active", true, limits);
    if (journal.instanceId !== expectedId) { journal.close(); throw new Error("relayer journal identity mismatch"); }
    return journal;
  }
  /** Observation/backup/rotation only. There is deliberately no resume or clear-restore API. */
  static openForMaintenance(path: string, key: Uint8Array, scope: RelayerScope): RelayerJournal {
    return new RelayerJournal(path, key, scope, 2_000_000_000n, Date.now, 10_000, "maintenance", true);
  }
  assertSubmissionAllowed(): void {
    if (this.mode !== "active" || this.recoveryId) throw new Error("relayer maintenance/restore forbids paid submissions");
    if (!this.#openedInstanceId || this.instanceId !== this.#openedInstanceId) throw new Error("relayer journal identity changed");
  }
  backupTo(destination: string): Promise<void> { return this.#storage.backupTo(destination); }
  static restoreBackup(archive: string, newDirectory: string, key: Uint8Array, scope: RelayerScope): string {
    return EncryptedSqlite.restoreBackup(archive, newDirectory, key, journalNamespace(scope));
  }
  rotateKey(nextKey: Uint8Array): void {
    this.#storage.rotateKey(nextKey, [{ name: "operations", columns: ["id", "record"], primaryKey: ["id"],
      encrypted: { record: row => JSON.stringify([this.scope, String(row.id)]) } }], { "relayer-instance-v1": this.#instanceAad() });
  }
  /** Bounded, authenticated inventory. A cursor is an ID, not evidence of complete chain history. */
  page(afterId?: string, limit = 100): { records: RelayerRecord[]; nextCursor?: string } {
    if ((afterId !== undefined && !hex32(afterId)) || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("invalid relayer inventory page");
    return this.#storage.transaction(() => {
      const rows = this.#storage.db.prepare("SELECT id FROM operations WHERE id>? ORDER BY id LIMIT ?").all(afterId ?? "", limit + 1);
      return { records: rows.slice(0, limit).map(row => this.get(String(row.id))!),
        ...(rows.length > limit ? { nextCursor: String(rows[limit - 1]!.id) } : {}) };
    });
  }
  #now(): number {
    const now = this.clock(); if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid relayer clock"); return now;
  }
  get(id: string): RelayerRecord | undefined {
    if (!hex32(id)) throw new Error("invalid relayer request ID");
    const row = this.#storage.db.prepare("SELECT record FROM operations WHERE id=?").get(id);
    if (!row) return;
    const bytes = this.#storage.open(row.record as Uint8Array, JSON.stringify([this.scope, id]));
    try {
      const value = JSON.parse(bytes.toString()) as RelayerRecord;
      if (value.id !== id || value.observation.requestIdHex !== id) throw new Error("relayer journal identity mismatch");
      return value;
    } finally { bytes.fill(0); }
  }
  /**
   * The in-memory view of every record, rebuilt from the authenticated records when the journal
   * opens and whenever another connection has committed since.
   */
  #index(): Map<string, Entry> {
    const version = Number(this.#storage.db.prepare("PRAGMA data_version").get()!.data_version);
    if (!this.#entries || version !== this.#dataVersion) {
      this.#entries = undefined;
      this.#entries = new Map(this.#storage.db.prepare("SELECT id FROM operations").all().map(row => {
        const id = String(row.id); return [id, entryOf(this.get(id)!)];
      }));
      this.#dataVersion = version;
    }
    return this.#entries;
  }
  /** Runs one write transaction. The index changes only after its commit, so a failed commit leaves both as they were. */
  #change<T>(work: (write: (record: RelayerRecord) => void, remove: (id: string) => void) => T): T {
    const changes = new Map<string, Entry | undefined>();
    const result = this.#storage.transaction(() => {
      this.#index();
      return work(record => {
        const bytes = Buffer.from(JSON.stringify(record));
        try { this.#storage.db.prepare("INSERT INTO operations VALUES (?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record")
          .run(record.id, this.#storage.seal(bytes, JSON.stringify([this.scope, record.id]))); }
        finally { bytes.fill(0); }
        changes.set(record.id, entryOf(record));
      }, id => {
        this.#storage.db.prepare("DELETE FROM operations WHERE id=?").run(id);
        changes.set(id, undefined);
      });
    });
    for (const [id, entry] of changes) if (entry) this.#entries!.set(id, entry); else this.#entries!.delete(id);
    return result;
  }
  spent(now = this.#now()): bigint {
    let total = 0n;
    for (const entry of this.#index().values()) if (entry.cost !== undefined && inWindow(entry, now)) total += entry.cost;
    return total;
  }
  /**
   * Totals over the in-memory index: bounded by maximumRecords, and no record is read or decrypted.
   * `ownerHeld` and `ownerRecordsHeld` are the parts of the reserve that owner work has not used
   * yet. General work must leave them alone. Sweeps must leave `revokeRecordsHeld`, and revoke and
   * cancel are refused only by the full limits.
   */
  inspect(balanceSlot: number, now = this.#now()) {
    const entries = this.#index(), reconcileIds: string[] = [], prunable: string[] = [];
    let spent = 0n, unsettled = 0n, ownerSpent = 0n, sweepRent = 0n, revokeRecords = 0, sweepRecords = 0, snapshots = 0;
    for (const [id, entry] of entries) {
      if (prunable.length < 100 && settled(entry, balanceSlot, now)) prunable.push(id);
      if (entry.work === "owner") revokeRecords++; else if (entry.work === "sweep") sweepRecords++;
      if (entry.cost === undefined) continue;
      if (inWindow(entry, now)) {
        spent += entry.cost;
        if (isOwnerWork(entry.work)) { ownerSpent += entry.cost; sweepRent += entry.sweepRent; }
        if (entry.work === "snapshot") snapshots++;
      }
      if (entry.finalSlot === undefined || entry.finalSlot > balanceSlot) unsettled += entry.cost;
      if (entry.finalSlot === undefined) reconcileIds.push(id);
    }
    const { ownerReserve, ownerRecords } = this.limits, sweepHalf = Math.floor(ownerRecords / 2);
    const revokeRecordsHeld = Math.max(0, ownerRecords - sweepHalf - revokeRecords);
    return { records: entries.size, maximumRecords: this.maximumRecords, spent, unsettled, reconcileIds: reconcileIds.sort(), prunable, sweepRent, snapshots,
      ownerHeld: ownerReserve > ownerSpent ? ownerReserve - ownerSpent : 0n,
      revokeRecordsHeld, ownerRecordsHeld: revokeRecordsHeld + Math.max(0, sweepHalf - sweepRecords) };
  }
  /** The newest slot at which a packet under this key was seen to land. A new one must be built on a context at least as recent. */
  landedSlot(exclusive: string): number {
    let slot = 0;
    for (const entry of this.#index().values()) if (entry.exclusive === exclusive && entry.landedSlot! > slot) slot = entry.landedSlot!;
    return slot;
  }
  /**
   * Retention, so permissionless traffic (e.g. snapshots of arbitrary accounts) cannot fill the
   * record limit forever. Rechecks each ID inside the write transaction and deletes only settled
   * records: removing them changes neither the 24-hour spend nor unsettled liquidity. A later
   * request reusing a pruned ID is a new operation. Active, unrestored journals only.
   */
  prune(ids: readonly string[], balanceSlot: number, now = this.#now()): number {
    if (ids.length > 100 || !ids.every(hex32) || !Number.isSafeInteger(balanceSlot) || balanceSlot < 0) throw new Error("invalid relayer retention request");
    return this.#change((_write, remove) => {
      this.assertSubmissionAllowed();
      let removed = 0;
      for (const id of ids) {
        const record = this.get(id);
        if (!record || !settled(entryOf(record), balanceSlot, now)) continue;
        remove(id); removed++;
      }
      return removed;
    });
  }
  claim(id: string, digest: string, work: RelayerWork = "general"): { record: RelayerRecord; token?: string } {
    if (!hex32(id) || !hex32(digest)) throw new Error("invalid relayer request identity");
    return this.#change(write => {
      this.assertSubmissionAllowed();
      const prior = this.get(id), now = this.#now();
      if (prior && prior.digest !== digest) throw new HttpError(409, "request ID is bound to different content");
      if (prior?.packet || (prior?.lease && prior.lease.until > now)) return { record: prior };
      const { records, ownerRecordsHeld, revokeRecordsHeld, snapshots } = this.inspect(0, now);
      const held = work === "owner" ? 0 : work === "sweep" ? revokeRecordsHeld : ownerRecordsHeld;
      if (!prior && records + held >= this.maximumRecords) throw new HttpError(503, "relayer journal capacity exhausted");
      if (work === "snapshot" && snapshots >= this.limits.dailySnapshots) throw new HttpError(503, "relayer daily snapshot limit reached");
      const token = randomBytes(32).toString("hex");
      const record: RelayerRecord = { id, digest, ...(isOwnerWork(work) ? { work: "owner" } : {}), ...(work === "sweep" || work === "snapshot" ? { part: work } : {}), lease: { token, until: now + 30_000 }, observation: { requestIdHex: id, state: "preparing" }, observedSlot: 0 };
      write(record); return { record, token };
    });
  }
  release(id: string, token: string): void {
    this.#change((_write, remove) => {
      this.assertSubmissionAllowed();
      const record = this.get(id);
      if (record?.lease?.token === token && !record.packet) remove(id);
    });
  }
  prepare(id: string, token: string, packet: RelayerPacket, funding: FundingEvidence): RelayerRecord {
    return this.#change(write => {
      this.assertSubmissionAllowed();
      const record = this.get(id), now = this.#now();
      if (!record || record.packet || record.lease?.token !== token || record.lease.until <= now) throw new Error("relayer preparation lease lost");
      for (const value of [packet.feeLamports, packet.rentLamports]) if (!/^(0|[1-9][0-9]{0,19})$/.test(value)) throw new Error("invalid relayer cost");
      const cost = BigInt(packet.feeLamports) + BigInt(packet.rentLamports);
      if (!funding || !Number.isSafeInteger(funding.slot) || funding.slot < packet.minContextSlot || funding.balanceLamports < 0n ||
        funding.minimumReserveLamports < 0n) throw new Error("invalid relayer funding evidence");
      let repeats = 0, repeatedRent = 0n;
      if (packet.exclusive !== undefined) for (const entry of this.#index().values()) {
        if (entry.exclusive !== packet.exclusive) continue;
        // Its simulation may have passed only because it did not see the first one's result.
        if (unseen(entry, packet)) throw new HttpError(409, "an equivalent request is still in progress; retry it under its original request ID, or this one later");
        if (inWindow(entry, now)) { repeats++; repeatedRent += entry.sweepRent; }
      }
      // The program lets one sweep proof run again until it expires, for example for a second batch of token accounts.
      // Paying again for accounts it has already swept would only spend the budget.
      const { sweep } = packet;
      if (sweep) {
        const earlier = [...this.#index().values()].filter(entry => entry.sweep?.authorization === sweep.authorization);
        const served = new Set(earlier.flatMap(entry => entry.sweep!.sources));
        if (earlier.length && sweep.sources.every(source => served.has(source))) {
          if (earlier.some(entry => entry.landedSlot === undefined)) throw new HttpError(409, "an equivalent request is still in progress; retry it under its original request ID, or this one later");
          throw new HttpError(409, "this sweep was already carried out; make a new owner proof to sweep again");
        }
      }
      const budget = this.inspect(funding.slot, now), owner = record.work === "owner", held = owner ? 0n : budget.ownerHeld;
      if (record.part === "snapshot" && budget.snapshots >= this.limits.dailySnapshots) throw new HttpError(503, "relayer daily snapshot limit reached");
      if (cost > this.dailyBudget - budget.spent - held) throw new HttpError(503, "relayer daily budget exhausted");
      if (owner && BigInt(packet.rentLamports) > this.limits.sweepRentBudget - budget.sweepRent) throw new HttpError(503, "relayer daily sweep rent budget exhausted");
      if (repeats >= this.limits.dailyRepeats) throw new HttpError(429, "daily limit for this action on this pocket reached; try again later");
      if (owner && BigInt(packet.rentLamports) > this.limits.pocketSweepRent - repeatedRent) throw new HttpError(429, "daily rent for new home token accounts of this pocket used up; sweep into existing ones or try again later");
      if (cost + budget.unsettled + held + funding.minimumReserveLamports > funding.balanceLamports) throw new HttpError(503, "relayer funding reserve unavailable");
      record.packet = structuredClone(packet); record.chargedAt = now; delete record.lease;
      record.observedSlot = packet.minContextSlot;
      record.observation = { requestIdHex: id, state: "pending", signature: packet.signature, tokenPairs: packet.tokenPairs };
      write(record); return record; // FULL commit reserves the charge AND packet before send.
    });
  }
  observe(id: string, receipt: RelayerReceipt, slot: number): RelayerReceipt {
    return this.#change(write => {
      const r = this.get(id);
      if (!r?.packet || receipt.requestIdHex !== id || receipt.signature !== r.packet.signature) throw new Error("relayer receipt identity mismatch");
      if (!Number.isSafeInteger(slot) || slot < r.observedSlot) throw new Error("stale relayer observation");
      if (r.observation.confirmationStatus !== "finalized" && !r.expired) {
        // A disappeared/stale receipt cannot automatically enable a confirmed transaction to be sent again.
        if (r.observation.confirmationStatus !== "confirmed" || receipt.confirmationStatus) r.observation = { ...receipt, tokenPairs: r.packet.tokenPairs };
        r.observedSlot = slot; write(r);
      }
      return r.observation;
    });
  }
  /** Ends the charge and reservation of a packet proven never to have landed (`neverLanded`). A confirmed packet is never released. */
  expire(id: string, slot: number): RelayerReceipt {
    return this.#change(write => {
      const r = this.get(id);
      if (!r?.packet) throw new Error("relayer receipt identity mismatch");
      if (!Number.isSafeInteger(slot) || slot < r.observedSlot) throw new Error("stale relayer observation");
      if (!r.expired && !r.observation.confirmationStatus) {
        r.expired = true; r.observedSlot = slot;
        r.observation = { requestIdHex: id, signature: r.packet.signature, state: "unknown", reason: "expired_without_landing", tokenPairs: r.packet.tokenPairs };
        write(r);
      }
      return r.observation;
    });
  }
}
