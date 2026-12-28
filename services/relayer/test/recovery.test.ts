import { expect, it, vi } from "vitest";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  type AccountInfo,
} from "@solana/web3.js";
import { conservativePolicy } from "@ghostlink/common";
import {
  POCKET,
  TOKEN,
  ataAddress,
  computeBudget,
  encodePocketAccount,
  pocketPda,
  sweepHomeIx,
} from "@ghostlink/service-kit";
import { prepareRecoverySweep, receiptPair } from "../src/recovery.js";

/** The policies below need price feeds to be able to trade. */
const FEEDS = [1, 2].map(b => ({ mint: new Uint8Array(32).fill(b), feedId: new Uint8Array(32).fill(b + 2), decimals: 6 }));

function world() {
  const payer = Keypair.generate(),
    home = Keypair.generate().publicKey,
    mint = Keypair.generate().publicKey,
    source = Keypair.generate().publicKey,
    id = new Uint8Array(32).fill(3),
    pocket = pocketPda(id);
  const data = encodePocketAccount({
    appId: id,
    home,
    policy: conservativePolicy({ oracleFeeds: FEEDS }),
    bump: 255,
  });
  const info = (data: Buffer, owner = TOKEN): AccountInfo<Buffer> => ({
    data,
    owner,
    executable: false,
    lamports: 2039280,
    rentEpoch: 0,
  });
  const token = (owner: PublicKey, m = mint) => {
    const d = Buffer.alloc(165);
    m.toBuffer().copy(d);
    owner.toBuffer().copy(d, 32);
    d.writeBigUInt64LE(123n, 64);
    d[108] = 1;
    return info(d);
  };
  const accounts = new Map<string, AccountInfo<Buffer>>([
    [pocket.toBase58(), info(data, POCKET)],
    [source.toBase58(), token(pocket)],
  ]);
  const rpc = {
    getSlot: vi.fn(async () => 100),
    getAccountInfoAndContext: vi.fn(async (address: PublicKey) => ({
      context: { slot: 101 },
      value: accounts.get(address.toBase58()) ?? null,
    })),
    getMultipleAccountsInfoAndContext: vi.fn(
      async (addresses: PublicKey[]) => ({
        context: { slot: 102 },
        value: addresses.map((a) => accounts.get(a.toBase58()) ?? null),
      }),
    ),
    getMinimumBalanceForRentExemption: vi.fn(async () => 2039280),
  };
  const prepare = (
    pairs: Parameters<typeof prepareRecoverySweep>[4],
    h = home,
  ) =>
    prepareRecoverySweep(
      rpc as unknown as Connection,
      payer.publicKey,
      pocket,
      h,
      pairs,
    );
  return { payer, home, mint, source, pocket, accounts, rpc, token, prepare };
}
it("passes a frozen source through without creating or paying for a destination", async () => {
  const w = world(),
    frozen = w.token(w.pocket),
    other = Keypair.generate().publicKey;
  frozen.data[108] = 2;
  w.accounts.set(w.source.toBase58(), frozen);
  w.accounts.set(other.toBase58(), w.token(w.pocket));
  w.accounts.set(ataAddress(w.home, w.mint).toBase58(), w.token(w.home));
  const plan = await w.prepare([{ source: w.source }, { source: other }]);
  expect(plan.instructions).toHaveLength(0);
  expect(plan.rent).toBe(0n);
  expect(plan.pairs[0]).toEqual({ source: w.source, destination: ataAddress(w.home, w.mint), mint: w.mint, skipped: "frozen" });
  expect(plan.pairs[1]!.skipped).toBeUndefined();
  // The receipt names no destination for it: nothing was sent there.
  expect(receiptPair(plan.pairs[0]!)).toEqual({ source: w.source.toBase58(), mint: w.mint.toBase58(), skipped: "frozen" });
  // A missing destination for a frozen source is neither created nor charged.
  w.accounts.delete(ataAddress(w.home, w.mint).toBase58());
  const alone = await w.prepare([{ source: w.source }]);
  expect([alone.instructions.length, alone.rent, alone.pairs[0]!.skipped]).toEqual([0, 0n, "frozen"]);
  expect(w.rpc.getMinimumBalanceForRentExemption).not.toHaveBeenCalled();
  // A frozen destination is still never used for a transfer.
  const frozenHome = w.token(w.home);
  frozenHome.data[108] = 2;
  w.accounts.set(w.source.toBase58(), w.token(w.pocket));
  w.accounts.set(ataAddress(w.home, w.mint).toBase58(), frozenHome);
  const avoided = await w.prepare([{ source: w.source }]);
  expect(avoided.pairs[0]!.destination!.equals(ataAddress(w.home, w.mint))).toBe(false);
});
it("never pays for a home account that would only receive an empty source", async () => {
  const w = world(),
    empty = (mint = w.mint) => {
      const info = w.token(w.pocket, mint);
      info.data.writeBigUInt64LE(0n, 64);
      return info;
    },
    leftOut = async (pairs: Parameters<typeof w.prepare>[0]) => {
      const plan = await w.prepare(pairs), pair = plan.pairs.find((p) => p.source.equals(w.source))!;
      expect(pair).toEqual({ source: w.source, mint: w.mint, skipped: "empty" });
      return [plan.instructions.length, plan.rent];
    },
    other = Keypair.generate().publicKey,
    home = ataAddress(w.home, w.mint);
  w.accounts.set(w.source.toBase58(), empty());
  expect(await leftOut([{ source: w.source }])).toEqual([0, 0n]); // The home account is missing.
  expect(await leftOut([{ source: w.source, destination: home }])).toEqual([0, 0n]);
  const delegated = w.token(w.home);
  delegated.data.writeUInt32LE(1, 72);
  w.accounts.set(home.toBase58(), delegated);
  expect(await leftOut([{ source: w.source }])).toEqual([0, 0n]); // It would need a fresh auxiliary account.
  expect(w.rpc.getMinimumBalanceForRentExemption).not.toHaveBeenCalled();
  w.accounts.set(other.toBase58(), w.token(w.pocket, Keypair.generate().publicKey));
  expect(await leftOut([{ source: other }, { source: w.source }])).toEqual([1, 2039280n]); // The other mint's account, and nothing for this one.
  // Beside a source that holds value it shares that account, in either order, for one account's rent.
  w.accounts.set(other.toBase58(), w.token(w.pocket));
  for (const existing of [undefined, delegated]) {
    if (existing) w.accounts.set(home.toBase58(), existing); else w.accounts.delete(home.toBase58());
    for (const pairs of [[{ source: w.source }, { source: other }], [{ source: other }, { source: w.source }]]) {
      const plan = await w.prepare(pairs);
      expect(plan.rent).toBe(2039280n);
      expect(plan.pairs.map((p) => p.source)).toEqual(pairs.map((p) => p.source));
      expect(plan.pairs[0]!.destination!.equals(plan.pairs[1]!.destination!)).toBe(true);
    }
  }
  // With a clean home account the sweep closes the empty source at no cost, and its rent goes home.
  w.accounts.set(home.toBase58(), w.token(w.home));
  const plan = await w.prepare([{ source: w.source }]);
  expect([plan.instructions.length, plan.rent, plan.pairs.length]).toEqual([0, 0n, 1]);
});
it("asks only for the bytes it needs and does not use larger accounts", async () => {
  const w = world(),
    read = vi.fn((address: PublicKey, config?: { dataSlice?: { offset: number; length: number } }) => {
      const info = w.accounts.get(address.toBase58());
      return info ? { ...info, data: info.data.subarray(config!.dataSlice!.offset, config!.dataSlice!.offset + config!.dataSlice!.length) } : null;
    }),
    huge = (info: AccountInfo<Buffer>) => ({ ...info, data: Buffer.concat([info.data, Buffer.alloc(5_000_000)]) }),
    home = ataAddress(w.home, w.mint);
  w.rpc.getAccountInfoAndContext.mockImplementation(async (address, ...config: unknown[]) => ({ context: { slot: 101 }, value: read(address, config[0] as never) }));
  w.rpc.getMultipleAccountsInfoAndContext.mockImplementation(async (addresses, ...config: unknown[]) => ({ context: { slot: 102 }, value: addresses.map((a) => read(a, config[0] as never)) }));
  w.accounts.set(home.toBase58(), w.token(w.home));
  expect((await w.prepare([{ source: w.source }])).pairs).toHaveLength(1);
  w.accounts.set(home.toBase58(), huge(w.token(w.home)));
  expect((await w.prepare([{ source: w.source }])).pairs[0]!.destination!.equals(home)).toBe(false);
  w.accounts.set(w.source.toBase58(), huge(w.token(w.pocket)));
  expect((await w.prepare([{ source: w.source }])).pairs).toEqual([{ source: w.source, skipped: "not_pocket_account" }]);
  w.accounts.set(w.pocket.toBase58(), huge(w.accounts.get(w.pocket.toBase58())!));
  await expect(w.prepare([{ source: w.source }])).rejects.toThrow();
  for (const [, config] of read.mock.calls) expect(config!.dataSlice!.length).toBeLessThan(4000);
});
it("reuses a clean home account, creates a missing ATA once and does not substitute an explicit destination", async () => {
  const w = world(),
    destination = ataAddress(w.home, w.mint),
    other = Keypair.generate().publicKey;
  w.accounts.set(other.toBase58(), w.token(w.pocket));
  let plan = await w.prepare([
    { source: w.source },
    { source: other, mint: w.mint },
  ]);
  expect(plan.rent).toBe(2039280n);
  expect(plan.instructions).toHaveLength(1);
  expect(plan.signers).toHaveLength(0);
  expect(plan.pairs.every((p) => p.destination!.equals(destination))).toBe(true);
  w.accounts.set(destination.toBase58(), w.token(w.home));
  plan = await w.prepare([{ source: w.source, destination }]);
  expect(plan.instructions).toHaveLength(0);
  expect(plan.rent).toBe(0n);
  w.accounts.set(destination.toBase58(), w.token(w.pocket));
  await expect(w.prepare([{ source: w.source, destination }])).rejects.toThrow(
    /omit destination/,
  );
});
it("atomically initializes two fresh exclusively home-owned destinations within the transaction limit", async () => {
  const w = world(),
    secondMint = Keypair.generate().publicKey,
    secondSource = Keypair.generate().publicKey;
  w.accounts.set(secondSource.toBase58(), w.token(w.pocket, secondMint));
  w.accounts.set(ataAddress(w.home, w.mint).toBase58(), w.token(w.pocket));
  const delegated = w.token(w.home, secondMint);
  delegated.data.writeUInt32LE(1, 72);
  Keypair.generate().publicKey.toBuffer().copy(delegated.data, 76);
  delegated.data.writeBigUInt64LE(999n, 121);
  w.accounts.set(ataAddress(w.home, secondMint).toBase58(), delegated);
  const plan = await w.prepare([
    { source: w.source, mint: w.mint },
    { source: secondSource, mint: secondMint },
  ]);
  expect(plan.rent).toBe(4078560n);
  expect(plan.signers).toHaveLength(2);
  expect(plan.instructions).toHaveLength(4);
  for (const ix of [plan.instructions[1]!, plan.instructions[3]!]) {
    expect(ix.programId.equals(TOKEN)).toBe(true);
    expect(ix.data[0]).toBe(18);
    expect(ix.data.subarray(1).equals(w.home.toBuffer())).toBe(true);
  }
  const tx = new Transaction().add(
    computeBudget(400000),
    ...plan.instructions,
    sweepHomeIx({
      payer: w.payer.publicKey,
      pocket: w.pocket,
      home: w.home,
      auth: {
        proofA: new Uint8Array(64),
        proofB: new Uint8Array(128),
        proofC: new Uint8Array(64),
        registryRoot: new Uint8Array(32),
        validUntil: 1_800_001_800n,
      },
      tokenPairs: plan.pairs.flatMap((p) => (p.destination ? [p] : [])),
    }),
  );
  tx.feePayer = w.payer.publicKey;
  tx.recentBlockhash = SystemProgram.programId.toBase58();
  tx.sign(w.payer, ...plan.signers);
  expect(tx.serialize().length).toBeLessThanOrEqual(1232);
  expect(tx.verifySignatures()).toBe(true);
});
it("marks a source that is gone, replaced or of another mint, sweeps the rest and pays nothing for it", async () => {
  const w = world(),
    fresh = () => Keypair.generate().publicKey,
    [closed, drained, foreign, token22, uninitialized, wrongMint, good] = Array.from({ length: 7 }, fresh) as [PublicKey, PublicKey, PublicKey, PublicKey, PublicKey, PublicKey, PublicKey],
    otherMint = fresh(), named = fresh();
  // An address someone sent SOL to after the token account was closed has nothing of the pocket's either.
  w.accounts.set(drained.toBase58(), { ...w.token(w.pocket), owner: SystemProgram.programId, data: Buffer.alloc(0) });
  w.accounts.set(foreign.toBase58(), w.token(w.home));
  w.accounts.set(token22.toBase58(), { ...w.token(w.pocket), owner: new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb") });
  const raw = w.token(w.pocket);
  raw.data[108] = 0;
  w.accounts.set(uninitialized.toBase58(), raw);
  w.accounts.set(wrongMint.toBase58(), w.token(w.pocket, otherMint));
  w.accounts.set(good.toBase58(), w.token(w.pocket));
  const plan = await w.prepare([
    { source: closed },
    { source: drained, mint: named, destination: fresh() }, // Never read, so it cannot refuse the request.
    { source: foreign },
    { source: token22 },
    { source: good },
    { source: uninitialized },
    { source: wrongMint, mint: w.mint },
  ]);
  expect(plan.pairs).toEqual([
    { source: closed, skipped: "closed" },
    { source: drained, mint: named, skipped: "closed" },
    { source: foreign, skipped: "not_pocket_account" },
    { source: token22, skipped: "not_pocket_account" },
    { source: good, mint: w.mint, destination: ataAddress(w.home, w.mint) },
    { source: uninitialized, skipped: "not_pocket_account" },
    { source: wrongMint, mint: w.mint, skipped: "other_mint" },
  ]);
  expect(plan.instructions).toHaveLength(1);
  expect(plan.rent).toBe(2039280n);
  expect(plan.ends).toEqual([0, 0, 0, 0, 1, 1, 1]);
  const destinationsRead = w.rpc.getMultipleAccountsInfoAndContext.mock.calls.at(-1)![0];
  expect(destinationsRead.map(String)).toEqual([ataAddress(w.home, w.mint).toBase58()]);
  // Nothing left to move: the pocket's SOL still goes home, and nothing is created.
  w.rpc.getMultipleAccountsInfoAndContext.mockClear();
  w.rpc.getMinimumBalanceForRentExemption.mockClear();
  const none = await w.prepare([{ source: closed }, { source: foreign }]);
  expect([none.instructions, none.rent]).toEqual([[], 0n]);
  expect(w.rpc.getMultipleAccountsInfoAndContext).toHaveBeenCalledOnce();
  expect(w.rpc.getMinimumBalanceForRentExemption).not.toHaveBeenCalled();
});
it("refuses wrong home, duplicate accounts and stale RPC before paying for recovery", async () => {
  const w = world();
  await expect(
    w.prepare([{ source: w.source }], Keypair.generate().publicKey),
  ).rejects.toThrow(/home mismatch/);
  await expect(
    w.prepare([{ source: w.source }, { source: w.source }]),
  ).rejects.toThrow(/sources/);
  w.rpc.getMultipleAccountsInfoAndContext.mockResolvedValueOnce({
    context: { slot: 99 },
    value: [w.token(w.pocket)],
  });
  await expect(w.prepare([{ source: w.source }])).rejects.toThrow(/stale/);
  expect(w.rpc.getMinimumBalanceForRentExemption).not.toHaveBeenCalled();
});
it("uses one auxiliary account per mint and avoids frozen or foreign-close destinations", async () => {
  for (const kind of ["frozen", "close", "invalid"]) {
    const w = world(),
      other = Keypair.generate().publicKey,
      canonical = ataAddress(w.home, w.mint),
      bad = w.token(w.home);
    if (kind === "frozen") bad.data[108] = 2;
    if (kind === "close") {
      bad.data.writeUInt32LE(1, 129);
      Keypair.generate().publicKey.toBuffer().copy(bad.data, 133);
    }
    if (kind === "invalid") bad.owner = SystemProgram.programId;
    w.accounts.set(canonical.toBase58(), bad);
    w.accounts.set(other.toBase58(), w.token(w.pocket));
    const plan = await w.prepare([{ source: w.source }, { source: other }]);
    expect(plan.signers).toHaveLength(1);
    expect(plan.rent).toBe(2039280n);
    expect(plan.pairs[0]!.destination!.equals(canonical)).toBe(false);
    expect(plan.pairs[0]!.destination!.equals(plan.pairs[1]!.destination!)).toBe(
      true,
    );
  }
});
