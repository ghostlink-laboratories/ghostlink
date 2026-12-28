/** A transaction that never loads is named; an outage is not blamed on one. */
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { buildServer } from "../src/server.js";
import { chain } from "./chain-fixture.js";

afterEach(() => { vi.restoreAllMocks(); });
const generic = "ingestion failed; preserving the durable checkpoint", named = /^transaction R3 cannot be read: reading it failed \d+ times in a row, although the RPC answers requests for others$/;
function setup(count: number) {
  const c = chain(), broken = new Set<string>(), answer = c.connection.getTransaction.getMockImplementation()!, registered: ReturnType<typeof c.registered>[] = []; const add = () => registered.push(c.registered(`R${registered.length + 1}`, registered.length + 1));
  while (registered.length < count) add();
  c.connection.getTransaction.mockImplementation(async signature => { if (broken.has(signature) || broken.has("all")) throw new Error("RPC pool unavailable"); return answer(signature); });
  return { c, broken, add, reads: () => c.connection.getTransaction.mock.calls.map(call => call[0]) };
}

describe("a transaction the provider never returns", () => {
  it("is named after three failures and passed once it loads", async () => {
    const { c, broken, reads } = setup(5), poller = c.start(); broken.add("R3");
    for (let n = 0; n < 3; n++) { await expect(poller.tick()).rejects.toThrow(/unavailable/); expect(poller.status.lastError).toBe(generic); }
    c.connection.getTransaction.mockClear(); await expect(poller.tick()).rejects.toThrow(named); expect(poller.status.lastError).toMatch(named); expect(c.store.registryLeaves).toHaveLength(2); expect(reads()[1]).toBe("R3"); expect(reads()[0]).not.toBe("R3");
    const server = buildServer(c.store, { poller: poller.status }); server.listen(0, "127.0.0.1"); await once(server, "listening"); onTestFinished(() => { server.close(); });
    const health = async () => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/health`)).json(); expect(await health()).toMatchObject({ ok: false, poller: { lastError: expect.stringMatching(named), catchingUp: true } });
    broken.clear(); await poller.tick(); expect(poller.status).toMatchObject({ lastError: null, catchingUp: false }); c.matches(); expect(await health()).toMatchObject({ ok: true, poller: { lastError: null } });
  });
  it("is named when it is the only one waiting, after another transaction was read as a test", async () => {
    const { c, broken, add, reads } = setup(2), poller = c.start(); await poller.tick(); add(); broken.add("R3"); c.connection.getTransaction.mockClear();
    for (let n = 0; n < 3; n++) await expect(poller.tick()).rejects.toThrow(/unavailable/); await expect(poller.tick()).rejects.toThrow(named); expect(reads()).toEqual(["R3", "R3", "R3", "R2", "R3"]);
  });
  it("is not blamed for an outage", async () => {
    const { c, broken, add } = setup(2), poller = c.start(); await poller.tick(); add(); add(); broken.add("all");
    for (let n = 0; n < 8; n++) { await expect(poller.tick()).rejects.toThrow(/unavailable/); expect(poller.status.lastError).toBe(generic); }
    broken.clear(); await poller.tick(); c.matches();
  });
});
