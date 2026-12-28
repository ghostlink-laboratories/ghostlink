/** What the signature lists of a scan said about a transaction is sealed until the transaction is applied. */
import { expect, it, onTestFinished } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { POCKET } from "@ghostlink/service-kit";
import { EncryptedSqlite } from "@ghostlink/service-kit/storage";
import { IndexerDatabase } from "../src/database.js";
import { IndexerStore } from "../src/store.js";

const program = POCKET.toBase58(), item = (signature: string, slot: number, err: string | null = null) => ({ signature, slot, err, memo: null, blockTime: 0 });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "indexer-listed-")), path = join(dir, "indexer.db"), key = randomBytes(32); let db: IndexerDatabase | undefined;
  onTestFinished(() => { db?.close(); rmSync(dir, { recursive: true, force: true }); });
  return { path, key, open: () => { db?.close(); return db = new IndexerDatabase(path, key, "listed"); }, edit: (change: (sql: DatabaseSync) => void) => { const sql = new DatabaseSync(path); try { change(sql); } finally { sql.close(); } } };
}

it("refuses a list in which a transaction was marked as failed, moved to another slot or replaced", () => {
  const s = setup(), db = s.open(); db.begin(9, [program], new Map()); db.page(program, undefined, [item("C", 3), item("B", 2, "failed"), item("A", 1)], 250);
  const listed = [{ signature: "A", slot: 1, failed: false }, { signature: "B", slot: 2, failed: true }, { signature: "C", slot: 3, failed: false }]; expect(db.next(9)).toMatchObject(listed);
  s.edit(sql => {
    const data = (signature: string) => sql.prepare("SELECT data FROM pending WHERE signature=?").get(signature)!.data!, own = data("A"), set = sql.prepare("UPDATE pending SET data=?,slot=? WHERE signature='A'");
    set.run(data("B"), 1); expect(() => db.next(9)).toThrow(); set.run(own, 4); expect(() => db.next(9)).toThrow(/changed/); set.run(own, 1); expect(db.next(9)).toMatchObject(listed);
  });
});
it("lists an unfinished scan of an earlier version again, and keeps what was applied from it", () => {
  const s = setup(); let db = s.open(); const store = new IndexerStore();
  db.begin(9, [program], new Map()); db.page(program, undefined, [item("C", 3), item("B", 2, "failed"), item("A", 1)], 250); store.checkpoint([{ signature: "A", events: [], programs: [program] }], draft => db.commit(draft)); db.close();
  // That version kept `failed` as a plain column. Here it says so of the wrong transaction.
  s.edit(sql => sql.exec(`CREATE TABLE old (signature TEXT PRIMARY KEY, slot INTEGER NOT NULL, failed INTEGER NOT NULL) STRICT; INSERT INTO old SELECT signature,slot,signature='C' FROM pending;
    DROP TABLE pending; ALTER TABLE old RENAME TO pending; CREATE INDEX pending_slot ON pending(slot); DROP TABLE IF EXISTS recent;`));
  db = s.open(); expect(db.snapshot().cursors).toEqual({ [program]: "A" }); expect(db.scan()).toMatchObject({ upperSlot: 9, nextProgram: 0, positions: { [program]: { until: "A", done: false } } }); expect(db.pending()).toBe(0); expect(db.finish()).toBe(false);
  db.page(program, undefined, [item("C", 3), item("B", 2, "failed"), item("A", 1)], 250); expect(db.next(9)).toMatchObject([{ signature: "B", failed: true }, { signature: "C", failed: false }]);
  const again = s.open(); expect(again.pending()).toBe(2); expect(again.instanceId).toMatch(/^[0-9a-f]{64}$/);
  const raw = new EncryptedSqlite(s.path, s.key, "ghostlink:indexer:v1:" + createHash("sha256").update("listed").digest("hex"), { existing: true }); try { expect(raw.db.prepare("SELECT name FROM pragma_table_info('pending')").all().map(row => row.name)).toEqual(["signature", "slot", "data"]); } finally { raw.close(); }
});
