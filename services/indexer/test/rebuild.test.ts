/** Transactions whose log is cut short, or that only name a program, must not stop indexing or change a tree. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import bs58 from "bs58";
import { Keypair, type Connection, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { IncrementalTree, censusLeaf, conservativePolicy, bytes32ToField, fieldToBytes32, registryLeaf } from "@ghostlink/common";
import {
  CENSUS, POCKET, REGISTRY, bindingPda, censusFeeVaultPda, encodePocketAccount, eventDisc, executeChangeIx, fillEndIx, parseLogOverrides, proposeChangeIx, registerIx, revokeSessionIx, snapshotIx,
} from "@ghostlink/service-kit";
import { Poller, type PollerOptions } from "../src/poller.js";
import { IndexerStore } from "../src/store.js";
import { finalized, frame, naming, payer, programData, withBalances } from "./transaction-fixture.js";
import { account } from "./tree-account.js";

afterEach(() => { vi.restoreAllMocks(); });
const u64 = (n: number | bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const bindingDisc = createHash("sha256").update("account:Binding").digest().subarray(0, 8);
const vault = censusFeeVaultPda().toBase58(), NATIVE = "So11111111111111111111111111111111111111112", FEE = 100_000;

/** The two trees and binding accounts as the programs keep them; every append returns the event line it logs. */
function chain() {
  const registry = new IncrementalTree(), census = new IncrementalTree(), accounts = new Map<string, any>(), transactions = new Map<string, any>(), history: any[] = [];
  const add = (signature: string, slot: number, tx: any) => { transactions.set(signature, tx); history.unshift({ signature, slot, err: null, memo: null, blockTime: 0 }); };
  const register = (slot: number) => {
    const wallet = Keypair.generate().publicKey, commitment = Buffer.concat([Buffer.alloc(1), randomBytes(31)]), index = registry.nextIndex;
    const leaf = registryLeaf(wallet.toBytes(), bytes32ToField(commitment)); registry.append(leaf);
    accounts.set(bindingPda(wallet).toBase58(), { owner: REGISTRY, executable: false, lamports: 1, data: Buffer.concat([bindingDisc, u64(index), commitment, u64(slot)]) });
    return { wallet, commitment, instruction: registerIx(payer, wallet, commitment), line: programData("Registered", u64(index), fieldToBytes32(leaf), fieldToBytes32(registry.root), wallet.toBytes(), commitment, u64(slot)) };
  };
  const snapshot = (slot: number, wallet: PublicKey, mint: Uint8Array, amount: bigint) => {
    const index = census.nextIndex, leaf = censusLeaf(wallet.toBytes(), mint, amount, BigInt(slot)); census.append(leaf);
    return programData("SnapshotTaken", u64(index), fieldToBytes32(leaf), fieldToBytes32(census.root), wallet.toBytes(), mint, u64(amount), u64(slot));
  };
  const connection = {
    getSlot: vi.fn(async () => 100), getSignaturesForAddress: vi.fn(async (program: PublicKey) => program.equals(REGISTRY) ? history : []),
    getTransaction: vi.fn(async (signature: string) => transactions.get(signature)),
    getAccountInfoAndContext: vi.fn(async (address: PublicKey, _config?: unknown) => ({ context: { slot: 100 }, value: accounts.get(address.toBase58()) ?? null })),
    getMultipleAccountsInfoAndContext: vi.fn(async () => ({ context: { slot: 100 }, value: [account(registry), account(census, CENSUS)] })),
  };
  const store = new IndexerStore(), start = (options: PollerOptions = {}) => new Poller(connection as unknown as Connection, store, undefined, undefined, "finalized", { paceMs: 0, reconcileRoots: true, ...options });
  return { registry, census, accounts, connection, store, add, register, snapshot, start, matches: () => {
    expect(store.registry.root).toBe(registry.root); expect(store.census.root).toBe(census.root);
  } };
}
const cut = (program: PublicKey) => [`Program ${program.toBase58()} invoke [1]`, "Program log: Instruction: x", "Log truncated"];

describe("transactions the indexer skips", () => {
  it.each([[["Log truncated"]], [["Program log: log truncated"]], [null], [["x".repeat(70_000)]], [frame(REGISTRY, programData("Registered", Buffer.alloc(144)))]])(
    "ignores one that never calls a GhostLink program, whatever its log holds", async logs => {
      const c = chain(), first = c.register(1); c.add("A", 1, finalized("A", 1, [first.instruction], frame(REGISTRY, first.line)));
      c.add("B", 2, finalized("B", 2, [naming(REGISTRY), naming(CENSUS), naming(POCKET)], logs));
      const last = c.register(3); c.add("C", 3, finalized("C", 3, [last.instruction], frame(REGISTRY, last.line)));
      const poller = c.start(); await poller.tick(); expect(poller.status).toMatchObject({ catchingUp: false, lastError: null, rootsUsable: true }); c.matches();
      expect(c.store.cursors.get(REGISTRY.toBase58())).toBe("C");
    });
  it("reads a log whose program text only looks like the truncation marker", async () => {
    const c = chain(), a = c.register(1); c.add("A", 1, finalized("A", 1, [a.instruction], frame(REGISTRY, "Program log: Log truncated", a.line)));
    await c.start().tick(); c.matches(); expect(c.connection.getAccountInfoAndContext).not.toHaveBeenCalled();
  });
});

describe("registrations with a cut log", () => {
  it("rebuilds them from the instruction and the binding account, and the next root still chains", async () => {
    const c = chain(), before = c.register(1), [one, two, three] = [c.register(2), c.register(2), c.register(2)], after = c.register(3);
    c.add("A", 1, finalized("A", 1, [before.instruction], frame(REGISTRY, before.line)));
    c.add("B", 2, finalized("B", 2, [naming(), one!.instruction, two!.instruction, three!.instruction], [...frame(REGISTRY, one!.line), ...cut(REGISTRY)]));
    c.add("C", 3, finalized("C", 3, [after.instruction], frame(REGISTRY, after.line)));
    const poller = c.start(); await poller.tick(); c.matches(); expect(poller.status.lastError).toBeNull(); expect(c.store.registryLeaves).toHaveLength(5);
    expect(c.store.pendingBinding(three!.wallet.toBase58())).toEqual({ leafIndex: 3, commitmentHex: three!.commitment.toString("hex"), slot: "2" });
    expect(c.connection.getAccountInfoAndContext.mock.calls.map(call => call[1])).toEqual([{ commitment: "finalized", minContextSlot: 2 }, { commitment: "finalized", minContextSlot: 2 }]);
  });
  it.each(["missing", "commitment", "slot", "owner"])("stops and names the transaction when the binding account contradicts it (%s)", async fault => {
    const c = chain(), a = c.register(2), key = bindingPda(a.wallet).toBase58(), binding = c.accounts.get(key); c.add("A", 2, finalized("A", 2, [a.instruction], cut(REGISTRY)));
    if (fault === "missing") c.accounts.delete(key); if (fault === "commitment") binding.data[20] ^= 1; if (fault === "slot") binding.data[48] ^= 1; if (fault === "owner") binding.owner = CENSUS;
    const poller = c.start(); await expect(poller.tick()).rejects.toThrow(/transaction A cannot be read/);
    expect(poller.status.lastError).toContain("transaction A"); expect(c.store.registryLeaves).toEqual([]); expect(c.store.cursors.size).toBe(0);
  });
  it("retries when the binding account cannot be read yet", async () => {
    const c = chain(), a = c.register(2); c.add("A", 2, finalized("A", 2, [a.instruction], cut(REGISTRY))); c.connection.getAccountInfoAndContext.mockRejectedValueOnce(new Error("outage"));
    const poller = c.start(); await expect(poller.tick()).rejects.toThrow(/outage/); await poller.tick(); c.matches();
  });
});

describe("snapshots with a cut log", () => {
  const token = Keypair.generate().publicKey, mint = Keypair.generate().publicKey, owner = Keypair.generate().publicKey;
  it("rebuilds token amounts from the transaction's own balances, for more snapshots than one log can hold", async () => {
    const c = chain(), count = 12, lines = Array.from({ length: count }, () => c.snapshot(5, owner, mint.toBytes(), 77n));
    c.add("A", 5, withBalances(finalized("A", 5, Array.from({ length: count }, () => snapshotIx(payer, owner, token, BigInt(FEE))), [...frame(CENSUS, lines[0]!), ...frame(CENSUS, lines[1]!), ...cut(CENSUS)]),
      { [payer.toBase58()]: 9_000_000, [vault]: 1_000_000 }, { [payer.toBase58()]: 9_000_000 - 5000 - count * FEE, [vault]: 1_000_000 + count * FEE }, [{ account: token, mint, owner, amount: "77" }]));
    const next = c.snapshot(6, owner, mint.toBytes(), 78n); c.add("B", 6, finalized("B", 6, [snapshotIx(payer, owner, token, BigInt(FEE))], frame(CENSUS, next)));
    await c.start().tick(); c.matches(); expect(c.store.censusLeaves).toHaveLength(13); expect(c.store.pendingSnapshot(`${owner.toBase58()}:${mint.toBase58()}`)).toMatchObject({ amount: "78", leafIndex: 12 });
  });
  it("replays the fees for native holdings, including a wallet that pays for its own snapshots", async () => {
    const c = chain(), start = 50_000_000, native = bs58.decode(NATIVE); let balance = start - 5000;
    for (let n = 0; n < 3; n++) { balance -= FEE; c.snapshot(5, payer, native, BigInt(balance)); if (n === 1) c.snapshot(5, owner, native, 1234n); if (n === 1) balance -= FEE; }
    const own = snapshotIx(payer, payer, payer, BigInt(FEE)), other = snapshotIx(payer, owner, owner, BigInt(FEE));
    c.add("A", 5, withBalances(finalized("A", 5, [own, own, other, own], cut(CENSUS)), { [payer.toBase58()]: start, [vault]: 7, [owner.toBase58()]: 1234 }, { [payer.toBase58()]: balance, [vault]: 7 + 4 * FEE, [owner.toBase58()]: 1234 }));
    await c.start().tick(); c.matches(); expect(c.store.censusLeaves).toHaveLength(4);
  });
  it.each(["no balances", "no token balance", "another owner", "uneven fees", "moved funds", "contradicted event"])("stops and names the transaction when its balances cannot settle the amount (%s)", async fault => {
    const c = chain(), snap = snapshotIx(payer, owner, token, BigInt(FEE)), first = c.snapshot(5, owner, mint.toBytes(), fault === "contradicted event" ? 78n : 77n); c.snapshot(5, owner, mint.toBytes(), 77n);
    const paid = 2 * FEE + (fault === "uneven fees" ? 1 : 0), tx = withBalances(finalized("A", 5, [snap, snap], [...frame(CENSUS, first), ...cut(CENSUS)]), { [payer.toBase58()]: 9_000_000 }, { [payer.toBase58()]: 9_000_000 - 5000 - paid - (fault === "moved funds" ? 1 : 0), [vault]: paid },
      fault === "no token balance" ? [] : [{ account: token, mint, owner: fault === "another owner" ? payer : owner, amount: "77" }]);
    if (fault === "no balances") delete tx.meta.preBalances; c.add("A", 5, tx);
    const poller = c.start(); await expect(poller.tick()).rejects.toThrow(/transaction A cannot be read: /); expect(c.store.censusLeaves).toEqual([]);
  });
  it("names rebuilt transactions when the finished trees do not match the chain", async () => {
    const c = chain(); c.snapshot(5, owner, mint.toBytes(), 76n);
    c.add("A", 5, withBalances(finalized("A", 5, [snapshotIx(payer, owner, token, BigInt(FEE))], cut(CENSUS)), { [payer.toBase58()]: 9_000_000 }, { [payer.toBase58()]: 9_000_000 - 5000 - FEE, [vault]: FEE }, [{ account: token, mint, owner, amount: "77" }]));
    const poller = c.start(); await expect(poller.tick()).rejects.toThrow(/do not match finalized scan anchor.*rebuilt from a cut log.*: A$/); expect(poller.status.lastError).toMatch(/: A$/); expect(poller.status.rootsUsable).toBe(false);
  });
});

describe("pocket transactions with a cut log", () => {
  it("records what their instructions show and marks what is unknown", async () => {
    const c = chain(), pocket = Keypair.generate().publicKey, other = Keypair.generate().publicKey, proof = { proofA: new Uint8Array(64), proofB: new Uint8Array(128), proofC: new Uint8Array(64), registryRoot: new Uint8Array(32) };
    const intent = { nonce: 1n, inMint: payer, inMax: 5n, outMint: other, outMin: 1n, deadlineSlot: 9n, policyHash: new Uint8Array(32) };
    c.accounts.set(pocket.toBase58(), { owner: POCKET, executable: false, lamports: 1, data: encodePocketAccount({ appId: randomBytes(32), home: payer, policy: conservativePolicy(), pending: { change: { home: payer }, executableAfterSlot: 777n } }) });
    c.add("A", 1, finalized("A", 1, [fillEndIx({ solver: payer, pocket, pocketOut: payer, intent }), proposeChangeIx({ payer, pocket, change: { home: payer }, proof })], [...cut(POCKET)]));
    c.add("B", 2, finalized("B", 2, [revokeSessionIx({ payer, pocket, auth: {} }), executeChangeIx(payer, other)], [...cut(POCKET)]));
    c.connection.getSignaturesForAddress.mockImplementation(async program => program.equals(POCKET) ? [{ signature: "B", slot: 2, err: null }, { signature: "A", slot: 1, err: null }] : [] as any);
    const poller = c.start(); await poller.tick(); expect(poller.status.lastError).toBeNull();
    expect(c.store.activityFor(pocket.toBase58()).map(({ kind, detail }) => ({ kind, detail })).reverse()).toEqual([
      { kind: "Filled", detail: { inMint: payer.toBase58(), inMax: "5", outMint: other.toBase58(), logTruncated: "true" } },
      { kind: "ChangeProposed", detail: { executableAfterSlot: "777" } }, { kind: "SessionRevoked", detail: {} } ]);
  });
});

describe("transactions no provider returns whole", () => {
  it("stops at one it cannot rebuild and continues with the operator's copy of its log", async () => {
    const c = chain(), a = c.register(2), unknown: TransactionInstruction = registerIx(payer, a.wallet, a.commitment); unknown.data = Buffer.from(eventDisc("not an instruction"));
    c.add("A", 2, finalized("A", 2, [unknown], cut(REGISTRY))); const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const poller = c.start(); await expect(poller.tick()).rejects.toThrow(/transaction A cannot be read: transaction calls an unknown/); await expect(poller.tick()).rejects.toThrow(/transaction A/);
    const signature = bs58.encode(randomBytes(64)), events = parseLogOverrides(JSON.stringify({ [signature]: frame(REGISTRY, a.line) })).get(signature)!;
    await c.start({ logOverrides: new Map([["A", events]]) }).tick(); c.matches(); expect(warn.mock.calls[0]![0]).toContain("transaction A");
  });
  it("names a transaction whose version the RPC client cannot parse, and hides any other provider error", async () => {
    const c = chain(), a = c.register(1); c.add("A", 1, finalized("A", 1, [a.instruction], frame(REGISTRY, a.line)));
    c.connection.getTransaction.mockRejectedValueOnce(Object.assign(new Error("rejected"), { code: -32015 })); const poller = c.start();
    await expect(poller.tick()).rejects.toThrow(/transaction A cannot be read: its version/);
    c.connection.getTransaction.mockRejectedValueOnce(new Error("SECRET endpoint")); await expect(poller.tick()).rejects.toThrow(); expect(poller.status.lastError).not.toContain("SECRET");
  });
});
