/** A pocket transaction the provider lists only after the saved cursor has moved on is applied on a later scan. */
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Keypair, TransactionInstruction, type Connection, type PublicKey } from "@solana/web3.js";
import { POCKET, REGISTRY } from "@ghostlink/service-kit";
import { EncryptedSqlite } from "@ghostlink/service-kit/storage";
import { IndexerDatabase } from "../src/database.js";
import { Poller, type PollerOptions } from "../src/poller.js";
import { IndexerStore } from "../src/store.js";
import { finalized, frame, naming, programData } from "./transaction-fixture.js";

const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const [one, two] = [Keypair.generate().publicKey, Keypair.generate().publicKey], app = (n: number) => Buffer.alloc(32, n);
type Event = { line: string } | undefined;
const opened = (pocket: PublicKey, expiry: number, created = false): Event => ({ line: programData("SessionOpened", pocket.toBytes(), app(expiry % 256), Buffer.from([created ? 1 : 0]), u64(expiry)) });
const revoked = (pocket: PublicKey): Event => ({ line: programData("SessionRevoked", pocket.toBytes()) });
interface Row { signature: string; slot: number; event: Event; registry?: boolean; failed?: boolean }
/** A saved indexer over a list of transactions, oldest first. `hidden` ones are not listed yet. */
function setup(rows: Row[]) {
  const dir = mkdtempSync(join(tmpdir(), "indexer-late-")), path = join(dir, "indexer.db"), key = randomBytes(32), hidden = new Set<string>(), head = { slot: 1000 };
  const list = (program: PublicKey) => program.equals(POCKET) ? rows.filter(row => !hidden.has(row.signature)) : program.equals(REGISTRY) ? rows.filter(row => row.registry && !hidden.has(row.signature)) : [];
  const connection = {
    getSlot: vi.fn(async () => head.slot),
    getSignaturesForAddress: vi.fn(async (program: PublicKey, c: any) => { const all = [...list(program)].reverse(), from = c.before ? all.findIndex(row => row.signature === c.before) + 1 : 0;
      return all.slice(from, from + c.limit).map(({ signature, slot, failed }) => ({ signature, slot, err: failed ? "failed" : null, memo: null, blockTime: 0 })); }),
    getTransaction: vi.fn(async (signature: string) => { const { slot, event } = rows.find(row => row.signature === signature)!;
      return event ? finalized(signature, slot, [new TransactionInstruction({ programId: POCKET, keys: [], data: Buffer.alloc(8) })], frame(POCKET, event.line)) : finalized(signature, slot, [naming(POCKET)]); }),
  };
  let db: IndexerDatabase | undefined, store = new IndexerStore(); onTestFinished(() => { db?.close(); rmSync(dir, { recursive: true, force: true }); });
  const open = () => { db?.close(); store = new IndexerStore(); return db = new IndexerDatabase(path, key, "late"); };
  return { dir, path, key, rows, hidden, head, connection, open, read: () => connection.getTransaction.mock.calls.map(call => call[0]), store: () => store, db: () => db!,
    /** Scans until it is finished, with a restart before each tick. */
    async settle(options: PollerOptions = {}, pageSize = 250) {
      for (let n = 0, done = false; !done; n++) { expect(n).toBeLessThan(400); const database = open(), poller = new Poller(connection as unknown as Connection, store, [REGISTRY, POCKET], pageSize, "finalized", { database, ...options }); await poller.tick(); expect(poller.status.lastError).toBeNull(); done = !poller.status.catchingUp; }
    },
    pocket: (address: PublicKey) => store.pockets.get(address.toBase58()), kinds: () => store.activity.map(entry => entry.kind) };
}
/** What there is to know about pockets, without the times at which it was learned. */
const known = (store: IndexerStore) => Object.fromEntries([...store.pockets].map(([address, { createdAt: _, ...entry }]) => [address, JSON.parse(JSON.stringify(entry))]).sort());

describe("pocket transactions listed late", () => {
  it("are applied once, and leave the cursor where it is", async () => {
    const s = setup([{ signature: "A", slot: 700, event: opened(one, 9000, true) }, { signature: "B", slot: 710, event: revoked(one) }, { signature: "C", slot: 990, event: undefined }]); s.hidden.add("B");
    await s.settle(); expect(s.pocket(one)).toMatchObject({ revoked: false }); s.hidden.clear(); await s.settle(); expect(s.pocket(one)).toMatchObject({ revoked: true }); expect(s.db().snapshot().cursors![POCKET.toBase58()]).toBe("C");
    for (let n = 0; n < 3; n++) { s.head.slot += 20; await s.settle(); } expect(s.kinds()).toEqual(["SessionOpened", "SessionRevoked"]); expect(s.read()).toEqual(["A", "C", "B"]);
  });
  it.each([["a later slot", 720], ["a later place in the same slot", 710]])("do not undo what a newer one did in %s", async (_name, slot) => {
    const s = setup([{ signature: "A", slot: 700, event: opened(one, 9000, true) }, { signature: "B", slot: 710, event: revoked(one) }, { signature: "C", slot, event: opened(one, 9500) }, { signature: "D", slot: 900, event: undefined }]); s.hidden.add("B");
    await s.settle(); s.hidden.clear(); await s.settle(); expect(s.pocket(one)).toMatchObject({ revoked: false, sessionExpirySlot: "9500" }); expect(s.kinds()).toEqual(["SessionOpened", "SessionOpened", "SessionRevoked"]);
  });
  it.each([759, 760])("follow the list when two of one slot came late, one scan after the other (%i)", async slot => {
    const s = setup([{ signature: "A", slot, event: opened(one, 9000, true) }, { signature: "B", slot: 760, event: opened(one, 9500) }, { signature: "C", slot: 760, event: opened(one, 9900) }]); s.hidden.add("A").add("B");
    await s.settle(); s.hidden.delete("B"); await s.settle(); s.hidden.clear(); await s.settle(); expect(s.read()).toEqual(["C", "B", "A"]); expect(s.pocket(one)).toMatchObject({ sessionExpirySlot: "9900" });
  });
  it("complete a pocket whose first transaction was the late one", async () => {
    const s = setup([{ signature: "A", slot: 700, event: opened(one, 9000, true) }, { signature: "B", slot: 710, event: revoked(one) }]); s.hidden.add("A"); await s.settle(); expect(s.pocket(one)).toBeUndefined();
    s.hidden.clear(); await s.settle(); expect(s.pocket(one)).toMatchObject({ sessionExpirySlot: "9000", revoked: true });
  });
  it("are looked for in the last 300 slots before the previous scan, not in all history", async () => {
    const s = setup([{ signature: "A", slot: 699, event: opened(one, 9000, true) }, { signature: "B", slot: 700, event: opened(two, 9000, true) }, { signature: "C", slot: 990, event: undefined }]); s.hidden.add("A").add("B");
    await s.settle(); s.hidden.clear(); await s.settle(); expect([s.pocket(one), s.pocket(two)]).toMatchObject([undefined, { revoked: false }]);
  });
  it("are not applied again when another provider lists one after the cursor", async () => {
    const s = setup([{ signature: "A", slot: 700, event: opened(one, 9000, true) }, { signature: "B", slot: 700, event: undefined }]); await s.settle(); s.rows.reverse(); await s.settle(); expect(s.db().snapshot().cursors![POCKET.toBase58()]).toBe("A");
    s.head.slot = 5000; await s.settle(); await s.settle(); expect(s.kinds()).toEqual(["SessionOpened"]); expect(s.read()).toHaveLength(2);
  });
  /** A small reproducible generator: the same histories in every run. */
  const dice = (seed: number) => (sides: number) => { seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0; return (seed >>> 8) % sides; };
  it.each(Array.from({ length: Number(process.env.ROUNDS ?? 2) }, (_, seed) => seed))("lead to the same pockets as a list that was complete from the start (%i)", async seed => {
    const roll = dice(seed + 1), rows: Row[] = [], s = setup(rows); let slot = 1000;
    for (let round = 0; round < 3; round++) {
      s.hidden.clear();
      for (let n = 0, count = roll(12); n < count; n++) {
        slot += roll(3); const pocket = roll(2) ? one : two, event = [opened(pocket, 9000 + rows.length, true), revoked(pocket), undefined][roll(3)];
        rows.push({ signature: `T${rows.length}`, slot, event, registry: !roll(4), failed: !event && !roll(3) }); if (!roll(3)) s.hidden.add(rows.at(-1)!.signature);
      }
      s.head.slot = slot; await s.settle({ maximumPages: 1 + roll(3), maximumTransactions: 1 + roll(4) }, 1 + roll(6));
    }
    s.hidden.clear(); await s.settle(); const whole = setup(rows); whole.head.slot = slot; await whole.settle();
    expect(known(s.store())).toEqual(known(whole.store())); expect([...s.read()].sort()).toEqual([...whole.read()].sort()); expect([...s.kinds()].sort()).toEqual([...whole.kinds()].sort());
  }, 60_000);
});

describe("the record of recent transactions", () => {
  it("is refused with a missing or a foreign entry", async () => {
    const s = setup([{ signature: "A", slot: 700, event: opened(one, 9000, true) }, { signature: "B", slot: 710, event: undefined }]); await s.settle(); s.db().close(); const sql = new DatabaseSync(s.path);
    try {
      const [a, b] = sql.prepare("SELECT signature,data FROM recent ORDER BY signature").all(); sql.exec("DELETE FROM recent WHERE signature='B'"); expect(() => s.open()).toThrow(/recent transactions is missing/);
      sql.prepare("INSERT INTO recent VALUES ('B',?)").run(a!.data!); expect(() => s.open()).toThrow(); sql.prepare("UPDATE recent SET data=? WHERE signature='B'").run(b!.data!);
    } finally { sql.close(); }
    s.open();
  });
  it("begins with the next scan for state saved by an earlier version, whose unfinished list is read again", async () => {
    const s = setup([{ signature: "A", slot: 700, event: opened(one, 9000, true) }, { signature: "B", slot: 710, event: revoked(one) }, { signature: "C", slot: 720, event: undefined, failed: true }, { signature: "D", slot: 730, event: opened(two, 9000, true) }]);
    const database = s.open(), poller = new Poller(s.connection as unknown as Connection, s.store(), [REGISTRY, POCKET], 250, "finalized", { database, maximumTransactions: 1 }); s.connection.getTransaction.mockClear(); await poller.tick(); expect(s.db().pending()).toBe(3); s.db().close();
    // The earlier format: a plain `failed` column, which here says of a transaction that did run that it had failed, and no record of recent ones.
    const ns = "ghostlink:indexer:v1:" + createHash("sha256").update("late").digest("hex"), raw = new EncryptedSqlite(s.path, s.key, ns, { existing: true });
    const id = raw.open(raw.db.prepare("SELECT value FROM metadata WHERE name='indexer-instance-v1'").get()!.value as Uint8Array, `${ns}:instance:v1`).toString(), aad = `${ns}:${id}:head`;
    const { recent: _, ...head } = JSON.parse(raw.open(raw.db.prepare("SELECT data FROM state WHERE name='head'").get()!.data as Uint8Array, aad).toString()); raw.db.prepare("UPDATE state SET data=? WHERE name='head'").run(raw.seal(Buffer.from(JSON.stringify(head)), aad));
    raw.db.exec(`DROP TABLE recent; CREATE TABLE old (signature TEXT PRIMARY KEY, slot INTEGER NOT NULL, failed INTEGER NOT NULL) STRICT; INSERT INTO old SELECT signature,slot,signature IN ('B','C') FROM pending;
      DROP TABLE pending; ALTER TABLE old RENAME TO pending; CREATE INDEX pending_slot ON pending(slot);`); raw.close();
    await s.settle(); expect(s.read()).toEqual(["A", "B", "D"]); expect(s.pocket(one)).toMatchObject({ revoked: true }); expect(s.kinds()).toEqual(["SessionOpened", "SessionRevoked", "SessionOpened"]);
    await s.settle(); expect(s.read()).toHaveLength(3);
  });
});
