/** Transactions are read in parallel, applied strictly in order, and a scan runs on until it is finished. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { chain } from "./chain-fixture.js";
import { finalized } from "./transaction-fixture.js";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
const pause = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

describe("parallel reads", () => {
  it("applies registrations in order whatever order the answers arrive in, within the limit on requests", async () => {
    const c = chain(); for (let n = 0; n < 60; n++) c.registered(`R${n}`, 1 + Math.floor(n / 4));
    let active = 0, most = 0; const answer = c.connection.getTransaction.getMockImplementation()!;
    c.connection.getTransaction.mockImplementation(async signature => { most = Math.max(most, ++active); await pause((Number(signature.slice(1)) * 7) % 23); active--; return answer(signature); });
    const poller = c.start({ fetchConcurrency: 8 }); await poller.tick();
    expect(poller.status).toMatchObject({ catchingUp: false, lastError: null, appliedTotal: 60 }); c.matches(); expect(most).toBe(8); expect(c.connection.getTransaction).toHaveBeenCalledTimes(60);
  });
  it("keeps what came before a failed read, asks for less at once, and reads nothing twice that was saved", async () => {
    const c = chain(); for (let n = 0; n < 40; n++) c.registered(`R${n}`, 1 + n);
    let broken = true, active = 0, most = 0; const answer = c.connection.getTransaction.getMockImplementation()!;
    c.connection.getTransaction.mockImplementation(async signature => { most = Math.max(most, ++active); await pause(1); active--; if (broken && signature === "R20") throw new Error("synthetic outage"); return answer(signature); });
    const poller = c.start({ fetchConcurrency: 8 });
    await expect(poller.tick()).rejects.toThrow(/outage/); expect(c.store.registryLeaves).toHaveLength(20); expect(poller.database.snapshot().registryLeaves).toHaveLength(20); expect(most).toBe(8);
    broken = false; most = 0; c.connection.getTransaction.mockClear(); await poller.tick();
    c.matches(); expect(most).toBe(4); const read = c.connection.getTransaction.mock.calls.map(call => call[0]); expect(read).toEqual(Array.from({ length: 20 }, (_, n) => `R${n + 20}`));
  });
  it("saves the transactions before one that cannot be applied and names what is wrong", async () => {
    const c = chain(); for (let n = 0; n < 5; n++) c.registered(`R${n}`, 1 + n); c.register(6); c.registered("R6", 7); c.registered("R7", 8); // One registration is missing from the history.
    const poller = c.start(); await expect(poller.tick()).rejects.toThrow(/leaf gap/); expect(poller.database.snapshot().registryLeaves).toHaveLength(5); expect(poller.database.next(9).map(t => t.signature)).toEqual(["R6", "R7"]);
    await expect(poller.tick()).rejects.toThrow(/leaf gap/); expect(c.store.registryLeaves).toHaveLength(5);
  });
  it("finishes and saves the reads already admitted when it is told to drain, and starts no more", async () => {
    const c = chain(); for (let n = 0; n < 30; n++) c.registered(`R${n}`, 1 + n);
    const release: (() => void)[] = [], answer = c.connection.getTransaction.getMockImplementation()!;
    c.connection.getTransaction.mockImplementation(async signature => { await new Promise<void>(resolve => release.push(resolve)); return answer(signature); });
    const poller = c.start({ fetchConcurrency: 4 }), tick = poller.tick(); await vi.waitFor(() => expect(release).toHaveLength(4));
    poller.drain(); expect(poller.idle).toBe(false); release.forEach(go => go()); await tick;
    expect(poller.idle).toBe(true); expect(c.connection.getTransaction).toHaveBeenCalledTimes(4); expect(poller.database.snapshot().registryLeaves).toHaveLength(4);
  });
  it("spaces requests out for a provider with a rate limit, however many it may run at once", async () => {
    const c = chain(); for (let n = 0; n < 12; n++) c.add(`F${n}`, 1 + n, finalized(`F${n}`, 1 + n)); const at: number[] = [], answer = c.connection.getTransaction.getMockImplementation()!;
    c.connection.getTransaction.mockImplementation(async signature => { at.push(performance.now()); return answer(signature); });
    await c.start({ fetchConcurrency: 8, paceMs: 20 }).tick(); expect(at).toHaveLength(12); expect(at.at(-1)! - at[0]!).toBeGreaterThan(11 * 20 - 30);
  });
});

describe("polling loop", () => {
  it("goes on with a backlog at once and waits for the timer when there is none", async () => {
    const c = chain(); for (let n = 0; n < 24; n++) c.registered(`R${n}`, 1 + n);
    const poller = c.start({ maximumTransactions: 4 }), tick = vi.spyOn(poller, "tick"), started = Date.now(), polling = poller.start(30_000);
    try {
      await vi.waitFor(() => expect(poller.status.lastSuccessAt).not.toBeNull(), { timeout: 5000 }); c.matches(); expect(Date.now() - started).toBeLessThan(5000);
      const ticks = tick.mock.calls.length; expect(ticks).toBeGreaterThanOrEqual(6); await pause(100); expect(tick).toHaveBeenCalledTimes(ticks);
      c.registered("late", 90); c.state.head = 120; polling.wake(); await vi.waitFor(() => expect(c.store.registryLeaves).toHaveLength(25)); // A webhook hint.
    } finally { polling.stop(); }
    const ticks = tick.mock.calls.length; polling.wake(); await pause(30); expect(tick).toHaveBeenCalledTimes(ticks);
  });
  it("waits for the timer after an error instead of hammering the provider", async () => {
    const c = chain(); c.registered("R0", 1); c.connection.getTransaction.mockRejectedValue(new Error("synthetic outage")); vi.spyOn(console, "error").mockImplementation(() => {});
    const polling = c.start().start(30_000); await vi.waitFor(() => expect(console.error).toHaveBeenCalled(), { timeout: 5000 }); await pause(150); polling.stop();
    expect(c.connection.getTransaction).toHaveBeenCalledTimes(1);
  });
});
