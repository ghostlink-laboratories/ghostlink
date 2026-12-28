/**
 * Ingestion speed against a loopback RPC, in its own thread, that answers after a fixed delay.
 * Synthetic history only: registrations, then transactions that merely name
 * a GhostLink program. Build first, then:
 *   node services/indexer/bench/throughput.mjs [registrations] [foreign] [latency ms] [concurrent reads]
 */
import { createServer } from "node:http";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { IncrementalTree, ROOT_HISTORY_SIZE, TREE_DEPTH, bytes32ToField, fieldToBytes32, registryLeaf, rootBucket } from "@ghostlink/common";
import { CENSUS, POCKET, REGISTRY, eventDisc, registerIx } from "@ghostlink/service-kit";
import { createRpcPool } from "@ghostlink/service-kit/rpc";
import { IndexerStore } from "../dist/store.js";
import { Poller } from "../dist/poller.js";

if (isMainThread) await measure(); else serve(workerData);

function serve({ genesis, head, accounts, latency, registry, newest, transactions }) {
  let requests = 0;
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const call = JSON.parse(body), config = call.params?.at(-1) ?? {}; requests++;
    await delay(latency);
    let result = null;
    if (call.method === "getGenesisHash") result = genesis;
    else if (call.method === "getSlot") result = head;
    else if (call.method === "getMultipleAccounts") result = { context: { slot: head }, value: accounts };
    else if (call.method === "getTransaction") result = transactions.get(call.params[0]) ?? null;
    else if (call.method === "getSignaturesForAddress") {
      const from = config.before ? newest.findIndex(h => h.signature === config.before) + 1 : 0; result = call.params[0] === registry ? newest.slice(from, from + (config.limit ?? 1000)) : [];
    }
    res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
  });
  server.listen(0, "127.0.0.1", () => parentPort.postMessage({ port: server.address().port })); parentPort.on("message", () => parentPort.postMessage({ requests }));
}

async function measure() {
  const [registrations = 500, foreign = 2000, latency = 50, fetchConcurrency] = process.argv.slice(2).map(Number);
  const genesis = Keypair.generate().publicKey.toBase58(), payer = Keypair.generate().publicKey, u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const tree = new IncrementalTree(), ring = [], history = [], transactions = new Map();

  /** The JSON a node returns for one successful transaction. */
  function record(slot, instruction, logs) {
    const signature = bs58.encode(randomBytes(64));
    const message = new Transaction({ feePayer: payer, recentBlockhash: genesis }).add(instruction).compileMessage();
    history.push({ signature, slot, err: null, memo: null, blockTime: null });
    transactions.set(signature, { slot, blockTime: null, version: "legacy", transaction: { signatures: [signature], message: {
      accountKeys: message.accountKeys.map(k => k.toBase58()), header: message.header, recentBlockhash: genesis, instructions: message.instructions } },
    meta: { err: null, fee: 5000, innerInstructions: [], preBalances: message.accountKeys.map(() => 1e9), postBalances: message.accountKeys.map(() => 1e9), logMessages: logs } });
  }
  let slot = 1000;
  for (let i = 0; i < registrations; i++) {
    const wallet = Keypair.generate().publicKey, commitment = Buffer.concat([Buffer.alloc(1), randomBytes(31)]);
    if (i % 4 === 0) slot++;
    const leaf = registryLeaf(wallet.toBytes(), bytes32ToField(commitment)); tree.append(leaf);
    const end = { bucket: rootBucket(slot), slot, root: tree.root };
    if (ring.at(-1)?.bucket === end.bucket) ring[ring.length - 1] = end; else ring.push(end);
    const data = Buffer.concat([eventDisc("Registered"), u64(i), fieldToBytes32(leaf), fieldToBytes32(tree.root), wallet.toBuffer(), commitment, u64(slot)]);
    record(slot, registerIx(payer, wallet, commitment), [`Program ${REGISTRY} invoke [1]`, "Program log: Instruction: Register",
      `Program data: ${data.toString("base64")}`, `Program ${REGISTRY} consumed 90000 of 200000 compute units`, `Program ${REGISTRY} success`]);
  }
  const boundary = history.length;
  for (let i = 0; i < foreign; i++) {
    if (i % 4 === 0) slot++;
    const instruction = SystemProgram.transfer({ fromPubkey: payer, toPubkey: Keypair.generate().publicKey, lamports: 1 });
    instruction.keys.push({ pubkey: REGISTRY, isSigner: false, isWritable: false });
    record(slot, instruction, [`Program ${SystemProgram.programId} invoke [1]`, `Program ${SystemProgram.programId} success`]);
  }
  const head = slot + 32;
  function treeAccount(owner, current, entries) {
    const roots = 16 + TREE_DEPTH * 32, data = Buffer.alloc(roots + ROOT_HISTORY_SIZE * 32 + 8 + ROOT_HISTORY_SIZE * 8);
    createHash("sha256").update("account:TreeState").digest().copy(data, 0, 0, 8); data.writeBigUInt64LE(BigInt(current.nextIndex), 8);
    const kept = entries.length ? entries.slice(-ROOT_HISTORY_SIZE) : [{ slot: 0, root: current.root }];
    kept.forEach((e, i) => { Buffer.from(fieldToBytes32(e.root)).copy(data, roots + 32 * i); data.writeBigUInt64LE(BigInt(e.slot), roots + ROOT_HISTORY_SIZE * 32 + 8 + 8 * i); });
    data[roots + ROOT_HISTORY_SIZE * 32] = kept.length - 1;
    return { owner: owner.toBase58(), executable: false, lamports: 1, rentEpoch: 0, data: [data.toString("base64"), "base64"] };
  }
  const accounts = [treeAccount(REGISTRY, tree, ring), treeAccount(CENSUS, new IncrementalTree(), [])];
  const rpc = new Worker(new URL(import.meta.url), { workerData: { genesis, head, accounts, latency, registry: REGISTRY.toBase58(), newest: [...history].reverse(), transactions } });
  const { port } = (await once(rpc, "message"))[0];
  const pool = createRpcPool({ genesisHash: genesis, endpoints: [{ url: `http://127.0.0.1:${port}` }] });
  const store = new IndexerStore(), poller = new Poller(pool.connection, store, [REGISTRY, CENSUS, POCKET], 1000, "finalized", { reconcileRoots: true, fetchConcurrency, paceMs: 0 });
  const total = history.length, started = performance.now(); let relevantAt, ticks = 0, longest = 0;
  const watch = setInterval(() => { if (!relevantAt && store.registry.nextIndex === registrations) relevantAt = performance.now(); }, 5);
  do {
    const from = performance.now(); await poller.tick(); ticks++; longest = Math.max(longest, performance.now() - from);
  } while (poller.status.catchingUp && performance.now() - started < 60_000);
  clearInterval(watch); const end = performance.now(); rpc.postMessage("requests"); const { requests } = (await once(rpc, "message"))[0], handled = total - (poller.status.catchingUp ? poller.database.pending() : 0);
  relevantAt ??= end;
  const rate = (n, ms) => n > 0 && ms > 0 ? (n / (ms / 1000)).toFixed(1) : "n/a";
  console.log(JSON.stringify({ latencyMs: latency, handled, of: total, seconds: +((end - started) / 1000).toFixed(1), ticks, longestTickMs: Math.round(longest), rpcRequests: requests,
    registrationsPerSecond: rate(Math.min(handled, boundary), relevantAt - started), foreignPerSecond: rate(handled - boundary, end - relevantAt), complete: !poller.status.catchingUp }));
  poller.database.close(); pool.close(); await rpc.terminate();
}
