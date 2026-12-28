/** Submission against a cluster whose confirmed head trails its processed head, through the real RPC pool. */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { CENSUS, POCKET, REGISTRY } from "@ghostlink/service-kit";
import { createRpcPool } from "@ghostlink/service-kit/rpc";
import { RelayerJournal, type RelayerPacket } from "../src/journal.js";
import { RelayerSubmission } from "../src/submission.js";
import { startCluster } from "./cluster.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function world(confirmedLagMs: number, latencyMs: number) {
  const genesisHash = Keypair.generate().publicKey.toBase58(), payer = Keypair.generate();
  const cluster = await startCluster({ genesisHash, confirmedLagMs, latencyMs }); cleanup.push(cluster.close);
  const pool = createRpcPool({ genesisHash, endpoints: [{ url: cluster.url }] }); cleanup.push(pool.close);
  const dir = mkdtempSync(join(tmpdir(), "relayer-slots-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const journal = new RelayerJournal(join(dir, "journal.db"), randomBytes(32), { genesisHash, payer: payer.publicKey.toBase58(),
    pocket: POCKET.toBase58(), registry: REGISTRY.toBase58(), census: CENSUS.toBase58() });
  cleanup.push(() => journal.close());
  const prepare = async (): Promise<RelayerPacket> => {
    const slot = cluster.head("confirmed"), blockhash = Keypair.generate().publicKey.toBase58();
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash, lastValidBlockHeight: slot + 150 })
      .add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }));
    tx.sign(payer);
    return { rawBase64: tx.serialize().toString("base64"), signature: bs58.encode(tx.signature!), blockhash,
      lastValidBlockHeight: slot + 150, minContextSlot: slot, feeLamports: "5000", rentLamports: "0" };
  };
  return { cluster, journal, prepare, submissions: new RelayerSubmission(pool.connection, journal) };
}

describe("processed and confirmed slot floors", () => {
  it.each([[900, 25], [500, 80]])("broadcasts every operation on its first submit when confirmed trails processed by %i ms", async (lag, latency) => {
    const w = await world(lag, latency);
    const ids = Array.from({ length: 10 }, () => randomBytes(32).toString("hex"));
    const receipts = await Promise.all(ids.map(id => w.submissions.submit(id, "02".repeat(32), w.prepare)));
    expect(new Set(w.cluster.sent.map(packet => packet.signature)).size).toBe(10);
    expect(receipts.map(receipt => receipt.state)).toEqual(Array(10).fill("confirmed"));
    expect(w.cluster.refused()).toBe(0);
    // A repeated request reads the outcome; it never sends other bytes.
    expect((await w.submissions.submit(ids[0]!, "02".repeat(32), w.prepare)).signature).toBe(receipts[0]!.signature);
    expect(w.cluster.sent).toHaveLength(10);
  }, 60_000);
});
