/** A list with more transactions than the watcher holds at once is processed in parts, oldest first. */
import { afterEach, describe, expect, it } from "vitest";
import { POCKET } from "@ghostlink/service-kit";
import { info, pocket, proposalLogs, stateWorld } from "./state-fixture.js";
import { confirmed, naming, propose } from "./transaction-fixture.js";

const clean: (() => void)[] = [];
afterEach(() => { for (const fn of clean.reverse()) fn(); clean.length = 0; });
/** A list of `[name, slot]`, oldest first, in which every third transaction raises an alert. */
function setup(rows: [string, number][], capacity: number) {
  const w = stateWorld(), head = { slot: rows.at(-1)?.[1] ?? 1 }, sent: string[] = [], read: string[] = [], hidden = new Set<string>(); clean.push(w.cleanup); let pages = 0;
  const alerts = (name: string) => Number(name.slice(1)) % 3 === 0;
  w.chain.getSlot.mockImplementation(async () => head.slot);
  w.chain.getSignaturesForAddress.mockImplementation(async (_: unknown, c: any) => {
    pages++; const from = c.before ? rows.findIndex(([name]) => name === c.before) : rows.length;
    return rows.slice(0, from).filter(([name]) => !hidden.has(name)).reverse().slice(0, c.limit).map(([name, slot]) => info(name, slot));
  });
  w.chain.getTransaction.mockImplementation(async (name: string) => { read.push(name); const slot = rows.find(row => row[0] === name)![1]; return alerts(name) ? confirmed(name, slot, [propose(pocket)], proposalLogs) : confirmed(name, slot, [naming(POCKET)], []); });
  let db = w.open(w.scope, w.path, capacity);
  return { w, rows, head, sent, read, hidden, alerts, pages: () => pages, cursor: () => db.snapshot().cursor,
    /** One tick after a restart. True once the scan is finished. */
    async tick(pageSize: number, maximumPages = 3, maximumTransactions = 5) {
      db.close(); db = w.open(w.scope, w.path, capacity); const watcher = w.watcher(db, { notify: async (_subject, body) => { sent.push(String(body.signature)); } }, { pageSize, maximumPages, maximumTransactions, fetchConcurrency: 1 });
      await watcher.tick(); expect(watcher.status.lastError).toBeNull(); return !watcher.status.catchingUp;
    } };
}
const names = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, n) => `T${from + n}`);

describe("a scan with more transactions than fit", () => {
  it("goes on in parts, in order and without a gap, across restarts and with new transactions arriving", async () => {
    const s = setup(names(1, 23).map((name, n) => [name, 1000 * (n + 1)]), 4); let ticks = 0;
    while (!await s.tick(3)) { expect(++ticks).toBeLessThan(60); if (ticks === 2) s.rows.push(["T24", 23_100], ["T25", 23_200]); }
    expect(s.read).toEqual(names(1, 23)); expect(s.cursor()).toBe("T23"); s.head.slot = 23_200; while (!await s.tick(3)) expect(++ticks).toBeLessThan(80);
    expect(s.read).toEqual(names(1, 25)); expect(s.sent).toEqual(names(1, 25).filter(s.alerts));
    expect(s.pages()).toBeLessThan(40); // Every part is listed again once, not from the top each time.
  });
  it("needs no more than one place per transaction", async () => {
    const s = setup(names(1, 9).map((name, n) => [name, 1000 * (n + 1)]), 1); for (let n = 0; !await s.tick(1); n++) expect(n).toBeLessThan(60); expect(s.read).toEqual(names(1, 9));
  });
  /** A small reproducible generator: the same histories in every run. */
  const dice = (seed: number) => (sides: number) => { seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0; return (seed >>> 8) % sides; };
  it.each(Array.from({ length: Number(process.env.ROUNDS ?? 2) }, (_, seed) => seed))("processes each transaction once, whatever the sizes and whichever are listed late (%i)", async seed => {
    const roll = dice(seed + 1), rows: [string, number][] = [], expected: string[] = [], capacity = 3 + roll(6), pageSize = 1 + roll(capacity); let slot = 1000;
    const s = setup(rows, capacity); s.head.slot = slot;
    for (let round = 0; round < 3; round++) {
      s.hidden.clear(); const count = roll(16), from = rows.length;
      for (let n = 0; n < count; n++) { slot += roll(3) ? roll(4) : roll(200); rows.push([`T${rows.length + 1}`, slot]); if (!roll(5)) s.hidden.add(rows.at(-1)![0]); }
      expected.push(...rows.slice(from).filter(([name, at]) => !s.hidden.has(name) || at >= slot - 300).map(([name]) => name)); // One listed late may have left the window by the next scan.
      s.head.slot = slot; for (let n = 0; !await s.tick(pageSize, 1 + roll(4), 1 + roll(5)); n++) expect(n).toBeLessThan(500);
    }
    s.hidden.clear(); for (let n = 0; !await s.tick(pageSize); n++) expect(n).toBeLessThan(500);
    expect(new Set(s.read).size).toBe(s.read.length); expect(expected.filter(name => !s.read.includes(name))).toEqual([]); expect([...s.sent].sort()).toEqual(s.read.filter(s.alerts).sort());
  }, 60_000);
});
