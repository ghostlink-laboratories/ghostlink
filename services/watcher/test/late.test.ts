/** A transaction the provider lists only after the saved cursor has moved on is found on a later scan. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { EncryptedSqlite } from "@ghostlink/service-kit/storage";
import { POCKET, eventDisc, executeChangeIx, frameAsProgramLogs } from "@ghostlink/service-kit";
import type { WatcherState } from "../src/state.js";
import type { WatcherOptions } from "../src/index.js";
import { info, pocket, proposalLogs, stateWorld } from "./state-fixture.js";
import { confirmed, naming, payer, propose } from "./transaction-fixture.js";

const clean: (() => void)[] = [];
afterEach(() => { for (const fn of clean.reverse()) fn(); clean.length = 0; });
const executedLogs = frameAsProgramLogs(POCKET.toBase58(), ["Program data: " + Buffer.concat([eventDisc("ChangeExecuted"), pocket.toBuffer()]).toString("base64")]);
const [PROPOSED, EXECUTED, OTHER] = ["Pocket change proposed — executable only after its timelock", "Pocket change executed after its timelock", "other"];
/** Transactions as [signature, slot, what it does], oldest first; `hidden` ones are not listed yet. */
function setup(...history: [string, number, string][]) {
  const w = stateWorld(), hidden = new Set<string>(), sent: string[] = [], head = { slot: 1000 }; clean.push(w.cleanup);
  w.chain.getSlot.mockImplementation(async () => head.slot);
  w.chain.getSignaturesForAddress.mockImplementation(async (_: unknown, c: any) => {
    const from = c.before ? history.findIndex(([signature]) => signature === c.before) : history.length;
    return history.slice(0, from).filter(([signature]) => !hidden.has(signature)).reverse().slice(0, c.limit).map(([signature, slot]) => info(signature, slot));
  });
  w.chain.getTransaction.mockImplementation(async (signature: string) => { const [, slot, what] = history.find(([name]) => name === signature)!;
    return what === PROPOSED ? confirmed(signature, slot, [propose(pocket)], proposalLogs) : what === EXECUTED ? confirmed(signature, slot, [executeChangeIx(payer, pocket)], executedLogs) : confirmed(signature, slot, [naming(POCKET)], []); });
  const notifier = { notify: async (subject: string, body: Record<string, unknown>) => { sent.push(`${body.signature} ${subject}`); } };
  const watch = (db: WatcherState = w.open(), options: WatcherOptions = {}) => ({ db, watcher: w.watcher(db, notifier, options) });
  return { w, history, hidden, sent, head, watch };
}

describe("transactions listed late", () => {
  it("raise their alerts once, and leave the cursor where it is", async () => {
    const s = setup(["T1", 700, PROPOSED], ["T2", 710, PROPOSED], ["T3", 720, OTHER], ["T4", 990, OTHER]); s.hidden.add("T2");
    let { db, watcher } = s.watch(); await watcher.tick(); expect(s.sent).toEqual([`T1 ${PROPOSED}`]); s.hidden.clear();
    await watcher.tick(); expect(s.sent).toEqual([`T1 ${PROPOSED}`, `T2 ${PROPOSED}`]); expect(db.snapshot().cursor).toBe("T4");
    for (let n = 0; n < 3; n++) { db.close(); ({ db, watcher } = s.watch()); s.head.slot += 20; await watcher.tick(); }
    expect(s.sent).toHaveLength(2); expect(s.w.chain.getTransaction).toHaveBeenCalledTimes(4); expect(watcher.status).toMatchObject({ catchingUp: false, lastError: null });
  });
  it("are found in small steps, too, with a restart after each", async () => {
    const s = setup(...Array.from({ length: 12 }, (_, n): [string, number, string] => [`T${n + 1}`, 800 + Math.floor(n / 3), n % 2 ? PROPOSED : OTHER])); for (const name of ["T2", "T6", "T8"]) s.hidden.add(name);
    const settle = async () => { for (let n = 0, done = false; !done; n++) { expect(n).toBeLessThan(60); const { db, watcher } = s.watch(undefined, { pageSize: 2, maximumPages: 1, maximumTransactions: 1 }); await watcher.tick(); done = !watcher.status.catchingUp; db.close(); } };
    await settle(); expect(s.sent).toEqual(["T4", "T10", "T12"].map(name => `${name} ${PROPOSED}`)); s.hidden.clear(); await settle(); await settle();
    expect(s.sent.slice(3)).toEqual(["T2", "T6", "T8"].map(name => `${name} ${PROPOSED}`)); expect(s.w.chain.getTransaction).toHaveBeenCalledTimes(12);
  }, 60_000);
  it.each([
    ["a newer execution", [["L", 700, PROPOSED], ["N", 710, EXECUTED]], 0], ["a newer proposal", [["L", 700, EXECUTED], ["N", 710, PROPOSED]], 1],
    ["a newer one of the same slot", [["L", 700, PROPOSED], ["N", 700, EXECUTED]], 0],
  ] as [string, [string, number, string][], number][])("send their alert without undoing %s", async (_name, history, pending) => {
    const s = setup(...history, ["T", 900, OTHER]), { watcher } = s.watch(); s.hidden.add("L"); await watcher.tick(); expect(watcher.pending.size).toBe(pending); s.hidden.clear();
    await watcher.tick(); expect(s.sent).toEqual([`N ${history[1]![2]}`, `L ${history[0]![2]}`]); expect(watcher.pending.size).toBe(pending);
  });
  it.each([["slot", 710], ["place in the same slot", 700]])("count when their %s is newer than what is known", async (_name, slot) => {
    const s = setup(["N", 700, PROPOSED], ["L", slot as number, EXECUTED], ["T", 900, OTHER]), { watcher } = s.watch(); s.hidden.add("L"); await watcher.tick(); expect(watcher.pending.size).toBe(1); s.hidden.clear(); await watcher.tick(); expect(watcher.pending.size).toBe(0);
  });
  it("are looked for in the last 300 slots before the previous scan, not in all history", async () => {
    const s = setup(["A", 699, PROPOSED], ["B", 700, PROPOSED], ...Array.from({ length: 40 }, (_, n): [string, number, string] => [`T${n}`, 100 + n, OTHER]).map(([name, slot]) => [name, slot + 601, OTHER] as [string, number, string])); s.hidden.add("A").add("B");
    const { watcher } = s.watch(undefined, { pageSize: 4 }); while (watcher.status.catchingUp) await watcher.tick(); s.hidden.clear(); await watcher.tick(); while (watcher.status.catchingUp) await watcher.tick();
    expect(s.sent).toEqual([`B ${PROPOSED}`]); s.head.slot = 2000; await watcher.tick(); while (watcher.status.catchingUp) await watcher.tick();
    s.w.chain.getSignaturesForAddress.mockClear(); await watcher.tick(); expect(s.w.chain.getSignaturesForAddress).toHaveBeenCalledOnce(); expect(s.sent).toHaveLength(1);
  });
  it("skips one it knows although another provider lists it before the cursor", async () => {
    const s = setup(["A", 700, PROPOSED], ["B", 700, OTHER]), { db, watcher } = s.watch(); await watcher.tick(); s.history.reverse();
    await watcher.tick(); expect(db.snapshot().cursor).toBe("A"); s.head.slot = 5000; for (let n = 0; n < 3; n++) await watcher.tick(); expect(s.sent).toEqual([`A ${PROPOSED}`]); expect(s.w.chain.getTransaction).toHaveBeenCalledTimes(2);
  });
});

describe("the record of processed transactions", () => {
  const namespaceOf = (scope: object) => "ghostlink:watcher-state:v1:" + createHash("sha256").update(JSON.stringify(scope)).digest("hex");
  it("begins with the next scan for state saved by an earlier version, so that no alert is sent again", async () => {
    const s = setup(["A", 700, PROPOSED], ["B", 710, PROPOSED], ["C", 990, OTHER]); s.hidden.add("A"); let { db, watcher } = s.watch(); await watcher.tick(); db.close(); s.hidden.clear();
    const ns = namespaceOf(s.w.scope), raw = new EncryptedSqlite(s.w.path, s.w.key, ns, { existing: true }), row = raw.db.prepare("SELECT data FROM state WHERE name='progress'").get()!;
    const { recorded: _, ...progress } = JSON.parse(raw.open(row.data as Uint8Array, `${ns}:progress`).toString()); raw.db.prepare("UPDATE state SET data=? WHERE name='progress'").run(raw.seal(Buffer.from(JSON.stringify(progress)), `${ns}:progress`)); raw.db.exec("DROP TABLE recorded"); raw.close();
    ({ db, watcher } = s.watch()); await watcher.tick(); expect(s.sent).toEqual([`B ${PROPOSED}`]); // What was missed before the upgrade stays missed.
    s.history.push(["D", 1005, PROPOSED], ["E", 1010, OTHER]); s.hidden.add("D"); s.head.slot = 1010; await watcher.tick(); s.hidden.clear(); await watcher.tick(); await watcher.tick(); expect(s.sent).toEqual([`B ${PROPOSED}`, `D ${PROPOSED}`]);
  });
  it("is refused with a missing or a foreign entry", async () => {
    const s = setup(["A", 700, PROPOSED], ["B", 710, PROPOSED]), { db, watcher } = s.watch(); await watcher.tick(); db.close(); const sql = new DatabaseSync(s.w.path);
    try {
      const [a, b] = sql.prepare("SELECT signature,data FROM recorded ORDER BY signature").all(); sql.exec("DELETE FROM recorded WHERE signature='B'"); expect(() => s.w.open()).toThrow(/processed transactions is missing/);
      sql.prepare("INSERT INTO recorded VALUES ('B',?)").run(a!.data!); expect(() => s.w.open()).toThrow(); sql.prepare("UPDATE recorded SET data=? WHERE signature='B'").run(b!.data!);
    } finally { sql.close(); }
    s.w.open().close();
  });
});
