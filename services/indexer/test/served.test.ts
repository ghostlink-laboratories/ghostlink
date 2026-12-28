/** Reads keep the last trees that were reconciled with the chain, for a bounded time, whatever the current scan does. */
import { afterEach, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { IncrementalTree, registryLeaf, bytes32ToField } from "@ghostlink/common";
import { REGISTRY } from "@ghostlink/service-kit";
import { IndexerDatabase } from "../src/database.js";
import type { Poller } from "../src/poller.js";
import { buildServer } from "../src/server.js";
import { IndexerStore } from "../src/store.js";
import { chain } from "./chain-fixture.js";
import { account } from "./tree-account.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const f of cleanup.reverse()) await f(); cleanup.length = 0; });
async function serve(store: IndexerStore, poller: Poller) {
  const server = buildServer(store, { database: poller.database, poller: poller.status, maximumSnapshotAgeMs: 300_000 });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return async (route: string) => { const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/${route}`); return { status: r.status, body: await r.json() as any }; };
}
/** Two registrations in a bucket that ended, scanned and served. */
async function served() {
  const c = chain(), first = c.registered("A", 160), second = c.registered("B", 161); c.state.head = 400;
  // The lease keeps its own clock, so that moving `Date` ages the served trees and nothing else.
  const database = new IndexerDatabase(":memory:", randomBytes(32), "synthetic", () => 0); cleanup.push(() => database.close());
  const poller = c.start({ maximumTransactions: 1, database }), get = await serve(c.store, poller);
  expect((await get("ready")).status).toBe(503);
  for (let n = 0; n < 20 && !poller.status.snapshotAt; n++) await poller.tick();
  expect((await get("ready")).status).toBe(200);
  return { c, poller, get, first, second, root: c.registry.root.toString() };
}
/** Only `Date` is faked: sockets and timers run normally. */
const later = (ms: number) => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });

it("serves the last reconciled trees through every step of the next scan, then the new ones", async () => {
  const { c, poller, get, first, root } = await served(), third = c.registered("C", 460); c.registered("D", 620); c.state.head = 900;
  const leaf = registryLeaf(first.wallet.toBytes(), bytes32ToField(first.commitment));
  const unchanged = async () => {
    expect((await get("ready")).status).toBe(200); expect((await get("health")).body.snapshot).toMatchObject({ slot: 400, maximumAgeMs: 300_000 });
    expect((await get("roots/registry")).body).toEqual({ tree: "registry", roots: [root], nextIndex: 2, completeBeforeSlot: "300" });
    const path = (await get("path/registry/0")).body; expect(path.root).toBe(root);
    expect(IncrementalTree.verify(leaf, { index: 0, siblings: path.siblings.map(BigInt) }, BigInt(root))).toBe(true);
    expect((await get("leaves/registry")).body.leaves).toHaveLength(2); expect((await get(`registry/binding/${third.wallet}`)).status).toBe(404);
  };
  // Hold every provider answer of the scan in turn: the trees being served never change or go away.
  let release: (() => void) | undefined;
  for (const method of ["getMultipleAccountsInfoAndContext", "getSignaturesForAddress", "getTransaction"] as const) {
    const answer = c.connection[method].getMockImplementation()! as (...args: any[]) => Promise<any>;
    c.connection[method].mockImplementation((async (...args: any[]) => { await new Promise<void>(resolve => { release = resolve; }); return answer(...args); }) as never);
  }
  let steps = 0;
  while (poller.status.snapshotSlot === 400) {
    const tick = poller.tick(); let done = false; void tick.finally(() => { done = true; });
    while (!done) { await vi.waitFor(() => expect(release !== undefined || done).toBe(true)); if (done) break; await unchanged(); steps++; const go = release!; release = undefined; go(); await new Promise(resolve => setImmediate(resolve)); }
    await tick; if (poller.status.snapshotSlot === 400) await unchanged();
  }
  expect(steps).toBeGreaterThanOrEqual(7);
  expect((await get("roots/registry")).body).toMatchObject({ nextIndex: 4, completeBeforeSlot: "900" }); expect((await get("roots/registry")).body.roots).toHaveLength(3);
  expect((await get(`registry/binding/${third.wallet}`)).body.leafIndex).toBe(2); expect((await get("ready")).body.snapshot.slot).toBe(900);
});

it("keeps serving through a provider outage until the trees are too old, and recovers", async () => {
  const { c, poller, get } = await served();
  c.connection.getMultipleAccountsInfoAndContext.mockRejectedValue(new Error("synthetic outage"));
  await expect(poller.tick()).rejects.toThrow(/outage/);
  expect((await get("health")).body.ok).toBe(false); expect((await get("roots/registry")).status).toBe(200);
  later(299_000); expect((await get("ready")).status).toBe(200); expect((await get("ready")).body.snapshot.ageMs).toBeGreaterThanOrEqual(299_000);
  later(2_000); expect((await get("ready")).status).toBe(503);
  for (const route of ["roots/registry", "path/registry/0", "leaves/registry", "registry/binding/x", "census/latest?wallet=x&mint=y", "pockets/x", "activity/x", "stats"]) expect((await get(route)).status).toBe(503);
  c.connection.getMultipleAccountsInfoAndContext.mockImplementation(c.trees); c.state.head = 1200;
  for (let n = 0; n < 20 && poller.status.snapshotSlot !== 1200; n++) await poller.tick(); expect((await get("ready")).status).toBe(200);
});

it("does not take a provider stuck at one slot for a recent view of the chain", async () => {
  const { poller, get } = await served();
  later(200_000); await poller.tick(); expect(poller.status.lastError).toBeNull(); expect((await get("ready")).status).toBe(200);
  later(101_000); await poller.tick(); expect(poller.status.lastError).toBeNull(); expect((await get("ready")).status).toBe(503);
});

it("never serves a scan that does not match the chain, and keeps the trees of the one before", async () => {
  const { c, poller, get, root } = await served();
  c.register(460); c.state.head = 900; // The provider omits this registration.
  await expect(poller.tick()).rejects.toThrow(/match finalized scan anchor/); await expect(poller.tick()).rejects.toThrow(/match finalized/);
  expect((await get("roots/registry")).body).toMatchObject({ roots: [root], nextIndex: 2 }); expect((await get("health")).body.ok).toBe(false);
  later(300_000); expect((await get("roots/registry")).status).toBe(503);
});

it("withdraws the trees at once when the chain's own ring contradicts them", async () => {
  const { c, poller, get } = await served(), other = new IncrementalTree(); other.append(1n); other.append(2n); other.append(3n); c.state.head = 900;
  c.connection.getMultipleAccountsInfoAndContext.mockImplementation(async (_addresses, config) => {
    const result = await c.trees(); // The confirmed read shows another root for the bucket being served.
    if ((config as { commitment: string }).commitment === "confirmed") result.value[0] = account(other, REGISTRY, [{ root: other.root, slot: 161 }]);
    return result;
  });
  await expect(poller.tick()).rejects.toThrow(/confirmed (ring|tree) contradicts/);
  expect(poller.status).toMatchObject({ rootsUsable: false, snapshotAt: null }); expect((await get("roots/registry")).status).toBe(503);
});

it("serves nothing after a restart until a scan has been reconciled again", async () => {
  const { c, poller } = await served(), store = new IndexerStore(); store.restore(JSON.parse(JSON.stringify(poller.database.snapshot())));
  const again = c.start({}, store), read = await serve(store, again);
  expect((await read("roots/registry")).status).toBe(503); c.state.head = 700; await again.tick(); expect((await read("roots/registry")).body.nextIndex).toBe(2);
});
