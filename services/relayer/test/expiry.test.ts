import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, expect, it } from "vitest";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { createRpcPool } from "@ghostlink/service-kit/rpc";
import { neverLanded } from "../src/expiry.js";

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const genesisHash = Keypair.generate().publicKey.toBase58();
const packet = { rawBase64: "AA==", signature: bs58.encode(new Uint8Array(64).fill(1)), blockhash: genesisHash,
  lastValidBlockHeight: 100, minContextSlot: 50, feeLamports: "5000", rentLamports: "0" };

interface Node { /** Oldest block it still has. */ history: number; /** Its record of the packet, if it has one. */ status: object | null; /** Methods it currently fails on. */ failing: string[] }
/** A provider whose finalized chain is far past the packet's last valid height. */
async function provider(node: Node) {
  const context = { slot: 200 }, answers: Record<string, () => unknown> = {
    getGenesisHash: () => genesisHash, getSlot: () => 200, getBlockHeight: () => 180, getFirstAvailableBlock: () => node.history,
    isBlockhashValid: () => ({ context, value: false }), getSignatureStatuses: () => ({ context, value: [node.status] }) };
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    const { id, method } = JSON.parse(raw);
    if (node.failing.includes(method)) { res.writeHead(503); res.end(); return; }
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id, result: answers[method]!() }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}
async function judge(...nodes: Node[]) {
  const pool = createRpcPool({ genesisHash, endpoints: await Promise.all(nodes.map(provider)) }); cleanups.push(() => pool.close());
  return neverLanded(pool.connection, packet);
}
const landed = { slot: 60, confirmations: null, err: null, confirmationStatus: "finalized" };

it("never joins one provider's history with another one's missing signature", async () => {
  const complete = { history: 1, status: landed, failing: ["getSignatureStatuses"] }, short = { history: 150, status: null, failing: [] };
  expect(await judge(complete, short)).toBeUndefined(); // The packet landed: the first one knows, the second cannot.
  expect(await judge(short, { ...complete, failing: [] })).toBeUndefined();
  expect(await judge({ ...short, failing: ["getFirstAvailableBlock"] }, complete)).toBeUndefined();
});
it("accepts the proof from any one provider that has all of it", async () => {
  const complete = { history: 1, status: null, failing: [] }, short = { history: 150, status: null, failing: [] };
  expect(await judge(short, complete)).toBe(200);
  expect(await judge({ ...complete, failing: ["isBlockhashValid"] }, complete)).toBe(200);
  expect(await judge(short, { ...short, history: 51 })).toBeUndefined();
});
