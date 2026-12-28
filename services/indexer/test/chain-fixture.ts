/** A finalized chain in memory: both trees with their root rings, binding accounts, history and transactions. */
import { createHash, randomBytes } from "node:crypto";
import { vi } from "vitest";
import { Keypair, type Connection, type PublicKey } from "@solana/web3.js";
import { IncrementalTree, bytes32ToField, censusLeaf, fieldToBytes32, registryLeaf, rootBucket } from "@ghostlink/common";
import { CENSUS, REGISTRY, bindingPda, registerIx } from "@ghostlink/service-kit";
import { Poller, type PollerOptions } from "../src/poller.js";
import { IndexerStore } from "../src/store.js";
import { finalized, frame, payer, programData } from "./transaction-fixture.js";
import { account } from "./tree-account.js";

const bindingDisc = createHash("sha256").update("account:Binding").digest().subarray(0, 8);
export const u64 = (n: number | bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };

export function chain() {
  const registry = new IncrementalTree(), census = new IncrementalTree(), accounts = new Map<string, any>(), transactions = new Map<string, any>(), history: any[] = [];
  const rings = { registry: [] as { root: bigint; slot: number }[], census: [] as { root: bigint; slot: number }[] }, state = { head: 100 };
  const append = (kind: "registry" | "census", leaf: bigint, slot: number) => {
    const tree = kind === "registry" ? registry : census, ring = rings[kind], index = tree.nextIndex; tree.append(leaf);
    if (ring.length && rootBucket(ring.at(-1)!.slot) === rootBucket(slot)) ring.pop();
    ring.push({ root: tree.root, slot }); return index;
  };
  const add = (signature: string, slot: number, tx: any) => { transactions.set(signature, tx); history.unshift({ signature, slot, err: null, memo: null, blockTime: 0 }); };
  /** Appends a registration; `line` is the event the registry logs for it. */
  const register = (slot: number) => {
    const wallet = Keypair.generate().publicKey, commitment = Buffer.concat([Buffer.alloc(1), randomBytes(31)]);
    const leaf = registryLeaf(wallet.toBytes(), bytes32ToField(commitment)), index = append("registry", leaf, slot);
    accounts.set(bindingPda(wallet).toBase58(), { owner: REGISTRY, executable: false, lamports: 1, data: Buffer.concat([bindingDisc, u64(index), commitment, u64(slot)]) });
    return { wallet, commitment, instruction: registerIx(payer, wallet, commitment), line: programData("Registered", u64(index), fieldToBytes32(leaf), fieldToBytes32(registry.root), wallet.toBytes(), commitment, u64(slot)) };
  };
  /** A registration in its own transaction. */
  const registered = (signature: string, slot: number) => { const r = register(slot); add(signature, slot, finalized(signature, slot, [r.instruction], frame(REGISTRY, r.line))); return r; };
  /** Appends a census leaf and returns the event line the census logs for it. */
  const snapshot = (slot: number, wallet: PublicKey, mint: Uint8Array, amount: bigint) => {
    const leaf = censusLeaf(wallet.toBytes(), mint, amount, BigInt(slot)), index = append("census", leaf, slot);
    return programData("SnapshotTaken", u64(index), fieldToBytes32(leaf), fieldToBytes32(census.root), wallet.toBytes(), mint, u64(amount), u64(slot));
  };
  /** Both tree accounts as they stand, the answer to every tree read. */
  const trees = async (_addresses?: unknown, _config?: unknown) => ({ context: { slot: state.head }, value: [
    account(registry, REGISTRY, rings.registry.length ? rings.registry : undefined), account(census, CENSUS, rings.census.length ? rings.census : undefined)] });
  const connection = {
    getSlot: vi.fn(async () => state.head),
    getSignaturesForAddress: vi.fn(async (program: PublicKey, options?: { before?: string; limit?: number }) => {
      if (!program.equals(REGISTRY)) return [];
      const from = options?.before ? history.findIndex(item => item.signature === options.before) + 1 : 0; return history.slice(from, from + (options?.limit ?? 1000));
    }),
    getTransaction: vi.fn(async (signature: string) => transactions.get(signature)),
    getAccountInfoAndContext: vi.fn(async (address: PublicKey, _config?: unknown) => ({ context: { slot: state.head }, value: accounts.get(address.toBase58()) ?? null })),
    getMultipleAccountsInfoAndContext: vi.fn(trees),
  };
  const store = new IndexerStore(), start = (options: PollerOptions = {}, into = store) => new Poller(connection as unknown as Connection, into, undefined, undefined, "finalized", { paceMs: 0, reconcileRoots: true, ...options });
  return { registry, census, state, accounts, trees, connection, store, add, register, registered, snapshot, start, matches: () => {
    if (store.registry.root !== registry.root || store.census.root !== census.root) throw new Error("the indexed trees differ from the chain");
  } };
}
