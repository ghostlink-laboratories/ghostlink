/**
 * Scoped persistent scan spool and derived state. Public RPC history never becomes executable input.
 *
 * Every leaf, pocket and activity entry is its own encrypted record, bound to this database, its kind
 * and its position. A small encrypted head holds the tree sizes and roots, the record counts and the
 * scan cursors. Applying transactions adds their records, replaces the head and takes them off the
 * spool in one SQLite FULL transaction, so the cost of a write does not grow with the history.
 */
import { createHash, randomBytes } from "node:crypto";
import { EncryptedSqlite } from "@ghostlink/service-kit/storage";
import { IncrementalTree } from "@ghostlink/common";
import type { ConfirmedSignatureInfo } from "@solana/web3.js";
import { ACTIVITY_KEPT, type ActivityEntry, type Draft, type IndexerStore, type LeafRecord, type PocketEntry, type Snapshot } from "./store.js";
import { assertAnchor, assertTreeMatch, storeHeads, type TreeAnchor, type TreeHead, type TreeHeads } from "./reconciliation.js";

export interface Scan { upperSlot: number;
  /** When the chain was first seen at `upperSlot` (ms): how old the trees are once this scan completes. */
  seenAt: number; programs: string[]; nextProgram: number;
  treeAnchor?: TreeAnchor;
  counts: Record<SpoolTable, number>;
  positions: Record<string, { until?: string; before?: string; previous?: { signature: string; slot: number }; done: boolean }> }
const spoolTables = ["pending", "members", "scanned", "edges"] as const;
type SpoolTable = typeof spoolTables[number];
/** What the signature lists said about a transaction is sealed: whether it failed decides if it is read at all. */
const PENDING_TABLE = `CREATE TABLE pending (signature TEXT PRIMARY KEY, slot INTEGER NOT NULL, data BLOB NOT NULL) STRICT;
          CREATE INDEX pending_slot ON pending(slot);`;
type Listed = Pick<Pending, "slot" | "failed">;
const emptyCounts = () => ({ pending: 0, members: 0, scanned: 0, edges: 0 });
export interface Pending { signature: string; slot: number; failed: boolean; programs: string[] }
type RecordKind = "registry" | "census" | "pocket" | "activity";
type Stored<T> = T extends LeafRecord ? Omit<T, "tree" | "index"> : never;
interface Head extends TreeHeads { cursors: Record<string, string>;
  /** Pocket records are the only ones replaced. `writes` adds up their versions, so an older one put back is noticed. */
  pockets: { size: number; writes: number };
  /** The activity records kept: positions `from` up to but not including `next`. */
  activity: { from: number; next: number } }
const emptyTree = (): TreeHead => { const tree = new IncrementalTree(); return { nextIndex: 0, root: tree.root.toString() }; };
const slotValue = (n: number) => { if (!Number.isSafeInteger(n) || n < 0) throw new Error("invalid indexer slot"); return n; };
const signatureValue = (s: string) => { if (typeof s !== "string" || !s.length || s.length > 128) throw new Error("invalid indexer signature"); return s; };

/** Transactions one scan can hold on disk, and those of one slot, which are ordered in memory. */
const MAXIMUM_PENDING = 10_000_000, MAXIMUM_SLOT = 65_536;

export class IndexerDatabase {
  #storage: EncryptedSqlite;
  #namespace: string;
  #token = randomBytes(32).toString("hex");
  #closed = false;
  #openedInstanceId!: string;
  /** Where each pocket's record is and how often it was written. */
  #pockets = new Map<string, { position: number; version: number }>();
  constructor(path: string, key: Uint8Array, scope: string, private readonly clock = Date.now,
    private readonly maximumPending = MAXIMUM_PENDING, private readonly maximumSlot = MAXIMUM_SLOT, expectedId?: string) {
    if (!scope || !Number.isSafeInteger(maximumPending) || maximumPending < 1 || !Number.isSafeInteger(maximumSlot) || maximumSlot < 1) throw new Error("invalid indexer storage limits");
    this.#namespace = "ghostlink:indexer:v1:" + createHash("sha256").update(scope).digest("hex");
    this.#storage = new EncryptedSqlite(path, key, this.#namespace, { existing: expectedId !== undefined });
    try {
      if (this.#storage.recoveryId) throw new Error("restored indexer requires independently reconciled history");
      this.#storage.transaction(() => {
        const db = this.#storage.db, fresh = expectedId === undefined && !db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='state'").get();
        if (fresh) {
          db.exec(`CREATE TABLE state (name TEXT PRIMARY KEY, data BLOB NOT NULL) STRICT;
          CREATE TABLE records (kind TEXT NOT NULL, position INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(kind,position)) STRICT, WITHOUT ROWID;
          ${PENDING_TABLE}
          CREATE TABLE members (program TEXT NOT NULL, signature TEXT NOT NULL, PRIMARY KEY(program,signature)) STRICT, WITHOUT ROWID;
          CREATE INDEX members_signature ON members(signature);
          CREATE TABLE scanned (program TEXT NOT NULL, signature TEXT NOT NULL, PRIMARY KEY(program,signature)) STRICT, WITHOUT ROWID;
          CREATE TABLE edges (older TEXT NOT NULL, newer TEXT NOT NULL, PRIMARY KEY(older,newer)) STRICT, WITHOUT ROWID;
          CREATE INDEX edges_newer ON edges(newer);`);
          db.prepare("INSERT INTO metadata VALUES ('indexer-instance-v1', ?)")
            .run(this.#storage.seal(Buffer.from(randomBytes(32).toString("hex")), this.#namespace + ":instance:v1"));
        }
        const id = this.instanceId;
        if (!id || (expectedId !== undefined && id !== expectedId)) throw new Error("indexer state identity mismatch");
        this.#openedInstanceId = id;
        if (fresh) {
          this.#put("head", { registry: emptyTree(), census: emptyTree(), pockets: { size: 0, writes: 0 }, activity: { from: 0, next: 0 }, cursors: {} } satisfies Head);
          this.#put("through", 0); this.#put("scan", null);
        }
        // Earlier versions kept the whole state in one record, without what a leaf record needs.
        if (db.prepare("SELECT 1 FROM state WHERE name='snapshot'").get()) {
          throw new Error("state of an earlier indexer version; create a new state directory with initialize.js, it is rebuilt from chain history");
        }
        if (db.prepare("SELECT 1 FROM pragma_table_info('pending') WHERE name='failed'").get()) this.#upgrade();
        // Never recreate missing hosted schema.
        for (const columns of ["name,data FROM state", "kind,position,data FROM records", "signature,slot,data FROM pending", "program,signature FROM members",
          "program,signature FROM scanned", "older,newer FROM edges"]) db.prepare(`SELECT ${columns} LIMIT 0`).all();
        this.#load(); this.#verifySpool(); // Check identity and continuity before acquiring a lease.
        const lease = this.#get<{ token: string; until: number }>("lease");
        if (lease && lease.until > this.clock()) throw new Error("indexer state is already owned by another worker");
        this.#put("lease", { token: this.#token, until: this.clock() + 90_000 });
      });
    } catch (error) { this.#storage.close(); throw error; }
  }
  /** Earlier versions did not seal what a scan had listed. Such a list is read again from the saved cursors; what was applied from it stays. */
  #upgrade(): void {
    const scan = this.#get<Scan | null>("scan"), { cursors } = this.#head();
    this.#storage.db.exec(`DROP TABLE pending; DELETE FROM members; DELETE FROM scanned; DELETE FROM edges; ${PENDING_TABLE}`);
    if (scan) this.#put("scan", { ...scan, nextProgram: 0, counts: emptyCounts(), positions: Object.fromEntries(scan.programs.map(p => [p, { until: cursors[p], done: false }])) } satisfies Scan);
  }
  get instanceId(): string | undefined {
    const row = this.#storage.db.prepare("SELECT value FROM metadata WHERE name='indexer-instance-v1'").get();
    if (!row) return;
    const plain = this.#storage.open(row.value as Uint8Array, this.#namespace + ":instance:v1");
    try { const id = plain.toString(); if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("invalid indexer state identity"); return id; }
    finally { plain.fill(0); }
  }
  static openExisting(path: string, key: Uint8Array, scope: string, expectedId: string, clock = Date.now): IndexerDatabase {
    if (typeof expectedId !== "string" || !/^[0-9a-f]{64}$/.test(expectedId)) throw new Error("expected indexer state identity required");
    return new IndexerDatabase(path, key, scope, clock, MAXIMUM_PENDING, MAXIMUM_SLOT, expectedId);
  }
  #head(): Head {
    const head = this.#get<Head>("head");
    if (!head || !head.registry || !head.census || !head.pockets || !head.activity || !head.cursors) throw new Error("indexer checkpoint is missing or incomplete");
    return head;
  }
  /** Every record of a kind, in order. A missing, moved, altered or foreign record is refused. */
  #records<T>(kind: RecordKind, from: number, next: number): T[] {
    const out: T[] = [];
    for (const row of this.#storage.db.prepare("SELECT position,data FROM records WHERE kind=? ORDER BY position").iterate(kind)) {
      if (Number(row.position) !== from + out.length || out.length >= next - from) throw new Error("indexer records are missing or inconsistent");
      out.push(this.#unseal<T>(row.data as Uint8Array, `${kind}:${row.position}`));
    }
    if (out.length !== next - from) throw new Error("indexer records are missing or inconsistent");
    return out;
  }
  #load(): Snapshot {
    const head = this.#head();
    const registry = this.#records<Stored<LeafRecord & { tree: "registry" }>>("registry", 0, head.registry.nextIndex);
    const census = this.#records<Stored<LeafRecord & { tree: "census" }>>("census", 0, head.census.nextIndex);
    const pockets = this.#records<{ version: number; entry: PocketEntry }>("pocket", 0, head.pockets.size);
    if (pockets.reduce((sum, row) => sum + row.version, 0) !== head.pockets.writes) throw new Error("indexer pocket records are out of date");
    this.#pockets = new Map(pockets.map(({ version, entry }, position) => [entry.pocket, { position, version }]));
    return {
      registryLeaves: registry.map(row => row.leaf), censusLeaves: census.map(row => row.leaf), registrySlots: registry.map(row => row.slot), censusSlots: census.map(row => row.slot),
      // The store works out which leaves are served, from their slots and `through`.
      completeBefore: { registry: 0, census: 0 }, bindings: {}, census: {},
      pendingBindings: registry.flatMap((row, leafIndex) => row.wallet ? [{ wallet: row.wallet, entry: { leafIndex, commitmentHex: row.commitmentHex, slot: String(row.slot) } }] : []),
      pendingCensus: census.flatMap((row, leafIndex) => row.wallet ? [{ leafIndex, wallet: row.wallet, mint: row.mint, amount: row.amount, slot: String(row.slot) }] : []),
      pockets: Object.fromEntries(pockets.map(({ entry }) => [entry.pocket, entry])),
      activity: this.#records<ActivityEntry>("activity", head.activity.from, head.activity.next), cursors: head.cursors,
    };
  }
  #verifySpool(): void {
    const through = this.#get<number>("through"), scan = this.#get<Scan | null>("scan");
    if (through === undefined || scan === undefined) throw new Error("indexer progress checkpoint is missing");
    slotValue(through);
    if (scan !== null && (!scan.counts || !Array.isArray(scan.programs) || !scan.programs.length ||
      !Number.isInteger(scan.nextProgram) || scan.nextProgram < 0 || scan.nextProgram > scan.programs.length ||
      slotValue(scan.upperSlot) < through || !Number.isSafeInteger(scan.seenAt) || !scan.positions || scan.programs.some(program => !scan.positions[program]))) throw new Error("invalid indexer scan checkpoint");
    if (scan?.treeAnchor !== undefined) { assertAnchor(scan.treeAnchor); if (scan.treeAnchor.slot !== scan.upperSlot) throw new Error("indexer anchor slot mismatch"); }
    for (const table of spoolTables) {
      const expected = scan === null ? 0 : scan.counts[table];
      const actual = Number(this.#storage.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);
      if (!Number.isSafeInteger(expected) || expected < 0 || actual !== expected) throw new Error("indexer spool history is missing or inconsistent");
    }
  }
  /** Binds a record to this database as well as its name: another database under the same key cannot supply it. */
  #aad(name: string): string { return `${this.#namespace}:${this.#openedInstanceId}:${name}`; }
  #seal(value: unknown, name: string): Buffer {
    const bytes = Buffer.from(JSON.stringify(value));
    try { return this.#storage.seal(bytes, this.#aad(name)); } finally { bytes.fill(0); }
  }
  #unseal<T>(data: Uint8Array, name: string): T {
    const bytes = this.#storage.open(data, this.#aad(name));
    try { return JSON.parse(bytes.toString()) as T; } finally { bytes.fill(0); }
  }
  #get<T>(name: string): T | undefined {
    const row = this.#storage.db.prepare("SELECT data FROM state WHERE name=?").get(name);
    return row && this.#unseal<T>(row.data as Uint8Array, name);
  }
  #put(name: string, value: unknown): void {
    this.#storage.db.prepare("INSERT INTO state VALUES (?,?) ON CONFLICT(name) DO UPDATE SET data=excluded.data").run(name, this.#seal(value, name));
  }
  /** What was listed about a pending transaction. */
  #listed(row: Record<string, unknown>): Listed {
    const listed = this.#unseal<Listed>(row.data as Uint8Array, `pending:${row.signature}`);
    if (listed.slot !== row.slot) throw new Error("indexer pending transaction changed"); return listed;
  }
  #record(kind: RecordKind, position: number, value: unknown): void {
    this.#storage.db.prepare("INSERT INTO records VALUES (?,?,?)").run(kind, position, this.#seal(value, `${kind}:${position}`));
  }
  #owned(): void {
    if (this.instanceId !== this.#openedInstanceId || this.#storage.recoveryId) throw new Error("indexer state identity or restore state changed");
    if (this.#storage.db.prepare("SELECT COUNT(*) AS n FROM state WHERE name IN ('head','through','scan')").get()!.n !== 3) throw new Error("indexer checkpoint is missing");
    const lease = this.#get<{ token: string; until: number }>("lease"), now = this.clock();
    if (!Number.isSafeInteger(now) || !lease || lease.token !== this.#token || lease.until <= now) throw new Error("indexer ownership lease lost");
  }
  assertOwned(): void { this.#owned(); this.#verifySpool(); }
  /** Cheap enough for every public read: this worker still holds the pinned state and its checkpoint. */
  assertLease(): void { this.#owned(); }
  renew(): void { this.#storage.transaction(() => { this.assertOwned(); this.#put("lease", { token: this.#token, until: this.clock() + 90_000 }); }); }
  /** Renews once a third of the lease has gone, for long work during which no timer can. */
  keepLease(): void { const lease = this.#get<{ token: string; until: number }>("lease"); if (!lease || lease.until - this.clock() < 60_000) this.renew(); }
  close(): void {
    if (this.#closed) return;
    try { this.#storage.transaction(() => { if (this.#get<{ token: string }>("lease")?.token === this.#token) this.#storage.db.prepare("DELETE FROM state WHERE name='lease'").run(); }); }
    finally { this.#closed = true; this.#storage.close(); }
  }
  /** The whole derived state, read back and authenticated record by record. */
  snapshot(): Snapshot { this.#owned(); return this.#load(); }
  /** Replaces the derived state with a store's: fixtures and in-process use. The hosted poller only ever adds to it. */
  save(store: IndexerStore): void {
    const { registryLeaves, censusLeaves, registrySlots, censusSlots, bindings, census, pendingBindings, pendingCensus, pockets = {}, activity = [], cursors = {} } = store.snapshot();
    const wallets = new Map([...Object.entries(bindings).map(([wallet, entry]) => ({ wallet, entry })), ...pendingBindings].map(b => [b.entry.leafIndex, { wallet: b.wallet, commitmentHex: b.entry.commitmentHex }]));
    // A snapshot that a newer one replaced is only a leaf by now.
    const holdings = new Map([...Object.values(census), ...pendingCensus].map(({ leafIndex, wallet, mint, amount }) => [leafIndex, { wallet, mint, amount }]));
    this.#storage.transaction(() => {
      this.#owned(); this.#storage.db.exec("DELETE FROM records");
      registryLeaves.forEach((leaf, i) => this.#record("registry", i, { leaf, slot: registrySlots[i], ...wallets.get(i) }));
      censusLeaves.forEach((leaf, i) => this.#record("census", i, { leaf, slot: censusSlots[i], ...holdings.get(i) }));
      Object.values(pockets).forEach((entry, i) => this.#record("pocket", i, { version: 1, entry }));
      activity.forEach((entry, i) => this.#record("activity", i, entry));
      const size = Object.keys(pockets).length;
      this.#put("head", { ...storeHeads(store), pockets: { size, writes: size }, activity: { from: 0, next: activity.length }, cursors } satisfies Head);
    });
    this.#pockets = new Map(Object.keys(pockets).map((pocket, position) => [pocket, { position, version: 1 }]));
  }
  scan(): Scan | undefined { this.#owned(); return this.#get<Scan | null>("scan") ?? undefined; }
  through(): number { this.#owned(); return slotValue(this.#get<number>("through")!); }
  pending(): number { this.#owned(); return Number(this.#storage.db.prepare("SELECT COUNT(*) AS n FROM pending").get()!.n); }
  begin(upperSlot: number, programs: string[], cursors: Map<string, string>, treeAnchor?: TreeAnchor, seenAt = this.clock()): void {
    this.#storage.transaction(() => {
      this.assertOwned(); slotValue(upperSlot);
      if (this.scan() || this.pending()) throw new Error("indexer scan already active");
      if (upperSlot < this.through()) throw new Error("indexer chain head regressed");
      if (treeAnchor) { assertAnchor(treeAnchor); if (treeAnchor.slot !== upperSlot) throw new Error("indexer anchor slot mismatch"); }
      this.#put("scan", { upperSlot, seenAt, programs, treeAnchor, nextProgram: 0, counts: emptyCounts(),
        positions: Object.fromEntries(programs.map(p => [p, { until: cursors.get(p), done: false }])) } satisfies Scan);
    });
  }
  page(program: string, before: string | undefined, page: ConfirmedSignatureInfo[], limit: number): void {
    this.#storage.transaction(() => {
      this.assertOwned(); const scan = this.scan();
      if (!scan || scan.programs[scan.nextProgram] !== program) throw new Error("indexer scan changed");
      const position = scan.positions[program]!;
      if (position.before !== before || position.done || !Array.isArray(page) || page.length > limit) throw new Error("invalid indexer page boundary");
      let previous = position.previous, reached = false;
      let pendingCount = this.pending(), scannedCount = Number(this.#storage.db.prepare("SELECT COUNT(*) AS n FROM scanned").get()!.n);
      const seen = new Set<string>();
      for (const info of page) {
        signatureValue(info.signature); slotValue(info.slot);
        if (info.err === undefined || seen.has(info.signature) || info.signature === before || (previous && info.slot > previous.slot)) throw new Error("inconsistent or repeated indexer page");
        seen.add(info.signature);
        if (info.signature === position.until) { reached = true; break; }
        if (this.#storage.db.prepare("SELECT 1 FROM scanned WHERE program=? AND signature=?").get(program, info.signature)) throw new Error("repeated indexer history");
        if (scannedCount++ >= this.maximumPending * 3) throw new Error("indexer scan history capacity exhausted");
        this.#storage.db.prepare("INSERT INTO scanned VALUES (?,?)").run(program, info.signature);
        scan.counts.scanned++;
        // Keep pagination progress even for transactions newer than this cycle's fixed chain head.
        if (info.slot <= scan.upperSlot) {
          const row = this.#storage.db.prepare("SELECT signature,slot,data FROM pending WHERE signature=?").get(info.signature), prior = row && this.#listed(row), failed = info.err !== null;
          if (prior && (prior.slot !== info.slot || prior.failed !== failed)) throw new Error("conflicting indexer transaction evidence");
          if (!prior) {
            if (pendingCount++ >= this.maximumPending) throw new Error("indexer pending history capacity exhausted");
            this.#storage.db.prepare("INSERT INTO pending VALUES (?,?,?)").run(info.signature, info.slot, this.#seal({ slot: info.slot, failed } satisfies Listed, `pending:${info.signature}`));
            scan.counts.pending++;
          }
          this.#storage.db.prepare("INSERT INTO members VALUES (?,?)").run(program, info.signature);
          scan.counts.members++;
          if (previous?.slot === info.slot && previous.slot <= scan.upperSlot) scan.counts.edges += Number(this.#storage.db.prepare("INSERT OR IGNORE INTO edges VALUES (?,?)").run(info.signature, previous.signature).changes);
        }
        previous = { signature: info.signature, slot: info.slot };
      }
      if (!reached && page.length < limit && position.until) throw new Error("saved indexer cursor missing from provider history");
      position.previous = previous; position.before = page.at(-1)?.signature ?? before;
      if (reached || page.length < limit) { position.done = true; scan.nextProgram++; }
      this.#put("scan", scan);
    });
  }
  /** The next transactions to apply, oldest first and at most `limit`. */
  next(limit: number): Pending[] {
    this.assertOwned(); const scan = this.scan();
    if (!scan || scan.nextProgram !== scan.programs.length) return [];
    let rows = this.#storage.db.prepare("SELECT signature,slot,data FROM pending ORDER BY slot LIMIT ?").all(limit + 1);
    if (rows.length > limit) {
      // Order needs whole slots: leave the last one for later, or take all of it if it is the only one.
      const last = rows.at(-1)!.slot!, whole = rows.filter(row => row.slot !== last);
      rows = whole.length ? whole : this.#storage.db.prepare("SELECT signature,slot,data FROM pending WHERE slot=? LIMIT ?").all(last, this.maximumSlot + 1);
      if (rows.length > this.maximumSlot) throw new Error("indexer slot exceeds bounded ordering capacity");
    }
    const slots = new Map<number, Pending[]>();
    for (const row of rows) {
      const slot = Number(row.slot), group = slots.get(slot) ?? []; slots.set(slot, group);
      group.push({ signature: String(row.signature), ...this.#listed(row),
        programs: this.#storage.db.prepare("SELECT program FROM members WHERE signature=?").all(row.signature!).map(m => String(m.program)) });
    }
    return [...slots.values()].flatMap(group => this.#ordered(group)).slice(0, limit);
  }
  /** One slot's transactions in an order every program's list agrees with. */
  #ordered(group: Pending[]): Pending[] {
    if (group.length === 1) return group;
    const records = new Map(group.sort((a, b) => a.signature < b.signature ? -1 : 1).map(item => [item.signature, item]));
    const incoming = new Map([...records.keys()].map(s => [s, 0])), edges = new Map<string, string[]>();
    for (const signature of records.keys()) {
      const next = this.#storage.db.prepare("SELECT newer FROM edges WHERE older=?").all(signature).map(r => String(r.newer));
      edges.set(signature, next);
      for (const s of next) { if (!records.has(s)) throw new Error("invalid indexer ordering edge"); incoming.set(s, incoming.get(s)! + 1); }
    }
    const ready = [...records.keys()].filter(s => incoming.get(s) === 0), sorted: Pending[] = [];
    while (ready.length) { const s = ready.pop()!; sorted.push(records.get(s)!); for (const next of edges.get(s)!) { incoming.set(next, incoming.get(next)! - 1); if (!incoming.get(next)) ready.push(next); } }
    if (sorted.length !== records.size) throw new Error("inconsistent indexer transaction order"); return sorted;
  }
  /** Adds what a run of transactions changed and takes them off the spool, all or nothing. */
  commit(draft: Draft): void {
    const pockets = new Map<string, { position: number; version: number }>();
    this.#storage.transaction(() => {
      this.#owned(); const scan = this.scan(), head = this.#head(), db = this.#storage.db;
      for (const kind of ["registry", "census"] as const) {
        const before = draft.before(kind);
        if (before.nextIndex !== head[kind].nextIndex || before.root !== head[kind].root) throw new Error("indexer checkpoint differs from the indexed state");
      }
      for (const { tree, index, ...leaf } of draft.leaves) this.#record(tree, index, leaf);
      head.registry = draft.after("registry"); head.census = draft.after("census");
      for (const [pocket, entry] of draft.pockets) {
        const known = this.#pockets.get(pocket), row = known ? { position: known.position, version: known.version + 1 } : { position: head.pockets.size++, version: 1 };
        if (known && Number(db.prepare("DELETE FROM records WHERE kind='pocket' AND position=?").run(known.position).changes) !== 1) throw new Error("indexer records are missing or inconsistent");
        this.#record("pocket", row.position, { version: row.version, entry }); head.pockets.writes++; pockets.set(pocket, row);
      }
      for (const entry of draft.activity) this.#record("activity", head.activity.next++, entry);
      head.activity.from = Math.max(head.activity.from, head.activity.next - ACTIVITY_KEPT);
      if (draft.activity.length) db.prepare("DELETE FROM records WHERE kind='activity' AND position<?").run(head.activity.from);
      for (const [program, signature] of draft.cursors) head.cursors[program] = signature;
      for (const signature of draft.signatures) {
        if (!scan || Number(db.prepare("DELETE FROM pending WHERE signature=?").run(signature).changes) !== 1) throw new Error("indexer operation no longer pending");
        scan.counts.pending--;
        scan.counts.members -= Number(db.prepare("DELETE FROM members WHERE signature=?").run(signature).changes);
        scan.counts.edges -= Number(db.prepare("DELETE FROM edges WHERE older=? OR newer=?").run(signature, signature).changes);
      }
      this.#put("head", head); this.#put("scan", scan);
    });
    for (const [pocket, row] of pockets) this.#pockets.set(pocket, row);
  }
  finish(heads?: TreeHeads): boolean {
    return this.#storage.transaction(() => {
      this.assertOwned(); const scan = this.scan(); if (!scan || scan.nextProgram < scan.programs.length || this.pending()) return false;
      if (scan.treeAnchor) {
        if (!heads) throw new Error("indexer tree reconciliation required");
        assertTreeMatch(scan.treeAnchor, heads);
        assertTreeMatch(scan.treeAnchor, this.#head()); // What is saved must be what was compared.
      }
      this.#storage.db.prepare("DELETE FROM scanned").run(); this.#put("through", scan.upperSlot); this.#put("scan", null); return true;
    });
  }
}
