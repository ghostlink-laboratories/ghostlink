/** Transactions are read in parallel, applied strictly in order, and a scan runs on until it is finished. */
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createServer } from "node:http";
import { Keypair, PublicKey } from "@solana/web3.js";
import { REGISTRY, type RequestPace } from "@ghostlink/service-kit";
import { createRpcPool } from "@ghostlink/service-kit/rpc";
import { Poller } from "../src/poller.js";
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
  it("keeps what came before a failed read, slows down, and reads nothing twice that was saved", async () => {
    const c = chain(); for (let n = 0; n < 40; n++) c.registered(`R${n}`, 1 + n);
    let broken = true, active = 0, most = 0; const at: number[] = [], answer = c.connection.getTransaction.getMockImplementation()!;
    c.connection.getTransaction.mockImplementation(async signature => { most = Math.max(most, ++active); at.push(performance.now()); await pause(1); active--; if (broken && signature === "R20") throw new Error("synthetic outage"); return answer(signature); });
    const poller = c.start({ fetchConcurrency: 8 });
    await expect(poller.tick()).rejects.toThrow(/outage/); expect(c.store.registryLeaves).toHaveLength(20); expect(poller.database.snapshot().registryLeaves).toHaveLength(20); expect(most).toBe(8);
    broken = false; at.length = 0; c.connection.getTransaction.mockClear(); await poller.tick();
    c.matches(); for (let i = 1; i < 10; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThan(30); // At least 50 ms apart at first, then slowly closer.
    const read = c.connection.getTransaction.mock.calls.map(call => call[0]); expect(read).toEqual(Array.from({ length: 20 }, (_, n) => `R${n + 20}`));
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
  it("reads faster while it is behind, if it was given a pace for that", async () => {
    for (const [catchUpPaceMs, behind] of [[2, 20 * 0.97 ** 4], [undefined, 20]] as const) {
      const c = chain(); for (let n = 0; n < 12; n++) c.add(`F${n}`, 1 + n, finalized(`F${n}`, 1 + n));
      const poller = c.start({ paceMs: 20, catchUpPaceMs, maximumTransactions: 4 }), gap = () => (poller as unknown as { pace: RequestPace }).pace.gapMs;
      await poller.tick(); expect(gap()).toBe(20); await poller.tick(); expect(gap()).toBeCloseTo(behind); await poller.tick(); expect(poller.status.catchingUp).toBe(false); expect(gap()).toBe(20);
    }
  });
  it("spaces requests out for a provider with a rate limit, however many it may run at once", async () => {
    const c = chain(); for (let n = 0; n < 12; n++) c.add(`F${n}`, 1 + n, finalized(`F${n}`, 1 + n)); const at: number[] = [], answer = c.connection.getTransaction.getMockImplementation()!;
    c.connection.getTransaction.mockImplementation(async signature => { at.push(performance.now()); return answer(signature); });
    await c.start({ fetchConcurrency: 8, paceMs: 20 }).tick(); expect(at).toHaveLength(12); expect(at.at(-1)! - at[0]!).toBeGreaterThan(11 * 20 - 30);
  });
});

describe("a provider that refuses requests", () => {
  /** Answers like the chain fixture over HTTP, except while `limited`, when it answers 429. */
  async function provider(c: ReturnType<typeof chain>) {
    const state = { limited: false, requests: 0, refused: 0 }, genesis = Keypair.generate().publicKey.toBase58();
    const server = createServer(async (req, res) => {
      let body = ""; for await (const chunk of req) body += chunk; const call = JSON.parse(body); state.requests++;
      if (state.limited) { state.refused++; res.writeHead(429, { "retry-after": "10" }).end("slow down"); return; }
      const result = call.method === "getGenesisHash" ? genesis : call.method === "getSlot" ? c.state.head : call.method === "getSignaturesForAddress" ?
        (await c.connection.getSignaturesForAddress(new PublicKey(call.params[0]), call.params[1])).map(item => ({ ...item, err: "failed" })) : null; // Failed transactions are not read.
      res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const pool = createRpcPool({ endpoints: [{ url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }], genesisHash: genesis, commitment: "finalized" });
    onTestFinished(() => { pool.close(); server.closeAllConnections(); server.close(); }); return { state, pool };
  }
  it("is asked less and less, not again and again, and the scan finishes once it answers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const c = chain(); for (let n = 0; n < 10; n++) c.add(`F${n}`, 1 + n, finalized(`F${n}`, 1 + n)); const { state, pool } = await provider(c);
    const poller = new Poller(pool.connection, c.store, [REGISTRY], 5, "finalized", { maximumPages: 1, paceMs: 0 }); state.limited = true;
    const polling = poller.start(50); await pause(2500); const early = state.requests; expect(early).toBeGreaterThan(1); expect(early).toBeLessThanOrEqual(4); // 0, 0.5 and 1.5 s: the pool waits, too.
    state.limited = false; await vi.waitFor(() => expect(poller.status.lastSuccessAt).not.toBeNull(), { timeout: 15_000, interval: 50 }); polling.stop();
    expect(state.refused).toBeLessThanOrEqual(5); expect(poller.status).toMatchObject({ catchingUp: false, lastError: null });
  }, 60_000);
  it("is read more slowly than the operator's pace afterwards", async () => {
    const c = chain(); for (let n = 0; n < 24; n++) c.add(`F${n}`, 1 + n, finalized(`F${n}`, 1 + n)); const at: number[] = [], answer = c.connection.getTransaction.getMockImplementation()!; let limited = true;
    c.connection.getTransaction.mockImplementation(async signature => { at.push(performance.now()); if (limited && at.length > 8) throw new Error("RPC pool unavailable"); return answer(signature); });
    const poller = c.start({ paceMs: 40 }), gap = (from: number, to: number) => (at[to]! - at[from]!) / (to - from);
    await expect(poller.tick()).rejects.toThrow(/unavailable/); await expect(poller.tick()).rejects.toThrow(/unavailable/); limited = false; at.length = 0; await poller.tick();
    expect(poller.status.catchingUp).toBe(false); expect(at).toHaveLength(16); expect(gap(0, 8)).toBeGreaterThan(110); // Two refusals: 40, 80, then 160 ms, closing slowly.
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
