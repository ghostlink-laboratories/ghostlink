/** Transactions whose log is cut short, or that only name a program, must not stop indexing or change a tree. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import bs58 from "bs58";
import { Keypair, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { conservativePolicy } from "@ghostlink/common";
import {
  CENSUS, POCKET, REGISTRY, bindingPda, censusFeeVaultPda, encodePocketAccount, eventDisc, executeChangeIx, fillEndIx, parseLogOverrides, proposeChangeIx, registerIx, revokeSessionIx, snapshotIx, sweepHomeIx,
} from "@ghostlink/service-kit";
import { chain } from "./chain-fixture.js";
import { finalized, frame, naming, payer, programData, withBalances } from "./transaction-fixture.js";

/** The policies below need price feeds to be able to trade. */
const FEEDS = [1, 2].map(b => ({ mint: new Uint8Array(32).fill(b), feedId: new Uint8Array(32).fill(b + 2), decimals: 6 }));

afterEach(() => { vi.restoreAllMocks(); });
const vault = censusFeeVaultPda().toBase58(), NATIVE = "So11111111111111111111111111111111111111112", FEE = 100_000;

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

const pocket = Keypair.generate().publicKey, other = Keypair.generate().publicKey;
const proof = { proofA: new Uint8Array(64), proofB: new Uint8Array(128), proofC: new Uint8Array(64), registryRoot: new Uint8Array(32), validUntil: 1_800_001_800n };
type Change = { id: bigint; change: { home: PublicKey }; executableAt: bigint; proposedSlot: bigint };
const pocketHolding = (pending: Change | undefined) => ({ owner: POCKET, executable: false, lamports: 1, data: encodePocketAccount({ appId: randomBytes(32), home: payer, policy: conservativePolicy({ oracleFeeds: FEEDS }), pending }) });
/** Everything one pocket transaction made the indexer store, after its session was opened. */
async function indexed(c: ReturnType<typeof chain>, slot: number, tx: any, options = {}) {
  c.store.apply({ kind: "SessionOpened", pocket: pocket.toBase58(), appId: randomBytes(32), created: true, sessionExpirySlot: 900n });
  c.add("A", slot, tx); c.connection.getSignaturesForAddress.mockImplementation(async program => program.equals(POCKET) ? [{ signature: "A", slot, err: null }] : [] as any);
  const poller = c.start(options); await poller.tick(); expect(poller.status.lastError).toBeNull();
  return { entry: c.store.pockets.get(pocket.toBase58())!, activity: c.store.activityFor(pocket.toBase58()).slice(0, -1).reverse().map(({ kind, detail }) => ({ kind, detail })) };
}

describe("a proposal", () => {
  const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; }, waits = { executableAt: 1_800_086_400n, proposedSlot: 40n };
  const propose = proposeChangeIx({ payer, pocket, change: { home: other }, proof });
  const logged = frame(POCKET, programData("ChangeProposed", pocket.toBytes(), u64(7n), u64(waits.executableAt)));
  const complete = { changeId: "7", executableAt: "1800086400", proposedSlot: "40" };
  it("is stored with its id and both waits", async () => {
    const c = chain(), { entry, activity } = await indexed(c, 40, finalized("A", 40, [propose], logged));
    expect(entry.pendingChange).toEqual(complete); expect(activity).toEqual([{ kind: "ChangeProposed", detail: complete }]); expect(c.connection.getAccountInfoAndContext).not.toHaveBeenCalled();
    c.store.apply({ kind: "ChangeCanceled", pocket: pocket.toBase58() }); expect(c.store.pockets.get(pocket.toBase58())!.pendingChange).toBeUndefined();
  });
  it("takes its slot from the transaction when an operator supplied its log", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {}); const signature = bs58.encode(randomBytes(64)), events = parseLogOverrides(JSON.stringify({ [signature]: logged })).get(signature)!;
    expect((await indexed(chain(), 40, null, { logOverrides: new Map([["A", events]]) })).entry.pendingChange).toEqual(complete);
  });
  it("gets both from the pocket when its log was cut and the pocket still holds it", async () => {
    const c = chain(); c.accounts.set(pocket.toBase58(), pocketHolding({ id: 7n, change: { home: other }, ...waits }));
    const { entry, activity } = await indexed(c, 40, finalized("A", 40, [propose], cut(POCKET))); expect(entry.pendingChange).toEqual(complete); expect(activity).toEqual([{ kind: "ChangeProposed", detail: complete }]);
  });
  it.each(["the same change, proposed again later", "another change", "nothing"])("never takes them from a pocket that by now holds %s", async held => {
    const c = chain(), later = { id: 8n, change: { home: held === "another change" ? payer : other }, executableAt: 1_800_099_999n, proposedSlot: 99n };
    c.accounts.set(pocket.toBase58(), pocketHolding(held === "nothing" ? undefined : later)); const { entry, activity } = await indexed(c, 40, finalized("A", 40, [propose], cut(POCKET)));
    expect(entry.pendingChange).toEqual({ proposedSlot: "40" }); expect(activity).toEqual([{ kind: "ChangeProposed", detail: { proposedSlot: "40", logTruncated: "true" } }]);
  });
});

describe("a sweep", () => {
  const [frozen, empty, foreign, moved] = Array.from({ length: 4 }, () => Keypair.generate().publicKey) as [PublicKey, PublicKey, PublicKey, PublicKey], mint = Keypair.generate().publicKey, home = payer.toBase58();
  const swept = (auth: Parameters<typeof sweepHomeIx>[0]["auth"], logs: string[]) => withBalances(finalized("A", 5, [sweepHomeIx({ payer, pocket, home: payer, auth,
    tokenPairs: [frozen, empty, foreign, moved].map(source => ({ source, destination: other })) })], logs), {}, {}, [{ account: frozen, mint, owner: pocket, amount: "77" }, { account: empty, mint, owner: pocket, amount: "0" },
    { account: foreign, mint, owner: payer, amount: "5" }, { account: other, mint, owner: payer, amount: "9" }]);
  const logged = frame(POCKET, programData("SweptHome", pocket.toBytes(), payer.toBytes()));
  it("names the accounts that still hold the pocket's tokens after it", async () => {
    const { entry, activity } = await indexed(chain(), 5, swept(proof, logged)); expect(entry.sweptHomeTo).toBe(home);
    expect(activity).toEqual([{ kind: "SweptHome", detail: { home, notSwept: frozen.toBase58() } }]);
  });
  it("says nothing about skipped accounts when the provider left the balances out", async () => {
    const tx = swept(proof, logged); delete tx.meta.postTokenBalances; expect((await indexed(chain(), 5, tx)).activity).toEqual([{ kind: "SweptHome", detail: { home } }]);
  });
  it("is marked when a cut log may have held positions that an owner's sweep wrote off", async () => {
    expect((await indexed(chain(), 5, swept(proof, cut(POCKET)))).activity).toEqual([{ kind: "SweptHome", detail: { home, notSwept: frozen.toBase58(), logTruncated: "true" } }]);
    expect((await indexed(chain(), 5, swept({}, cut(POCKET)))).activity).toEqual([{ kind: "SweptHome", detail: { home, notSwept: frozen.toBase58() } }]); // A session's sweep never writes one off.
  });
});

describe("pocket transactions with a cut log", () => {
  it("records what their instructions show and marks what is unknown", async () => {
    const c = chain();
    const intent = { nonce: 1n, inMint: payer, inMax: 5n, outMint: other, outMin: 1n, deadlineSlot: 9n, policyHash: new Uint8Array(32) };
    c.accounts.set(pocket.toBase58(), pocketHolding({ id: 3n, change: { home: payer }, executableAt: 777n, proposedSlot: 1n }));
    c.add("A", 1, finalized("A", 1, [fillEndIx({ solver: payer, pocket, pocketOut: payer, intent }), proposeChangeIx({ payer, pocket, change: { home: payer }, proof })], [...cut(POCKET)]));
    c.add("B", 2, finalized("B", 2, [revokeSessionIx({ payer, pocket, auth: {} }), executeChangeIx(payer, other)], [...cut(POCKET)]));
    c.connection.getSignaturesForAddress.mockImplementation(async program => program.equals(POCKET) ? [{ signature: "B", slot: 2, err: null }, { signature: "A", slot: 1, err: null }] : [] as any);
    const poller = c.start(); await poller.tick(); expect(poller.status.lastError).toBeNull();
    expect(c.store.activityFor(pocket.toBase58()).map(({ kind, detail }) => ({ kind, detail })).reverse()).toEqual([
      { kind: "Filled", detail: { inMint: payer.toBase58(), inMax: "5", outMint: other.toBase58(), logTruncated: "true" } },
      { kind: "ChangeProposed", detail: { changeId: "3", executableAt: "777", proposedSlot: "1" } }, { kind: "SessionRevoked", detail: {} } ]);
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
