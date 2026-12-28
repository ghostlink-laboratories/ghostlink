/** The derived state on disk: added to rather than rewritten, bound to its database, and refused when it is not whole. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Keypair } from "@solana/web3.js";
import { IncrementalTree, censusLeaf, fieldToBytes32, registryLeaf } from "@ghostlink/common";
import { REGISTRY } from "@ghostlink/service-kit";
import { EncryptedSqlite } from "@ghostlink/service-kit/storage";
import { IndexerDatabase } from "../src/database.js";
import { IndexerStore, type IndexedEvent } from "../src/store.js";
import { chain } from "./chain-fixture.js";

const cleanup: (() => void)[] = [], program = REGISTRY.toBase58(), info = (signature: string, slot = 1) => ({ signature, slot, err: null, memo: null, blockTime: 0 });
afterEach(() => { for (const f of cleanup.reverse()) f(); cleanup.length = 0; });
function world() {
  const dir = mkdtempSync(join(tmpdir(), "indexer-storage-")), key = randomBytes(32), scope = "synthetic storage"; cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const open = (name = "state") => { const db = new IndexerDatabase(join(dir, `${name}.sqlite`), key, scope); cleanup.push(() => db.close()); return db; };
  const raw = <T>(work: (db: DatabaseSync) => T, name = "state") => { const db = new DatabaseSync(join(dir, `${name}.sqlite`)); try { return work(db); } finally { db.close(); } };
  return { dir, key, scope, open, raw, path: join(dir, "state.sqlite") };
}
/** Events as the programs emit them, for both trees and one pocket after another. */
function programs() {
  const registry = new IncrementalTree(), census = new IncrementalTree(), key = () => Keypair.generate().publicKey;
  return {
    registered(slot: number, wallet = key()): IndexedEvent {
      const commitment = Buffer.concat([Buffer.alloc(1), randomBytes(31)]), leaf = registryLeaf(wallet.toBytes(), BigInt("0x" + commitment.toString("hex"))), leafIndex = BigInt(registry.append(leaf));
      return { kind: "Registered", wallet: wallet.toBase58(), commitment, leafIndex, leaf: fieldToBytes32(leaf), root: fieldToBytes32(registry.root), slot: BigInt(slot) };
    },
    snapshot(slot: number, amount: bigint, wallet = key(), mint = key()): IndexedEvent {
      const leaf = censusLeaf(wallet.toBytes(), mint.toBytes(), amount, BigInt(slot)), leafIndex = BigInt(census.append(leaf));
      return { kind: "SnapshotTaken", wallet: wallet.toBase58(), mint: mint.toBase58(), amount, leafIndex, leaf: fieldToBytes32(leaf), root: fieldToBytes32(census.root), slot: BigInt(slot) };
    },
    opened: (pocket: string, slot = 10n): IndexedEvent => ({ kind: "SessionOpened", pocket, appId: createHash("sha256").update(pocket).digest(), created: true, sessionExpirySlot: slot }),
  };
}
/** Lists the transactions as one program's history, then applies them in one run. */
function apply(db: IndexerDatabase, store: IndexerStore, transactions: { signature: string; slot: number; events: IndexedEvent[] }[]) {
  db.begin(transactions.at(-1)!.slot, [program], store.cursors);
  const previous = store.cursors.get(program), listed = [...transactions].reverse().map(t => info(t.signature, t.slot));
  db.page(program, undefined, previous ? [...listed, info(previous, 0)] : listed, 1000);
  return store.checkpoint(transactions.map(t => ({ ...t, programs: [program] })), draft => db.commit(draft));
}
const view = (store: IndexerStore) => ({ roots: [store.registry.root, store.census.root], slots: [store.registrySlots, store.censusSlots], bindings: store.bindings, census: store.latestCensus,
  pending: [store.pendingBindings, store.pendingCensus], pockets: store.pockets, activity: store.activity, cursors: store.cursors, served: [store.completedSize("registry"), store.completedSize("census")] });
const heads = (store: IndexerStore) => ({ registry: { nextIndex: store.registry.nextIndex, root: store.registry.root.toString() }, census: { nextIndex: store.census.nextIndex, root: store.census.root.toString() } });

describe("incremental state", () => {
  it("reads back exactly what the store held, over several scans", () => {
    const w = world(), db = w.open(), store = new IndexerStore(), p = programs(), wallet = Keypair.generate().publicKey, mint = Keypair.generate().publicKey;
    apply(db, store, [{ signature: "A", slot: 160, events: [p.registered(160, wallet), p.opened("one")] }, { signature: "B", slot: 161, events: [p.snapshot(161, 5n, wallet, mint)] }, { signature: "C", slot: 162, events: [] }]);
    expect(db.finish()).toBe(true); store.advance(db.through());
    apply(db, store, [{ signature: "D", slot: 460, events: [p.snapshot(460, 6n, wallet, mint), p.registered(460), { kind: "SessionRevoked", pocket: "one" }] }, { signature: "E", slot: 610, events: [p.snapshot(610, 7n, wallet, mint), p.opened("two")] }]);
    expect(db.finish()).toBe(true); store.advance(db.through()); db.close();
    const again = w.open(), restored = new IndexerStore(); restored.restore(again.snapshot()); restored.advance(again.through());
    expect(view(restored)).toEqual(view(store)); expect(restored.latestCensus.get(`${wallet}:${mint}`)!.amount).toBe("6"); expect(restored.pockets.get("one")!.revoked).toBe(true);
    // And it goes on from there.
    apply(again, restored, [{ signature: "F", slot: 900, events: [p.registered(900), p.opened("one", 99n)] }]); expect(restored.registryLeaves).toHaveLength(3); expect(again.snapshot().pockets!.one).toMatchObject({ revoked: false, sessionExpirySlot: "99" });
  });
  it("serves the same roots and paths after a restart as before it, over more buckets than the program keeps", () => {
    const store = new IndexerStore(), p = programs(), restored = new IndexerStore(), slots = Array.from({ length: 180 }, (_, n) => 150 * n + n % 150);
    for (const slot of slots) { store.apply(p.registered(slot)); if (slot % 4 === 0) store.apply(p.snapshot(slot, 1n)); } store.advance(150 * 178);
    restored.restore(structuredClone(store.snapshot())); restored.advance(150 * 178);
    const served = (s: IndexerStore) => (["registry", "census"] as const).map(kind => ({ size: s.completedSize(kind), root: s.completedRoot(kind), before: s.completeBeforeSlot(kind), recent: s.recentRoots(kind),
      through: [0, 149, 5000, 20_000, 150 * 178, 150 * 180].map(slot => s.rootThrough(kind, slot)), paths: [0, 7, 40].map(index => s.completedPath(kind, index)) }));
    expect(served(restored)).toEqual(served(store)); expect(store.recentRoots("registry")).toHaveLength(127);
    const next = [p.registered(150 * 180), p.snapshot(150 * 181, 2n)]; for (const s of [store, restored]) { for (const event of next) s.apply(event); s.advance(150 * 183); }
    expect(served(restored)).toEqual(served(store)); expect(restored.registry).toEqual(store.registry);
    const wrong = structuredClone(store.snapshot()); wrong.registrySlots![5] = 1; expect(() => new IndexerStore().restore(wrong)).toThrow(/slot regressed/);
  }, 60_000);
  it("keeps ownership while a long history is read back into the trees", async () => {
    const w = world(), c = chain(); for (let n = 0; n < 128; n++) c.registered(`R${n}`, 1 + Math.floor(n / 2));
    const first = w.open(); await c.start({ database: first }).tick(); c.matches(); first.close();
    // Reading back takes longer than the 90-second lease here: a minute passes each time the work looks up.
    let now = 0; const restored = new IndexerStore(), open = () => new IndexerDatabase(w.path, w.key, w.scope, () => now), db = open(); cleanup.push(() => db.close());
    const keep = db.keepLease.bind(db); const kept = vi.spyOn(db, "keepLease").mockImplementation(() => { now += 60_000; keep(); });
    const poller = c.start({ database: db }, restored); expect(kept.mock.calls.length).toBeGreaterThan(1); expect(restored.registry.root).toBe(c.registry.root); expect(open).toThrow(/already owned/); await poller.tick(); expect(poller.status).toMatchObject({ catchingUp: false, lastError: null });
  });
  it("writes only what a transaction adds, however large the state is", () => {
    const w = world(), db = w.open(), store = new IndexerStore(), p = programs();
    for (let i = 0; i < 4000; i++) store.pockets.set(`pocket-${i}`, { pocket: `pocket-${i}`, appIdHex: "ab".repeat(32), createdAt: new Date(0).toISOString(), sessionExpirySlot: "1", revoked: false });
    db.save(store); w.raw(raw => raw.exec("PRAGMA wal_checkpoint(TRUNCATE)"));
    expect(statSync(w.path).size).toBeGreaterThan(800_000);
    const wal = () => statSync(`${w.path}-wal`).size, before = wal();
    apply(db, store, Array.from({ length: 10 }, (_, i) => ({ signature: `S${i}`, slot: 1 + i, events: [p.opened(`pocket-${i * 7}`, 5n), p.registered(1 + i)] })));
    expect(wal() - before).toBeLessThan(400_000);
  });
  it("keeps no transaction signature once a scan is complete, only the cursor", () => {
    const w = world(), db = w.open(), store = new IndexerStore(), names = Array.from({ length: 300 }, (_, i) => `signature-${String(i).padStart(4, "0")}`);
    apply(db, store, names.map((signature, i) => ({ signature, slot: i + 1, events: i % 100 === 0 ? [programs().opened(`p${i}`)] : [] })));
    expect(db.pending()).toBe(0); expect(db.finish()).toBe(true);
    for (const table of ["pending", "members", "scanned", "edges"]) expect(w.raw(raw => raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n)).toBe(0);
    const saved = JSON.stringify(db.snapshot()); expect(names.filter(name => saved.includes(name))).toEqual([names.at(-1)]);
    // The cursor alone keeps an older transaction from being offered again.
    db.begin(400, [program], store.cursors); db.page(program, undefined, [info("next", 350), info(names.at(-1)!, 300), info(names.at(-2)!, 299)], 1000); expect(db.next(10).map(t => t.signature)).toEqual(["next"]);
  });
  it("keeps the newest activity only", () => {
    const w = world(), db = w.open(), store = new IndexerStore(); store.activity = Array.from({ length: 5000 }, (_, i) => ({ pocket: "p", kind: "Filled", at: "", detail: { n: String(i) } })); db.save(store);
    apply(db, store, [{ signature: "A", slot: 1, events: [programs().opened("p"), { kind: "SessionRevoked", pocket: "p" }] }]);
    expect(db.snapshot().activity).toEqual(store.activity); expect(store.activity).toHaveLength(5000); expect(store.activity[0]!.detail.n).toBe("2"); expect(w.raw(raw => raw.prepare("SELECT COUNT(*) AS n FROM records WHERE kind='activity'").get()!.n)).toBe(5000);
  });
});

describe("runs of transactions", () => {
  it("keeps the transactions before one that cannot be applied and nothing of that one", () => {
    const w = world(), db = w.open(), store = new IndexerStore(), p = programs(), [a, b, missing, c] = [p.registered(1), p.registered(2), p.registered(3), p.registered(4)]; void missing;
    expect(() => apply(db, store, [{ signature: "A", slot: 1, events: [a!] }, { signature: "B", slot: 2, events: [b!, p.opened("kept")] }, { signature: "D", slot: 4, events: [p.opened("lost"), p.opened("kept", 77n), c!] }])).toThrow(/gap/);
    expect(store.registryLeaves).toHaveLength(2); expect([...store.pockets.keys()]).toEqual(["kept"]); expect(store.pockets.get("kept")!.sessionExpirySlot).toBe("10"); expect(store.activity).toHaveLength(1); expect(store.cursors.get(program)).toBe("B");
    expect(db.next(10).map(t => t.signature)).toEqual(["D"]); expect(db.snapshot().registryLeaves).toEqual(store.registryLeaves); expect(db.snapshot().cursors).toEqual({ [program]: "B" });
  });
  it("changes neither memory nor disk when a write fails partway", () => {
    const w = world(), db = w.open(), store = new IndexerStore(), p = programs(), events = [p.registered(1), p.opened("one"), p.registered(1)];
    const fault = new DatabaseSync(w.path); cleanup.push(() => fault.close()); fault.exec("CREATE TRIGGER disk_failure BEFORE INSERT ON records WHEN NEW.position=1 BEGIN SELECT RAISE(ABORT,'disk full'); END");
    expect(() => apply(db, store, [{ signature: "A", slot: 1, events }])).toThrow(/disk full/); const empty = view(new IndexerStore());
    expect(view(store)).toEqual(empty); expect(db.pending()).toBe(1); expect(db.snapshot()).toMatchObject({ registryLeaves: [], pockets: {}, cursors: {} });
    fault.exec("DROP TRIGGER disk_failure"); store.checkpoint([{ signature: "A", events, programs: [program] }], draft => db.commit(draft));
    expect(store.registryLeaves).toHaveLength(2); expect(db.finish()).toBe(true); expect(db.snapshot().registryLeaves).toEqual(store.registryLeaves);
  });
  it("refuses to add to a checkpoint that is not the state it holds", () => {
    const w = world(), db = w.open(), p = programs(), store = new IndexerStore(), a = p.registered(1), b = p.registered(2);
    apply(db, store, [{ signature: "A", slot: 1, events: [a] }]); db.finish(); const other = new IndexerStore(); other.apply(a); other.apply(b);
    db.begin(5, [program], store.cursors); db.page(program, undefined, [info("C", 5), info("A")], 10);
    expect(() => other.checkpoint([{ signature: "C", events: [], programs: [program] }], draft => db.commit(draft))).toThrow(/differs/); expect(db.pending()).toBe(1);
  });
  it("orders and applies a slot with more transactions than one run holds", () => {
    const w = world(), db = w.open(), store = new IndexerStore(), names = Array.from({ length: 5000 }, (_, i) => createHash("sha256").update(String(i)).digest("hex")), newest = [...names].reverse();
    db.begin(7, [program], store.cursors); for (let from = 0; from <= 5000; from += 1000) db.page(program, from ? newest[from - 1] : undefined, newest.slice(from, from + 1000).map(s => info(s, 7)), 1000);
    const applied: string[] = [];
    for (let batch = db.next(2000); batch.length; batch = db.next(2000)) { applied.push(...batch.map(t => t.signature)); store.checkpoint(batch.map(t => ({ signature: t.signature, events: [], programs: t.programs })), draft => db.commit(draft)); }
    expect(applied).toEqual(names); expect(store.cursors.get(program)).toBe(names.at(-1)); expect(db.finish()).toBe(true);
  }, 60_000);
});

describe("state that is not whole", () => {
  function filled(w: ReturnType<typeof world>, name = "state") {
    const db = w.open(name), store = new IndexerStore(), p = programs();
    apply(db, store, [1, 2, 3].map(n => ({ signature: `S${n}`, slot: n, events: [p.registered(n), p.snapshot(n, BigInt(n)), p.opened(`pocket ${n}`)] }))); db.finish();
    const old = w.raw(raw => raw.prepare("SELECT data FROM records WHERE kind='pocket' AND position=1").get()!.data!, name);
    apply(db, store, [{ signature: "T", slot: 9, events: [{ kind: "SessionRevoked", pocket: "pocket 2" }] }]); db.finish(); db.close(); return old;
  }
  const changes: Record<string, (raw: DatabaseSync, old: any, dir: string) => unknown> = {
    "a leaf is missing": raw => raw.exec("DELETE FROM records WHERE kind='registry' AND position=1"),
    "the last leaf is missing": raw => raw.exec("DELETE FROM records WHERE kind='census' AND position=2"),
    "two leaves changed places": raw => raw.exec("UPDATE records SET position=9 WHERE kind='registry' AND position=0; UPDATE records SET position=0 WHERE kind='registry' AND position=1; UPDATE records SET position=1 WHERE kind='registry' AND position=9"),
    "a leaf is stored for the other tree": raw => raw.exec("UPDATE records SET data=(SELECT data FROM records WHERE kind='census' AND position=0) WHERE kind='registry' AND position=0"),
    "a record was altered": raw => { const row = raw.prepare("SELECT data FROM records WHERE kind='census' AND position=1").get()!.data as Uint8Array; row[40]! ^= 1; raw.prepare("UPDATE records SET data=? WHERE kind='census' AND position=1").run(row); },
    "a pocket record was put back to an older one": (raw, old) => raw.prepare("UPDATE records SET data=? WHERE kind='pocket' AND position=1").run(old),
    "an activity record is missing": raw => raw.exec("DELETE FROM records WHERE kind='activity' AND position=0"),
    "a record was added": raw => raw.exec("INSERT INTO records SELECT kind,9,data FROM records WHERE kind='registry' AND position=0"),
    "a leaf comes from another database under the same key": (raw, _old, dir) => { raw.exec(`ATTACH '${join(dir, "other.sqlite").replaceAll("\\", "/")}' AS other; UPDATE records SET data=(SELECT data FROM other.records WHERE kind='registry' AND position=0) WHERE kind='registry' AND position=0`); },
    "the head comes from another database under the same key": (raw, _old, dir) => { raw.exec(`ATTACH '${join(dir, "other.sqlite").replaceAll("\\", "/")}' AS other; UPDATE state SET data=(SELECT data FROM other.state WHERE name='head') WHERE name='head'`); },
    "the records table is gone": raw => raw.exec("DROP TABLE records"),
  };
  it.each(Object.keys(changes))("is refused and left as it is: %s", change => {
    const w = world(), old = filled(w); filled(w, "other"); w.open().close();
    w.raw(raw => changes[change]!(raw, old, w.dir)); w.raw(raw => raw.exec("PRAGMA wal_checkpoint(TRUNCATE)")); const before = readFileSync(w.path);
    expect(() => w.open()).toThrow(); expect(readFileSync(w.path)).toEqual(before); expect(w.raw(raw => raw.prepare("SELECT name FROM state WHERE name='lease'").all())).toEqual([]);
  });
  it("refuses the state of an earlier version and says how to go on", () => {
    const w = world(), namespace = "ghostlink:indexer:v1:" + createHash("sha256").update(w.scope).digest("hex"), storage = new EncryptedSqlite(w.path, w.key, namespace), id = "ab".repeat(32);
    storage.db.exec("CREATE TABLE state (name TEXT PRIMARY KEY, data BLOB NOT NULL) STRICT"); storage.db.prepare("INSERT INTO metadata VALUES ('indexer-instance-v1', ?)").run(storage.seal(Buffer.from(id), `${namespace}:instance:v1`));
    storage.db.prepare("INSERT INTO state VALUES ('snapshot', ?)").run(storage.seal(Buffer.from(JSON.stringify({ registryLeaves: [] })), `${namespace}:snapshot`)); storage.close(); const before = readFileSync(w.path);
    expect(() => IndexerDatabase.openExisting(w.path, w.key, w.scope, id)).toThrow("state of an earlier indexer version; create a new state directory with initialize.js, it is rebuilt from chain history");
    expect(readFileSync(w.path)).toEqual(before);
  });
  it("does not accept a saved tree other than the one compared with the chain", () => {
    const w = world(), db = w.open(), store = new IndexerStore(), p = programs(), anchor = { slot: 5, ...heads(store) };
    db.begin(5, [program], store.cursors, anchor); db.page(program, undefined, [info("A")], 10); store.checkpoint([{ signature: "A", events: [p.registered(1)], programs: [program] }], draft => db.commit(draft));
    expect(() => db.finish(heads(new IndexerStore()))).toThrow(/match finalized/); expect(db.through()).toBe(0);
  });
});
