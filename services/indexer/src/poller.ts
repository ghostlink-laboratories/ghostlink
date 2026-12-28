/** Bounded durable pagination, then transactions read in parallel and applied in chronological order. */
import { randomBytes } from "node:crypto";
import type { ConfirmedSignatureInfo, Connection, PublicKey } from "@solana/web3.js";
import { CENSUS, DEFAULT_PAGE_SIZE, FailedReads, POCKET, PageSize, REGISTRY, RequestPace, UnreadableTransactionError, type GhostLinkEvent, type TransactionReader } from "@ghostlink/service-kit";
import { isOversized } from "@ghostlink/service-kit/rpc";
import { IndexerDatabase, type Pending, type Scan } from "./database.js";
import { TreeMismatchError, type Draft, type IndexedEvent, type IndexerStore } from "./store.js";
import { indexTransaction, placed } from "./rebuild.js";
import { captureTreeAnchor, rootsUsable, storeHeads } from "./reconciliation.js";

export interface PollerStatus {
  lastTickAt: string | null; lastSuccessAt: string | null; lastError: string | null;
  lastHeadAdvancedAt: string | null;
  rootReconciliationRequired: boolean; rootsUsable: boolean; rootsCheckedAt: string | null;
  /** The trees being served: complete through this slot, which the chain was first seen at then. */
  snapshotSlot: number | null; snapshotAt: string | null;
  appliedTotal: number; inFlight: boolean; catchingUp: boolean; pendingTransactions: number; appliedThroughSlot: number;
}
export interface PollerOptions { database?: IndexerDatabase; maximumPages?: number; maximumTransactions?: number; maximumTickMs?: number; reconcileRoots?: boolean;
  /** Transactions read from the provider at once, and the least time between two reads (none if left out; the service sets one). */
  fetchConcurrency?: number; paceMs?: number;
  /** Least time between two reads while a scan has more to read than one tick can finish. Left out, it is `paceMs`. */
  catchUpPaceMs?: number;
  /** Operator-supplied events for transactions no provider returns whole (`parseLogOverrides`). */
  logOverrides?: ReadonlyMap<string, GhostLinkEvent[]>;
}
/** Transactions taken off the spool for one round of reads, and those applied and saved together. */
const ROUND = 256, RUN = 16;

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
  private readonly rebuilt = new Set<string>();
  private readonly logOverrides: ReadonlyMap<string, GhostLinkEvent[]>;
  private readonly maximumPages: number;
  private readonly maximumTransactions: number;
  private readonly maximumTickMs: number;
  private readonly pace: RequestPace;
  private readonly pageSize: PageSize;
  private readonly failedReads: FailedReads;
  private readonly reader: TransactionReader;
  private readonly fetchConcurrency: number;
  /** The last tick moved a scan forward without finishing it. */
  private backlog = false;
  constructor(private readonly connection: Connection, private readonly store: IndexerStore,
    private readonly programs: PublicKey[] = [REGISTRY, CENSUS, POCKET], pageSize = DEFAULT_PAGE_SIZE,
    private readonly commitment: "confirmed" | "finalized" = "confirmed", options: PollerOptions = {}) {
    this.maximumPages = options.maximumPages ?? 20; this.maximumTransactions = options.maximumTransactions ?? 1000;
    this.fetchConcurrency = options.fetchConcurrency ?? 24;
    this.logOverrides = options.logOverrides ?? new Map();
    this.status.rootReconciliationRequired = options.reconcileRoots === true;
    if (options.reconcileRoots && (commitment !== "finalized" || programs.length !== 3 ||
      ![REGISTRY, CENSUS, POCKET].every((p, i) => p.equals(programs[i]!)))) throw new Error("tree reconciliation requires the complete finalized protocol scan");
    this.maximumTickMs = options.maximumTickMs ?? 10_000;
    this.pace = new RequestPace(options.paceMs ?? 0, options.catchUpPaceMs); this.reader = this.pace.reader(connection, () => this.draining);
    for (const n of [pageSize, this.maximumPages, this.maximumTransactions, this.maximumTickMs, this.fetchConcurrency]) if (!Number.isSafeInteger(n) || n < 1) throw new Error("invalid indexer work limits");
    if (this.maximumPages > 100 || this.maximumTransactions > 10_000 || this.fetchConcurrency > 48 || this.maximumTickMs > 30_000 || pageSize > 1000 || !programs.length || new Set(programs.map(p => p.toBase58())).size !== programs.length) throw new Error("invalid indexer scan configuration");
    this.pageSize = new PageSize(pageSize); this.failedReads = new FailedReads(connection, commitment);
    // In-process fixtures remain ephemeral; the hosted entry always supplies scoped persistent storage.
    this.database = options.database ?? new IndexerDatabase(":memory:", randomBytes(32), JSON.stringify(["ephemeral", programs.map(p => p.toBase58()), commitment]));
    if (options.reconcileRoots) store.withhold();
    // Hashing a long history takes longer than an ownership lease lasts, and no timer runs meanwhile.
    if (options.database) { const keep = () => this.database.keepLease(); store.restore(this.database.snapshot(), keep); keep(); }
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
    let applied = 0, moved = 0; this.backlog = false;
    try {
      this.database.renew();
      if (!this.database.scan()) {
        const anchor = this.status.rootReconciliationRequired ? await this.ask(() => captureTreeAnchor(this.connection, this.database.through())) : undefined;
        const head = anchor?.slot ?? await this.ask(() => this.connection.getSlot(this.commitment));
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
        if (!await this.pace.turn(available)) break;
        const { limit } = this.pageSize; pages++;
        let page: ConfirmedSignatureInfo[];
        try {
          // Deliberately include the saved cursor in the result so continuity can be checked.
          page = await this.connection.getSignaturesForAddress(program,
            { limit, before: position.before, minContextSlot: scan.upperSlot }, this.commitment);
        } catch (error) {
          if (isOversized(error) && this.pageSize.shrink()) continue; // The same place again, with a smaller page.
          throw error;
        }
        this.database.page(program.toBase58(), position.before, page, limit); moved++; this.pageSize.answered(); this.pace.answered();
      }
      const listed = moved;
      while (moved - listed < this.maximumTransactions && available()) {
        const round = this.database.next(Math.min(ROUND, this.maximumTransactions - (moved - listed))); if (!round.length) break;
        await this.ingest(round, available, draft => { moved += draft.signatures.length; applied += draft.applied; });
      }
      const scan = this.database.scan()!;
      const complete = this.database.finish(this.status.rootReconciliationRequired ? storeHeads(this.store) : undefined);
      this.status.pendingTransactions = this.database.pending(); this.status.catchingUp = !complete;
      this.status.appliedThroughSlot = this.database.through();
      if (complete) {
        if (this.status.rootReconciliationRequired) this.rebuilt.clear(); // The finalized tree accounts confirmed them.
        // Until these roots are known to be usable, reads keep the trees of the scan before.
        if (!this.status.rootReconciliationRequired || await this.checkRoots(scan)) {
          this.store.advance(scan.upperSlot);
          this.status.snapshotSlot = scan.upperSlot; this.status.snapshotAt = new Date(scan.seenAt).toISOString();
        }
        this.status.lastSuccessAt = new Date().toISOString();
      }
      this.status.lastError = null; this.backlog = !complete && moved > 0; this.pace.catchUp(this.backlog);
      return applied;
    } catch (cause) {
      this.pace.catchUp(false); if (!isDiagnosis(cause)) this.pace.refused(); // A rate limit looks like any other failure from here.
      const error = cause instanceof TreeMismatchError && this.rebuilt.size ?
        new TreeMismatchError(`${cause.message}; check the transactions rebuilt from a cut log or supplied by the operator: ${[...this.rebuilt].slice(0, 20).join(", ")}`) : cause;
      this.status.lastError = isDiagnosis(error) ? error.message : "ingestion failed; preserving the durable checkpoint"; this.status.catchingUp = true; throw error;
    }
    finally { this.status.appliedTotal += applied; this.status.inFlight = false; }
  }
  /** Whether the chain still accepts the roots this scan would serve. If not, the older ones being served are no better. */
  private async checkRoots(scan: Scan): Promise<boolean> {
    const withdraw = () => { this.status.rootsUsable = false; this.status.snapshotSlot = this.status.snapshotAt = null; };
    try {
      const evidence = await this.ask(() => rootsUsable(this.connection, scan.treeAnchor!, this.confirmedRootSlot,
        { registry: this.store.rootThrough("registry", scan.upperSlot), census: this.store.rootThrough("census", scan.upperSlot) }));
      this.confirmedRootSlot = evidence.slot; this.status.rootsUsable = evidence.usable; this.status.rootsCheckedAt = new Date().toISOString();
      if (!evidence.usable) withdraw();
      return evidence.usable;
    } catch (error) { if (error instanceof TreeMismatchError) withdraw(); throw error; }
  }
  /**
   * Reads a round of transactions in parallel and applies them in order as they arrive. When one cannot
   * be read or applied, those before it are still applied and saved before its error is thrown.
   */
  private async ingest(round: Pending[], available: () => boolean, saved: (draft: Draft) => void): Promise<void> {
    const events: (IndexedEvent[] | undefined)[] = []; let next = 0, done = 0, stop = round.length, unread = round.length, failure: { error: unknown } | undefined;
    const fail = (index: number, error: unknown) => { if (index < stop) { stop = index; failure = { error }; } };
    /** Applies up to RUN transactions, if at least `least` have been read since the last one applied. */
    const apply = (least: number): boolean => {
      const from = done; let to = from;
      while (to < stop && to - from < RUN && events[to]) to++;
      if (to === from || to - from < least) return false;
      try {
        // Records and dequeue are one FULL SQLite transaction; a crash cannot leave one ahead of the other.
        this.store.checkpoint(round.slice(from, to).map((info, i) => ({ signature: info.signature, programs: info.programs, events: events[from + i]!, ...(info.late ? { newer: this.database.changesAfter(info) } : {}) })),
          draft => { this.database.commit(draft); done += draft.signatures.length; saved(draft); });
      } catch (error) { fail(done, error); }
      return true;
    };
    if (this.failedReads.suspects(round[0]!.signature)) await this.ask(() => this.failedReads.test([...this.store.cursors.values()].find(signature => !this.logOverrides.has(signature))));
    const empty = (info: Pending) => info.failed || info.known; // Nothing to read.
    const wanted = () => next < stop && !failure && available();
    await Promise.all(Array.from({ length: Math.min(this.fetchConcurrency, round.length) }, async () => {
      while (wanted()) {
        if (!empty(round[next]!) && !(await this.pace.turn(wanted) && wanted())) return;
        const index = next++, info = round[index]!;
        try {
          events[index] = empty(info) ? [] : await this.read(info);
          if (!empty(info) && !this.logOverrides.has(info.signature)) this.failedReads.loaded(info.signature);
        } catch (error) { fail(index, error); unread = Math.min(unread, index); return; }
        apply(RUN);
      }
    }));
    while (apply(1)) await new Promise(resolve => setImmediate(resolve)); // Let requests in between runs.
    if (failure) throw unread === stop ? this.failedReads.failed(round[stop]!.signature, failure.error) : failure.error;
  }
  private async read(info: Pending): Promise<IndexedEvent[]> {
    const supplied = this.logOverrides.get(info.signature);
    if (supplied) console.warn(`indexer used the operator-supplied log for transaction ${info.signature}`);
    const { events, rebuilt } = supplied ? { events: placed(supplied, info.slot), rebuilt: true } : await indexTransaction(this.reader, info, this.commitment);
    if (!supplied) this.pace.answered();
    if (events.length > 256) throw new UnreadableTransactionError(info.signature, "it has more events than the ingestion work envelope");
    if (rebuilt) this.rebuilt.add(info.signature);
    return events;
  }
  /** A read the tick cannot do without. While draining it does not wait for its turn. */
  private ask<T>(read: () => Promise<T>): Promise<T> { return this.pace.ask(read, () => this.draining); }
  /** Ticks every `intervalMs`, and again at once while a scan has work left. `wake` ticks now unless one is running. */
  start(intervalMs = 15_000): { stop(): void; wake(): void } {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 50 || intervalMs > 30_000) throw new Error("invalid polling interval");
    let timer: NodeJS.Timeout | undefined, stopped = false, running = false;
    const run = async () => {
      if (stopped || running) return;
      clearTimeout(timer); running = true; const started = Date.now(); let again = false;
      try { await this.tick(); again = this.backlog; } catch (error) { reportPollFailure(error); }
      running = false;
      if (!stopped) timer = setTimeout(run, again ? 0 : Math.max(0, intervalMs - (Date.now() - started)));
    };
    timer = setTimeout(run, 0);
    return { stop: () => { stopped = true; clearTimeout(timer); }, wake: () => { void run(); } };
  }
}

/** Errors this service wrote itself: a fixed reason and public signatures. Provider errors can carry credentials. */
const isDiagnosis = (error: unknown): error is Error => error instanceof UnreadableTransactionError || error instanceof TreeMismatchError;
export function reportPollFailure(error: unknown): void {
  console.error(isDiagnosis(error) ? `indexer stopped: ${error.message}; see "Unreadable transactions" in docs/INDEXER-OPERATIONS.md` : "indexer poll failed; retaining durable progress");
}
