/** Reads leave `paceMs` between them, slow down for a provider that refuses, and never hold up a drain. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestPace } from "@ghostlink/service-kit";
import { info, pocket, proposalLogs, stateWorld } from "./state-fixture.js";
import { confirmed, propose } from "./transaction-fixture.js";

const clean: (() => void)[] = [];
afterEach(() => { for (const fn of clean.reverse()) fn(); clean.length = 0; });
/** `count` transactions; `at` holds the time and name of every read. */
function paced(count: number) {
  const w = stateWorld(), at: { name: string; time: number }[] = [], note = (name: string) => { at.push({ name, time: performance.now() }); }, broken = new Set<string>(); clean.push(w.cleanup);
  const rows = Array.from({ length: count }, (_, n) => info(`T${n + 1}`, n + 1)).reverse();
  w.chain.getSlot.mockImplementation(async () => { note("slot"); return count; });
  w.chain.getSignaturesForAddress.mockImplementation(async (_: unknown, c: any) => { note("page"); return c.before ? [] : rows; });
  w.chain.getTransaction.mockImplementation(async (signature: string) => { note(signature); if (broken.has(signature)) throw new Error("RPC pool unavailable"); return confirmed(signature, Number(signature.slice(1)), [propose(pocket)], proposalLogs); });
  const gaps = () => at.slice(1).map((read, n) => read.time - at[n]!.time); return { w, at, broken, gaps };
}

describe("watcher pace", () => {
  it("spaces every read, however many may run at once", async () => {
    const { w, at, gaps } = paced(8), db = w.open(); await w.watcher(db, undefined, { paceMs: 40 }).tick();
    expect(at.slice(0, 4).map(read => read.name)).toEqual(["slot", "page", "T1", "T2"]); expect(at).toHaveLength(10); expect(db.snapshot().cursor).toBe("T8"); for (const gap of gaps()) expect(gap).toBeGreaterThan(35);
  });
  it("slows down after a refusal, repeats nothing it saved, and returns to the set pace", async () => {
    const { w, at, broken, gaps } = paced(12), db = w.open(), watcher = w.watcher(db, undefined, { paceMs: 20, fetchConcurrency: 4 }); broken.add("T6");
    await expect(watcher.tick()).rejects.toThrow(/unavailable/); expect(db.snapshot().cursor).toBe("T5"); await expect(watcher.tick()).rejects.toThrow(/unavailable/);
    broken.clear(); at.length = 0; await watcher.tick(); expect(at.map(read => read.name)).toEqual(["T6", "T7", "T8", "T9", "T10", "T11", "T12"]);
    for (const gap of gaps()) expect(gap).toBeGreaterThan(50); // Two refusals: 50, then 100 ms, closing slowly.
  });
  it("reads faster while it is behind, if it was given a pace for that", async () => {
    for (const [catchUpPaceMs, behind] of [[2, 20 * 0.97 ** 4], [undefined, 20]] as const) {
      const { w } = paced(12), watcher = w.watcher(w.open(), undefined, { paceMs: 20, catchUpPaceMs, maximumTransactions: 4 }), gap = () => (watcher as unknown as { pace: RequestPace }).pace.gapMs;
      await watcher.tick(); expect(gap()).toBe(20); await watcher.tick(); expect(gap()).toBeCloseTo(behind); await watcher.tick(); expect(watcher.status.catchingUp).toBe(false); expect(gap()).toBe(20);
    }
  });
  it("ends a tick on time while reads wait for their turns, and goes on in the next", async () => {
    const { w, at } = paced(12), db = w.open(), watcher = w.watcher(db, undefined, { paceMs: 100, maximumTickMs: 450 }), start = performance.now();
    await watcher.tick(); expect(performance.now() - start).toBeLessThan(1500); expect(watcher.status).toMatchObject({ catchingUp: true, lastError: null }); expect(at.length).toBeLessThan(8);
    while (watcher.status.catchingUp) await watcher.tick(); expect(db.snapshot().cursor).toBe("T12"); expect(at).toHaveLength(14); // Slot, page and each transaction once.
  });
  it("drains at once although reads wait for their turns", async () => {
    const { w, at } = paced(12), db = w.open(), watcher = w.watcher(db, undefined, { paceMs: 1000 }), ticking = watcher.tick();
    await vi.waitFor(() => expect(at.map(read => read.name)).toContain("T1"), { timeout: 5000 }); const start = performance.now(); watcher.drain(); await ticking;
    expect(performance.now() - start).toBeLessThan(700); expect(db.snapshot().cursor).toBe("T1"); expect(at).toHaveLength(3); watcher.close();
  });
  it("refuses a pace out of range", () => { const { w } = paced(1), db = w.open(); for (const paceMs of [-1, 1001, 0.5]) expect(() => w.watcher(db, undefined, { paceMs })).toThrow(/pace/); });
});
