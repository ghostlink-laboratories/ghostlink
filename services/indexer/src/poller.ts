/** Bounded durable pagination followed by chronological transaction application. */
import { randomBytes } from "node:crypto";
import type { Connection, PublicKey } from "@solana/web3.js";
import { CENSUS, POCKET, REGISTRY, UnreadableTransactionError, type GhostLinkEvent } from "@ghostlink/service-kit";
import { IndexerDatabase, type Scan } from "./database.js";
import { TreeMismatchError, type IndexedEvent, type IndexerStore } from "./store.js";
import { indexTransaction, type IndexedTransaction } from "./rebuild.js";
import { captureTreeAnchor, rootsUsable, storeHeads } from "./reconciliation.js";

export interface PollerStatus {
  lastTickAt: string | null; lastSuccessAt: string | null; lastError: string | null;
  lastHeadAdvancedAt: string | null;
  rootReconciliationRequired: boolean; rootsUsable: boolean; rootsCheckedAt: string | null;
  /** The trees being served: complete through this slot, which the chain was first seen at then. */
  snapshotSlot: number | null; snapshotAt: string | null;
  appliedTotal: number; inFlight: boolean; catchingUp: boolean; pendingTransactions: number; appliedThroughSlot: number;
}
export interface PollerOptions { database?: IndexerDatabase; maximumPages?: number; maximumTransactions?: number; maximumTickMs?: number; paceMs?: number; reconcileRoots?: boolean;
  /** Operator-supplied events for transactions no provider returns whole (`parseLogOverrides`). */
  logOverrides?: ReadonlyMap<string, GhostLinkEvent[]>;
}
export class Poller {
  private head = -1;
  private headSeenAt = 0;
  private confirmedRootSlot = 0;
  readonly status: PollerStatus = { lastHeadAdvancedAt: null, lastTickAt: null, lastSuccessAt: null, lastError: null, appliedTotal: 0, inFlight: false,
    rootReconciliationRequired: false, rootsUsable: false, rootsCheckedAt: null, snapshotSlot: null, snapshotAt: null,
    catchingUp: true, pendingTransactions: 0, appliedThroughSlot: 0 };
  readonly database: IndexerDatabase;
  private draining = false;
  /** Transactions rebuilt from a cut log, or supplied by the operator, since the trees last matched the chain. */
  private rebuilt: string[] = [];
  private readonly logOverrides: ReadonlyMap<string, GhostLinkEvent[]>;
  private readonly maximumPages: number;
  private readonly maximumTransactions: number;
  private readonly maximumTickMs: number;
  private readonly paceMs: number;
  constructor(private readonly connection: Connection, private readonly store: IndexerStore,
    private readonly programs: PublicKey[] = [REGISTRY, CENSUS, POCKET], private readonly pageSize = 1000,
    private readonly commitment: "confirmed" | "finalized" = "confirmed", options: PollerOptions = {}) {
    this.maximumPages = options.maximumPages ?? 4; this.maximumTransactions = options.maximumTransactions ?? 32;
    this.logOverrides = options.logOverrides ?? new Map();
    this.status.rootReconciliationRequired = options.reconcileRoots === true;
    if (options.reconcileRoots && (commitment !== "finalized" || programs.length !== 3 ||
      ![REGISTRY, CENSUS, POCKET].every((p, i) => p.equals(programs[i]!)))) throw new Error("tree reconciliation requires the complete finalized protocol scan");
    this.maximumTickMs = options.maximumTickMs ?? 10_000; this.paceMs = options.paceMs ?? 120;
    for (const n of [pageSize, this.maximumPages, this.maximumTransactions, this.maximumTickMs]) if (!Number.isSafeInteger(n) || n < 1) throw new Error("invalid indexer work limits");
    if (this.maximumPages > 100 || this.maximumTransactions > 1000 || this.maximumTickMs > 30_000 || this.paceMs > 1000 || pageSize > 1000 || !programs.length || new Set(programs.map(p => p.toBase58())).size !== programs.length || !Number.isSafeInteger(this.paceMs) || this.paceMs < 0) throw new Error("invalid indexer scan configuration");
    // In-process fixtures remain ephemeral; the hosted entry always supplies scoped persistent storage.
    this.database = options.database ?? new IndexerDatabase(":memory:", randomBytes(32), JSON.stringify(["ephemeral", programs.map(p => p.toBase58()), commitment]));
    if (options.reconcileRoots) store.withhold();
    if (options.database) store.restore(this.database.snapshot());
    else this.database.save(store); // Explicit ephemeral fixture only.
    store.advance(this.database.through()); // Buckets that ended by the last completed scan are servable.
  }
  drain(): void { this.draining = true; }
  get idle(): boolean { return !this.status.inFlight; }
  async tick(): Promise<number> {
    if (this.status.inFlight || this.draining) return 0;
    this.status.inFlight = true; this.status.lastTickAt = new Date().toISOString();
    const deadline = Date.now() + this.maximumTickMs;
    const available = () => !this.draining && Date.now() < deadline;
    let applied = 0;
    try {
      this.database.renew();
      if (!this.database.scan()) {
        const anchor = this.status.rootReconciliationRequired ? await captureTreeAnchor(this.connection, this.database.through()) : undefined;
        const head = anchor?.slot ?? await this.connection.getSlot(this.commitment);
        if (!available()) return 0;
        // A provider stuck at one slot must not make its view of the chain look recent.
        if (head > this.head) { this.head = head; this.headSeenAt = Date.now(); this.status.lastHeadAdvancedAt = new Date(this.headSeenAt).toISOString(); }
        this.database.begin(head, this.programs.map(p => p.toBase58()), this.store.cursors, anchor, this.headSeenAt);
      }
      if (this.status.rootReconciliationRequired && !this.database.scan()!.treeAnchor) throw new Error("legacy scan has no tree anchor; preserve state for reviewed rebuild");
      let pages = 0;
      while (pages < this.maximumPages && available()) {
        const scan = this.database.scan()!;
        if (scan.nextProgram === scan.programs.length) break;
        const program = this.programs[scan.nextProgram]!;
        const position = scan.positions[program.toBase58()]!;
        await this.pace(); if (!available()) break;
        // Deliberately include the saved cursor in the result so continuity can be checked.
        const page = await this.connection.getSignaturesForAddress(program,
          { limit: this.pageSize, before: position.before, minContextSlot: scan.upperSlot }, this.commitment);
        this.database.page(program.toBase58(), position.before, page, this.pageSize); pages++;
      }
      let processed = 0;
      while (processed < this.maximumTransactions && available()) {
        const group = this.database.next(this.maximumTransactions - processed); if (!group.length) break;
        for (const info of group) {
          if (processed >= this.maximumTransactions || !available()) break;
          let events: IndexedEvent[] = [];
          if (!info.failed) {
            await this.pace(); if (!available()) break;
            const read = await this.read(info); events = read.events;
            if (read.rebuilt && this.rebuilt.length < 20) this.rebuilt.push(info.signature);
            if (events.length > 256) throw new UnreadableTransactionError(info.signature, "it has more events than the ingestion work envelope");
          }
          // Checkpoint and dequeue are one FULL SQLite transaction; a crash cannot leave one ahead of the other.
          applied += this.store.checkpoint([{ signature: info.signature, events, programs: info.programs }], draft => this.database.commit(draft));
          processed++;
        }
      }
      const scan = this.database.scan()!;
      const complete = this.database.finish(this.status.rootReconciliationRequired ? storeHeads(this.store) : undefined);
      this.status.pendingTransactions = this.database.pending(); this.status.catchingUp = !complete;
      this.status.appliedThroughSlot = this.database.through();
      if (complete) {
        if (this.status.rootReconciliationRequired) this.rebuilt = []; // The finalized tree accounts confirmed them.
        // Until these roots are known to be usable, reads keep the trees of the scan before.
        if (!this.status.rootReconciliationRequired || await this.checkRoots(scan)) {
          this.store.advance(scan.upperSlot);
          this.status.snapshotSlot = scan.upperSlot; this.status.snapshotAt = new Date(scan.seenAt).toISOString();
        }
        this.status.lastSuccessAt = new Date().toISOString();
      }
      this.status.lastError = null;
      return applied;
    } catch (cause) {
      const error = cause instanceof TreeMismatchError && this.rebuilt.length ?
        new TreeMismatchError(`${cause.message}; check the transactions rebuilt from a cut log or supplied by the operator: ${this.rebuilt.join(", ")}`) : cause;
      this.status.lastError = isDiagnosis(error) ? error.message : "ingestion failed; preserving the durable checkpoint"; this.status.catchingUp = true; throw error;
    }
    finally { this.status.appliedTotal += applied; this.status.inFlight = false; }
  }
  /** Whether the chain still accepts the roots this scan would serve. If not, the older ones being served are no better. */
  private async checkRoots(scan: Scan): Promise<boolean> {
    const withdraw = () => { this.status.rootsUsable = false; this.status.snapshotSlot = this.status.snapshotAt = null; };
    try {
      const evidence = await rootsUsable(this.connection, scan.treeAnchor!, this.confirmedRootSlot,
        { registry: this.store.rootThrough("registry", scan.upperSlot), census: this.store.rootThrough("census", scan.upperSlot) });
      this.confirmedRootSlot = evidence.slot; this.status.rootsUsable = evidence.usable; this.status.rootsCheckedAt = new Date().toISOString();
      if (!evidence.usable) withdraw();
      return evidence.usable;
    } catch (error) { if (error instanceof TreeMismatchError) withdraw(); throw error; }
  }
  private async read(listed: { signature: string; slot: number }): Promise<IndexedTransaction> {
    const supplied = this.logOverrides.get(listed.signature);
    if (!supplied) return indexTransaction(this.connection, listed, this.commitment);
    console.warn(`indexer used the operator-supplied log for transaction ${listed.signature}`);
    return { events: supplied, rebuilt: true };
  }
  private async pace(): Promise<void> { if (this.paceMs) await new Promise(resolve => setTimeout(resolve, this.paceMs)); }
  start(intervalMs = 15_000): NodeJS.Timeout {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 50 || intervalMs > 30_000) throw new Error("invalid polling interval");
    return setInterval(() => { void this.tick().catch(reportPollFailure); }, intervalMs);
  }
}

/** Errors this service wrote itself: a fixed reason and public signatures. Provider errors can carry credentials. */
const isDiagnosis = (error: unknown): error is Error => error instanceof UnreadableTransactionError || error instanceof TreeMismatchError;
export function reportPollFailure(error: unknown): void {
  console.error(isDiagnosis(error) ? `indexer stopped: ${error.message}; see "Unreadable transactions" in docs/INDEXER-OPERATIONS.md` : "indexer poll failed; retaining durable progress");
}
