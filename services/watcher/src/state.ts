/** Durable ordered observations and an outbox of alerts that are delivered at least once. */
import { createHash, randomBytes } from "node:crypto";
import { PublicKey, type ConfirmedSignatureInfo } from "@solana/web3.js";
import { LATE_SLOTS } from "@ghostlink/service-kit";
import { EncryptedSqlite } from "@ghostlink/service-kit/storage";

export interface WatchScope { genesisHash: string; pocketProgram: string; payer: string | null; receiver: string; threshold: string }
/** A proposed change the crank waits for, in decimal strings. A pocket never uses a change id twice. */
export interface PendingChange { pocket: string; changeId: string; executableAt: string; proposedSlot: string }
export interface WatchSnapshot { cursor?: string; pending: PendingChange[] }
export interface WatchScan { upperSlot: number; until?: string; before?: string; previousSlot?: number; done: boolean; remaining: number }
export interface Observation { signature: string; slot: number; failed: boolean;
  /** Listed only after newer ones were processed; `newer` are those of its own slot. */
  late?: true; newer?: string[];
  /** Processed before, but this provider lists it after the cursor: only the cursor moves. */
  known?: true }
export interface Alert { subject: string; body: Record<string, unknown> }
/** One processed observation: the pending changes after it and the alerts it raises. */
export interface Step { observation: Observation; pending: PendingChange[]; alerts: Alert[] }
/** An alert waiting for the receiver. Its body, including `eventId`, never changes while it waits. */
export interface QueuedAlert extends Alert { sequence: number; queuedAt: number; /** When the receiver first refused it. */ refusedSince?: number }
/**
 * Behind the saved cursor the list is read on down to the slot `from`; `passed` are the processed ones met in the slot listed last.
 * A list with more transactions than can be held is taken in parts, the oldest first. A part begins after the signature
 * `start`, and `newer` holds where the parts begin that are listed again and processed after it, the oldest last.
 */
interface Scan extends WatchScan { from?: number; reached?: boolean; passed?: string[]; start?: string; newer?: (string | null)[] }
/** `open` names every undelivered outbox row, so a removed or restored row is noticed. `givenUp` counts abandoned alerts. */
interface Progress extends WatchSnapshot { outbox: { next: number; open: number[]; givenUp?: number } }
/** `recorded` describes the table of processed transactions: it has all those from the slot `since` on. */
interface RecordedProgress extends Progress { recorded: { size: number; since: number } }
/** Ingestion waits at this many undelivered alerts, unless the oldest can be given up. */
export const OUTBOX_CAPACITY = 10_000;
/** How long an alert must have been refused before a full outbox may give it up. */
export const GIVE_UP_AFTER_MS = 24 * 60 * 60 * 1000;
const slot = (value: number) => { if (!Number.isSafeInteger(value) || value < 0) throw new Error("invalid watcher slot"); };

export class WatcherState {
  readonly scope: Readonly<WatchScope>;
  #storage: EncryptedSqlite;
  #namespace: string;
  #openedInstanceId!: string;
  #token = randomBytes(32).toString("hex");
  #closed = false;
  /** Processed transactions a scan can meet again, and the pockets whose pending change they set or cleared. */
  #recorded = new Map<string, { slot: number; changed: string[] }>();
  constructor(path: string, key: Uint8Array, scope: WatchScope, private readonly clock = Date.now, private readonly maximum = 1_000_000, expectedId?: string) {
    this.scope = Object.freeze({ genesisHash: scope.genesisHash, pocketProgram: scope.pocketProgram, payer: scope.payer,
      receiver: scope.receiver, threshold: scope.threshold });
    for (const id of [scope.genesisHash, scope.pocketProgram, ...(scope.payer ? [scope.payer] : [])]) if (new PublicKey(id).toBase58() !== id) throw new Error("invalid watcher scope");
    if (!scope.receiver || scope.receiver.length > 128 || !/^(0|[1-9][0-9]{0,19})$/.test(scope.threshold) || BigInt(scope.threshold) > 0xffffffffffffffffn ||
      !Number.isSafeInteger(maximum) || maximum < 1) throw new Error("invalid watcher configuration");
    this.#namespace = "ghostlink:watcher-state:v1:" + createHash("sha256").update(JSON.stringify(this.scope)).digest("hex");
    this.#storage = new EncryptedSqlite(path, key, this.#namespace, { existing: expectedId !== undefined });
    try {
      if (this.#storage.recoveryId) throw new Error("restored watcher state requires independently reconciled history");
      this.#storage.transaction(() => {
        if (expectedId !== undefined) {
          this.#storage.db.prepare("SELECT name,data FROM state LIMIT 0").all();
          this.#storage.db.prepare("SELECT sequence,signature,slot,failed,data FROM observations LIMIT 0").all();
          this.#storage.db.prepare("SELECT signature FROM scanned LIMIT 0").all();
        } else {
          this.#storage.db.exec(`CREATE TABLE IF NOT EXISTS state (name TEXT PRIMARY KEY, data BLOB NOT NULL) STRICT;
            CREATE TABLE IF NOT EXISTS observations (sequence INTEGER PRIMARY KEY, signature TEXT NOT NULL UNIQUE, slot INTEGER NOT NULL, failed INTEGER NOT NULL, data BLOB NOT NULL) STRICT;
            CREATE TABLE IF NOT EXISTS scanned (signature TEXT PRIMARY KEY) STRICT;`);
          if (!this.instanceId) {
            this.#storage.db.prepare("INSERT INTO metadata VALUES ('watcher-instance-v1', ?)")
              .run(this.#storage.seal(Buffer.from(randomBytes(32).toString("hex")), this.#namespace + ":instance:v1"));
            if (!this.#get("snapshot") && !this.#get("progress")) this.#put("snapshot", { pending: [] });
            if (this.#get<number>("through") === undefined) this.#put("through", 0);
          }
        }
        const id = this.instanceId;
        if (!id || (expectedId !== undefined && id !== expectedId)) throw new Error("watcher state identity mismatch");
        if (!this.#get("snapshot") && !this.#get("progress")) throw new Error("watcher snapshot is missing");
        const through = this.#get<number>("through"); if (through === undefined) throw new Error("watcher progress floor is missing"); slot(through);
        this.#openedInstanceId = id; // Validate the pin before acquiring or changing the lease.
        const lease = this.#get<{ token: string; until: number }>("lease");
        if (lease && lease.until > this.clock()) throw new Error("watcher state is already owned by another worker");
        this.#put("lease", { token: this.#token, until: this.clock() + 90_000 });
        this.#openOutbox(); this.#openRecorded();
      });
    } catch (error) { this.#storage.close(); throw error; }
  }
  /**
   * State written before the outbox existed held one transaction's alerts and an acknowledgment index.
   * Its unacknowledged alerts move into the outbox unchanged, so the receiver still sees the same IDs.
   */
  #openOutbox(): void {
    const table = this.#storage.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'").get();
    const old = this.#get<WatchSnapshot>("snapshot");
    if (this.#get("progress")) {
      if (!table || old) throw new Error("watcher outbox is missing or inconsistent");
      this.outbox(); return;
    }
    if (table) throw new Error("watcher progress is missing");
    this.#storage.db.exec("CREATE TABLE outbox (sequence INTEGER PRIMARY KEY, data BLOB NOT NULL) STRICT;");
    const progress: Progress = { ...old!, outbox: { next: 0, open: [] } };
    const delivery = this.#get<{ signature: string; pending: PendingChange[]; alerts: Alert[]; next: number }>("delivery");
    if (delivery) {
      const first = this.next(1)[0];
      if (!first || first.signature !== delivery.signature) throw new Error("watcher delivery changed");
      for (const alert of delivery.alerts.slice(delivery.next)) this.#enqueue(progress, alert);
      progress.cursor = delivery.signature; progress.pending = delivery.pending; this.#dequeue([first]);
      this.#storage.db.prepare("DELETE FROM state WHERE name='delivery'").run();
    }
    this.#put("progress", progress); this.#storage.db.prepare("DELETE FROM state WHERE name='snapshot'").run();
  }
  /** State written before processed transactions were recorded starts with those of the next scan. Older ones are not looked for again. */
  #openRecorded(): void {
    const table = this.#storage.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recorded'").get(), progress = this.#get<RecordedProgress>("progress")!;
    if (!table && !progress.recorded) {
      this.#storage.db.exec("CREATE TABLE recorded (signature TEXT PRIMARY KEY, data BLOB NOT NULL) STRICT;");
      const since = progress.cursor === undefined ? 0 : Math.max(this.#get<number>("through")!, this.#get<Scan>("scan")?.upperSlot ?? 0) + 1;
      this.#put("progress", { ...progress, recorded: { size: 0, since } } satisfies RecordedProgress); return;
    }
    if (table && progress.recorded) for (const { signature, data } of this.#storage.db.prepare("SELECT signature,data FROM recorded").iterate()) {
      const entry = this.#decode<{ slot: number; changed: string[] }>(data as Uint8Array, `recorded:${signature}`);
      if (entry.slot >= progress.recorded.since) this.#recorded.set(String(signature), entry);
    }
    if (!table || this.#recorded.size !== progress.recorded?.size) throw new Error("watcher record of processed transactions is missing or changed");
  }
  get instanceId(): string | undefined {
    const row = this.#storage.db.prepare("SELECT value FROM metadata WHERE name='watcher-instance-v1'").get();
    if (!row) return;
    const plain = this.#storage.open(row.value as Uint8Array, this.#namespace + ":instance:v1");
    try { const id = plain.toString(); if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("invalid watcher state identity"); return id; }
    finally { plain.fill(0); }
  }
  static openExisting(path: string, key: Uint8Array, scope: WatchScope, expectedId: string, clock = Date.now): WatcherState {
    if (typeof expectedId !== "string" || !/^[0-9a-f]{64}$/.test(expectedId)) throw new Error("expected watcher state identity required");
    return new WatcherState(path, key, scope, clock, 1_000_000, expectedId);
  }
  #get<T>(name: string): T | undefined {
    const row = this.#storage.db.prepare("SELECT data FROM state WHERE name=?").get(name); if (!row) return;
    return this.#decode(row.data as Uint8Array, name);
  }
  #decode<T>(bytes: Uint8Array, id: string): T {
    const plain = this.#storage.open(bytes, `${this.#namespace}:${id}`);
    try { return JSON.parse(plain.toString()) as T; } finally { plain.fill(0); }
  }
  #encode(value: unknown, id: string): Uint8Array {
    const plain = Buffer.from(JSON.stringify(value));
    try {
      if (plain.length > 16 * 1024 * 1024) throw new Error("watcher state exceeds storage envelope");
      return this.#storage.seal(plain, `${this.#namespace}:${id}`);
    } finally { plain.fill(0); }
  }
  #put(name: string, value: unknown): void {
    this.#storage.db.prepare("INSERT INTO state VALUES (?,?) ON CONFLICT(name) DO UPDATE SET data=excluded.data").run(name, this.#encode(value, name));
  }
  assertOwned(): void {
    if (this.instanceId !== this.#openedInstanceId || this.#storage.recoveryId) throw new Error("watcher state identity or restore state changed");
    const lease = this.#get<{ token: string; until: number }>("lease"), now = this.clock();
    if (!Number.isSafeInteger(now) || !lease || lease.token !== this.#token || lease.until <= now) throw new Error("watcher state ownership lost");
  }
  renew(): void { this.#storage.transaction(() => { this.assertOwned(); this.#put("lease", { token: this.#token, until: this.clock() + 90_000 }); }); }
  close(): void {
    if (this.#closed) return;
    try { this.#storage.transaction(() => { if (this.#get<{ token: string }>("lease")?.token === this.#token) this.#storage.db.prepare("DELETE FROM state WHERE name='lease'").run(); }); }
    finally { this.#closed = true; this.#storage.close(); }
  }
  #progress(): RecordedProgress {
    this.assertOwned(); const progress = this.#get<RecordedProgress>("progress");
    if (!progress) throw new Error("watcher snapshot is missing"); return progress;
  }
  snapshot(): WatchSnapshot { const { outbox: _, recorded: __, ...snapshot } = this.#progress(); return snapshot; }
  scan(): Scan | undefined { this.assertOwned(); return this.#get<Scan>("scan"); }
  undelivered(): number { return this.#progress().outbox.open.length; }
  /** Alerts given up since this state was created. */
  givenUp(): number { return this.#progress().outbox.givenUp ?? 0; }
  /** Undelivered alerts, oldest first. */
  outbox(): QueuedAlert[] {
    const { open } = this.#progress().outbox;
    const rows = this.#storage.db.prepare("SELECT sequence,data FROM outbox ORDER BY sequence").all();
    if (rows.length !== open.length || rows.some((row, n) => row.sequence !== open[n])) throw new Error("watcher outbox rows are missing or changed");
    return rows.map(row => this.#alert(row));
  }
  #alert(row: Record<string, unknown>): QueuedAlert {
    return { sequence: Number(row.sequence), ...this.#decode<Omit<QueuedAlert, "sequence">>(row.data as Uint8Array, `outbox:${row.sequence}`) };
  }
  count(): number { this.assertOwned(); return Number(this.#storage.db.prepare("SELECT COUNT(*) AS n FROM observations").get()!.n); }
  through(): number {
    this.assertOwned(); const through = this.#get<number>("through");
    if (through === undefined) throw new Error("watcher progress floor is missing"); slot(through); return through;
  }
  begin(upperSlot: number): void {
    this.#storage.transaction(() => {
      this.assertOwned(); slot(upperSlot);
      if (this.scan() || this.count()) throw new Error("watcher scan already active");
      if (upperSlot < this.through()) throw new Error("watcher chain head regressed");
      const { cursor, recorded } = this.#progress();
      this.#put("scan", { upperSlot, until: cursor, from: recorded.since, done: false, remaining: 0 } satisfies Scan);
    });
  }
  /**
   * Stages one page of the list, newest first. Past the saved cursor it goes on to the slot `from`: whatever is
   * there and was not processed is late, because a provider listed it only after the cursor had moved on.
   */
  page(before: string | undefined, page: ConfirmedSignatureInfo[], limit: number): void {
    this.#storage.transaction(() => {
      this.assertOwned(); const scan = this.scan();
      if (!scan || scan.done || scan.before !== before || !Array.isArray(page) || page.length > limit) throw new Error("watcher page boundary changed");
      const met = scan.reached ? 0 : page.findIndex(info => info.signature === scan.until);
      const fresh = page.slice(0, met < 0 ? page.length : met).filter(info => info.slot <= scan.upperSlot).length;
      if (scan.remaining && fresh && scan.remaining + fresh > this.maximum) { // Too many to hold: what is staged so far waits until the older ones are done.
        (scan.newer ??= []).push(scan.start ?? null); scan.start = before; scan.remaining = 0; this.#storage.db.exec("DELETE FROM observations; DELETE FROM scanned;");
      }
      let previousSlot = scan.previousSlot, ended = false;
      let count = this.count(), seenCount = Number(this.#storage.db.prepare("SELECT COUNT(*) AS n FROM scanned").get()!.n);
      for (const info of page) {
        slot(info.slot);
        if (typeof info.signature !== "string" || !info.signature.length || info.signature.length > 128 || info.err === undefined ||
          info.signature === before || (previousSlot !== undefined && info.slot > previousSlot)) throw new Error("invalid watcher history");
        const cursor = !scan.reached && info.signature === scan.until; scan.reached ||= cursor;
        if (scan.reached && info.slot < (scan.from ?? Infinity)) { ended = true; break; }
        if (this.#storage.db.prepare("SELECT 1 FROM scanned WHERE signature=?").get(info.signature)) throw new Error("repeated watcher history");
        if (seenCount++ >= this.maximum * 2 + this.#recorded.size) throw new Error("watcher scan capacity exhausted");
        this.#storage.db.prepare("INSERT INTO scanned VALUES (?)").run(info.signature);
        const known = cursor || this.#recorded.has(info.signature);
        if (scan.reached) { if (info.slot !== previousSlot) scan.passed = []; if (known) (scan.passed ??= []).push(info.signature); }
        if (info.slot <= scan.upperSlot && !(known && scan.reached)) {
          if (count++ >= this.maximum * (scan.reached ? 2 : 1)) throw new Error("watcher queue capacity exhausted");
          const observation: Observation = { signature: info.signature, slot: info.slot, failed: info.err !== null, ...(scan.reached ? { late: true, newer: scan.passed } : known ? { known } : {}) };
          this.#storage.db.prepare("INSERT INTO observations VALUES (?,?,?,?,?)").run(scan.remaining, info.signature, info.slot, observation.failed ? 1 : 0,
            this.#encode(observation, `observation:${scan.remaining}:${info.signature}`));
          scan.remaining++;
        } else if (!scan.reached) scan.start = info.signature; // Newer than this scan: no need to list it again.
        previousSlot = info.slot;
      }
      if (!scan.reached && page.length < limit && scan.until) throw new Error("saved watcher cursor missing from provider history");
      scan.previousSlot = previousSlot; scan.before = page.at(-1)?.signature ?? before; scan.done = ended || page.length < limit;
      this.#put("scan", scan);
    });
  }
  /** The oldest unprocessed observations, in chain order, once the scan has reached the saved cursor. */
  next(limit: number): Observation[] {
    const scan = this.scan(); if (!scan?.done || !scan.remaining) return [];
    const rows = this.#storage.db.prepare("SELECT sequence,signature,slot,failed,data FROM observations WHERE sequence < ? ORDER BY sequence DESC LIMIT ?").all(scan.remaining, limit);
    if (rows.length !== Math.min(limit, scan.remaining)) throw new Error("watcher observation history is missing");
    return rows.map((row, n) => {
      if (row.sequence !== scan.remaining - 1 - n) throw new Error("watcher observation history is missing");
      const observation = this.#decode<Observation>(row.data as Uint8Array, `observation:${row.sequence}:${row.signature}`);
      if (observation.signature !== row.signature || observation.slot !== row.slot || observation.failed !== Boolean(row.failed)) throw new Error("watcher observation metadata changed");
      return observation;
    });
  }
  #enqueue(progress: Progress, alert: Alert): void {
    const sequence = progress.outbox.next++; progress.outbox.open.push(sequence);
    this.#storage.db.prepare("INSERT INTO outbox VALUES (?,?)").run(sequence, this.#encode({ subject: alert.subject, body: alert.body, queuedAt: this.clock() }, `outbox:${sequence}`));
  }
  #dequeue(observations: Observation[]): void {
    const scan = this.scan()!; scan.remaining -= observations.length; this.#put("scan", scan);
    for (const { signature } of observations) this.#storage.db.prepare("DELETE FROM observations WHERE signature=?").run(signature);
  }
  /** The pockets whose pending change was set or cleared by a processed transaction newer than this late one. */
  changedAfter(late: Observation): Set<string> {
    return new Set([...this.#recorded].filter(([signature, { slot }]) => slot > late.slot || late.newer?.includes(signature)).flatMap(([, { changed }]) => changed));
  }
  /**
   * Commits the oldest observations as processed: cursor, pending changes, their alerts and the dequeue, or none of it.
   * `changed` lists the pockets whose pending change a transaction set or cleared. A late one leaves the cursor alone.
   */
  record(steps: (Step & { changed?: string[] })[]): void {
    if (!steps.length) return;
    const recorded = new Map<string, { slot: number; changed: string[] }>();
    this.#storage.transaction(() => {
      const progress = this.#progress(), queue = this.next(steps.length), since = Math.max(progress.recorded.since, (this.scan()?.upperSlot ?? 0) - LATE_SLOTS);
      for (const [n, { observation, pending, alerts, changed = [] }] of steps.entries()) {
        const first = queue[n];
        if (!first || first.signature !== observation.signature || first.slot !== observation.slot || first.failed !== observation.failed) throw new Error("watcher observation changed");
        if (alerts.length > 256 || pending.length > 100_000) throw new Error("watcher event capacity exhausted");
        if (progress.outbox.open.length >= OUTBOX_CAPACITY) throw new Error("watcher outbox capacity exhausted");
        for (const [index, alert] of alerts.entries()) {
          const eventId = createHash("sha256").update(JSON.stringify([this.#namespace, first.signature, index, alert])).digest("hex");
          this.#enqueue(progress, { subject: alert.subject, body: { ...alert.body, eventId, signature: first.signature, observedSlot: first.slot,
            observedCommitment: "confirmed", genesisHash: this.scope.genesisHash, pocketProgram: this.scope.pocketProgram } });
        }
        if (!first.late) progress.cursor = first.signature;
        progress.pending = pending;
        if (!first.known && (first.late || first.slot >= since)) {
          recorded.set(first.signature, { slot: first.slot, changed }); progress.recorded.size++;
          this.#storage.db.prepare("INSERT INTO recorded VALUES (?,?)").run(first.signature, this.#encode({ slot: first.slot, changed }, `recorded:${first.signature}`));
        }
      }
      this.#put("progress", progress); this.#dequeue(queue);
    });
    for (const [signature, entry] of recorded) this.#recorded.set(signature, entry);
  }
  /** Forgets one alert after the receiver accepted it. */
  acknowledge(alert: QueuedAlert): void { this.#remove(alert.sequence, false); }
  /** Notes that the receiver refused an alert and returns for how long it has done so. */
  refuse(alert: QueuedAlert): number {
    const now = this.clock();
    if (alert.refusedSince === undefined) this.#storage.transaction(() => {
      if (!this.#progress().outbox.open.includes(alert.sequence)) throw new Error("watcher acknowledgment changed");
      const { sequence, ...saved } = { ...alert, refusedSince: now };
      if (this.#storage.db.prepare("UPDATE outbox SET data=? WHERE sequence=?").run(this.#encode(saved, `outbox:${sequence}`), sequence).changes !== 1) throw new Error("watcher outbox rows are missing or changed");
    });
    return now - (alert.refusedSince ?? now);
  }
  /** Removes an alert the receiver has refused for GIVE_UP_AFTER_MS. `report` gets it first: this is its last trace. */
  giveUp(sequence: number, report: (alert: QueuedAlert) => void): void {
    this.assertOwned(); const row = this.#storage.db.prepare("SELECT sequence,data FROM outbox WHERE sequence=?").get(sequence);
    if (!row) throw new Error("watcher outbox rows are missing or changed");
    const alert = this.#alert(row);
    if (alert.refusedSince === undefined || this.clock() - alert.refusedSince < GIVE_UP_AFTER_MS) throw new Error("watcher alert is too young to be given up");
    report(alert); this.#remove(sequence, true);
  }
  #remove(sequence: number, givenUp: boolean): void {
    this.#storage.transaction(() => {
      const progress = this.#progress(), index = progress.outbox.open.indexOf(sequence);
      if (index < 0) throw new Error("watcher acknowledgment changed");
      progress.outbox.open.splice(index, 1); if (givenUp) progress.outbox.givenUp = (progress.outbox.givenUp ?? 0) + 1;
      this.#put("progress", progress);
      if (this.#storage.db.prepare("DELETE FROM outbox WHERE sequence=?").run(sequence).changes !== 1) throw new Error("watcher outbox rows are missing or changed");
    });
  }
  /** Ends the scan, or goes on with its next part. True once nothing is left. */
  finish(): boolean {
    let forgotten: string[] = [];
    const finished = this.#storage.transaction(() => {
      this.assertOwned(); const scan = this.scan(); if (!scan?.done || scan.remaining || this.count()) return false;
      const progress = this.#progress(), since = Math.max(progress.recorded.since, scan.upperSlot - LATE_SLOTS), start = scan.newer?.pop();
      this.#storage.db.prepare("DELETE FROM scanned").run();
      if (start !== undefined) { // The next part ends where this one began. What was behind it is processed.
        const before = start ?? undefined;
        this.#put("scan", { upperSlot: scan.upperSlot, until: progress.cursor, from: since, before, start: before, newer: scan.newer, done: false, remaining: 0 } satisfies Scan); return false;
      }
      this.#put("through", scan.upperSlot); this.#storage.db.prepare("DELETE FROM state WHERE name='scan'").run();
      forgotten = [...this.#recorded].filter(([, { slot }]) => slot < since).map(([signature]) => signature);
      for (const signature of forgotten) this.#storage.db.prepare("DELETE FROM recorded WHERE signature=?").run(signature);
      progress.recorded = { size: progress.recorded.size - forgotten.length, since }; this.#put("progress", progress); return true;
    });
    for (const signature of forgotten) this.#recorded.delete(signature);
    return finished;
  }
}
