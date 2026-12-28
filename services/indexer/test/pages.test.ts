/** Lists of signatures that are too large for one answer are read in smaller pages. */
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createServer } from "node:http";
import { Keypair, type Connection } from "@solana/web3.js";
import { REGISTRY } from "@ghostlink/service-kit";
import { createRpcPool } from "@ghostlink/service-kit/rpc";
import { Poller } from "../src/poller.js";
import { IndexerStore } from "../src/store.js";

/** A loopback provider with a list of failed transactions, which need no reading, some of them with a large entry. */
async function listed(count: number, long: (n: number) => boolean) {
  const genesis = Keypair.generate().publicKey.toBase58(), limits: number[] = [], state = { head: count, rows: [] as any[] };
  const add = (n: number) => state.rows.unshift({ signature: `S${n}`, slot: n, err: "failed", memo: long(n) ? "m".repeat(4000) : null, blockTime: null });
  for (let n = 1; n <= count; n++) add(n);
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk; const call = JSON.parse(body), config = call.params?.[1] ?? {};
    let result: unknown = call.method === "getGenesisHash" ? genesis : state.head;
    if (call.method === "getSignaturesForAddress") {
      limits.push(config.limit); const from = config.before ? state.rows.findIndex(row => row.signature === config.before) + 1 : 0; result = state.rows.slice(from, from + config.limit);
    }
    res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const pool = createRpcPool({ endpoints: [{ url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }], genesisHash: genesis, maxResponseBytes: 10_000, commitment: "finalized" });
  onTestFinished(() => { pool.close(); server.closeAllConnections(); server.close(); });
  return { pool, limits, state, add };
}

describe("signature pages", () => {
  it("shrink where the answer is too large, miss nothing, and grow back", async () => {
    const { pool, limits, state, add } = await listed(120, n => n > 80 && n <= 90);
    const store = new IndexerStore(), poller = new Poller(pool.connection, store, [REGISTRY], 16, "finalized", { maximumPages: 100 }), commit = vi.spyOn(poller.database, "commit");
    const applied = () => commit.mock.calls.flatMap(([draft]) => draft.signatures); await poller.tick();
    expect(applied()).toEqual(Array.from({ length: 120 }, (_, n) => `S${n + 1}`)); expect(poller.status).toMatchObject({ catchingUp: false, lastError: null });
    // Two large entries fit into one answer. Every shorter page is full for its own limit, so none of them ended the list.
    expect(limits.slice(0, 6)).toEqual([16, 16, 16, 8, 4, 2]); expect(limits.at(-1)).toBe(16); expect(pool.status().endpoints[0]).toMatchObject({ failures: 0, state: "available" });
    // The saved cursor is still found with small pages, and what is behind it is not read again.
    commit.mockClear(); limits.length = 0; for (let n = 121; n <= 130; n++) add(n); state.head = 130; state.rows.slice(0, 10).forEach(row => { row.memo = "m".repeat(4000); }); await poller.tick();
    expect(applied()).toEqual(Array.from({ length: 10 }, (_, n) => `S${n + 121}`)); expect(limits.slice(0, 4)).toEqual([16, 8, 4, 2]); expect(poller.status.catchingUp).toBe(false);
  });
  it("ask for 250 signatures unless told otherwise", async () => {
    const getSignaturesForAddress = vi.fn(async () => []); await new Poller({ getSlot: async () => 1, getSignaturesForAddress } as unknown as Connection, new IndexerStore(), [REGISTRY]).tick();
    expect(getSignaturesForAddress).toHaveBeenCalledExactlyOnceWith(REGISTRY, { limit: 250, before: undefined, minContextSlot: 1 }, "confirmed");
  });
});
