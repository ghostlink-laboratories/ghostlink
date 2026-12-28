/** The solver must never deliver more than the input is worth. */
import { describe, expect, it } from "vitest";
import { PublicKey, type Connection } from "@solana/web3.js";
import { PYTH_RECEIVER_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID, pythPushFeedAddress } from "@ghostlink/common";
import { MAX_PRICE_AGE_SECONDS, PriceReader, StalePriceError, checkEconomics, parsePriceUpdate, usdE6 } from "../src/economics.js";

// USDC at $1.00 and SOL at $156.25, both exponent -8 (the fixture feeds).
const usdc = { price: 100_000_000n, exponent: -8, decimals: 6 };
const sol = { price: 15_625_000_000n, exponent: -8, decimals: 9 };

describe("economics", () => {
  it("values amounts exactly like the pocket's usd_e6", () => {
    expect(usdE6(25_000_000n, usdc)).toBe(25_000_000n);
    expect(usdE6(160_000_000n, sol)).toBe(25_000_000n);
  });

  it("accepts a fair fill and refuses an overpaying one", () => {
    expect(checkEconomics({ inMax: 25_000_000n, outMin: 160_000_000n }, { in: usdc, out: sol }, 100).ok).toBe(true);
    // 1% spread allows up to 161.6M lamports for $25.
    expect(checkEconomics({ inMax: 25_000_000n, outMin: 161_600_000n }, { in: usdc, out: sol }, 100).ok).toBe(true);
    const greedy = checkEconomics({ inMax: 25_000_000n, outMin: 161_700_000n }, { in: usdc, out: sol }, 100);
    expect(greedy.ok).toBe(false);
    expect(greedy.reason).toContain("more than the input is worth");
  });

  it("keeps the margin the operator asks for, to the unit", () => {
    const quote = (outMin: bigint, margin?: number, spread = 0) => checkEconomics({ inMax: 25_000_000n, outMin }, { in: usdc, out: sol }, spread, false, margin);
    expect(quote(160_000_000n).ok).toBe(true);
    // 0.5% of $25 leaves up to 159.2M lamports.
    expect(quote(159_200_000n, 50)).toMatchObject({ ok: true }); expect(quote(159_200_001n, 50)).toMatchObject({ ok: false, reason: "intent leaves the solver less than its margin of 50 bps" });
    expect(quote(160_000_001n, 50).reason).toBe("intent asks for more than the input is worth");
    expect(quote(1n, 10_000).ok).toBe(false);
    for (const bad of [-1, 0.5, 10_001, NaN]) expect(() => quote(1n, bad)).toThrow(/minimum margin/);
    // Without two prices there is nothing to take a margin of.
    expect(checkEconomics({ inMax: 100n, outMin: 1n }, { out: usdc }, 0, true, 50).ok).toBe(true);
  });

  it("refuses the inventory-drain shape: spend nothing, receive the solver's balance", () => {
    const drain = checkEconomics({ inMax: 0n, outMin: 1_000_000_000_000n }, { in: usdc, out: sol }, 100);
    expect(drain.ok).toBe(false);
    expect(drain.reason).toContain("spends nothing");
  });

  it("does not round a sub-micro-dollar overpayment into a free fill", () => {
    const tiny = { price: 1n, exponent: -8, decimals: 9 };
    expect(checkEconomics({ inMax: 1n, outMin: 1000n }, { in: tiny, out: tiny }, 100).ok).toBe(false);
    expect(checkEconomics({ inMax: 1000n, outMin: 1010n }, { in: tiny, out: tiny }, 100).ok).toBe(true);
    expect(() => usdE6(1n, { ...tiny, exponent: 2_147_483_647 })).toThrow(/arithmetic/);
  });

  it("refuses unpriced output mints unless the deployment opts in", () => {
    const nft = { inMax: 10_000_000n, outMin: 1n };
    expect(checkEconomics(nft, { in: usdc }, 100).ok).toBe(false);
    expect(checkEconomics(nft, { in: usdc }, 100, true).ok).toBe(true);
  });

  it("never treats unpriced exit cost basis as market value or allows two unpriced legs", () => {
    const exit = { inMax: 100n, outMin: 1n };
    expect(checkEconomics(exit, { out: usdc }, 100).ok).toBe(false);
    expect(checkEconomics(exit, { out: usdc }, 100, true)).toEqual({ ok: true, outUsdE6: 1n });
    expect(checkEconomics(exit, {}, 100, true).ok).toBe(false);
    expect(checkEconomics({ ...exit, outMin: 0n }, { out: usdc }, 100, true).ok).toBe(false);
  });

  it("parses a PriceUpdateV2 account and rejects partial verification or a wide confidence interval", () => {
    const build = (level: number, conf = 156_250_000n) => {
      const data = Buffer.alloc(134);
      Buffer.from([34, 241, 35, 99, 157, 126, 244, 205]).copy(data, 0);
      data[40] = level;
      data.fill(7, 41, 73); // feed id
      data.writeBigInt64LE(15_625_000_000n, 73);
      data.writeBigUInt64LE(conf, 81);
      data.writeInt32LE(-8, 89);
      data.writeBigInt64LE(1_800_000_000n, 93);
      data.writeBigUInt64LE(123_456n, 125); // posted slot
      return new Uint8Array(data);
    };
    expect(parsePriceUpdate(build(1))).toEqual({ feedId: new Uint8Array(32).fill(7), price: 15_625_000_000n,
      conf: 156_250_000n, exponent: -8, publishTime: 1_800_000_000n, postedSlot: 123_456n });
    expect(() => parsePriceUpdate(build(0))).toThrow(/fully verified/);
    // 1% of the price is the widest interval the pocket accepts.
    expect(() => parsePriceUpdate(build(1, 156_250_001n))).toThrow(/confidence/);
  });

  const NOW = 1_800_000_000n, SLOT = 5_000n;
  /** One priced mint, its push-feed account and an unrelated copy of the same bytes. */
  function feed(publishTime = NOW, postedSlot = SLOT) {
    const feedId = new Uint8Array(32).fill(7), canonical = new PublicKey(pythPushFeedAddress(feedId).address);
    const data = Buffer.alloc(134);
    Buffer.from([34, 241, 35, 99, 157, 126, 244, 205]).copy(data, 0);
    data[40] = 1;
    Buffer.from(feedId).copy(data, 41);
    data.writeBigInt64LE(15_625_000_000n, 73);
    data.writeInt32LE(-8, 89);
    data.writeBigInt64LE(publishTime, 93);
    data.writeBigUInt64LE(postedSlot, 125);
    const mint = PublicKey.unique(), mintData = Buffer.alloc(82);
    mintData[44] = 9; mintData[45] = 1;
    const receiver = new PublicKey(PYTH_RECEIVER_PROGRAM_ID), elsewhere = PublicKey.unique();
    const accounts = new Map<string, { owner: PublicKey; data: Buffer }>([
      [mint.toBase58(), { owner: new PublicKey(SPL_TOKEN_PROGRAM_ID), data: mintData }],
      [canonical.toBase58(), { owner: receiver, data }], [elsewhere.toBase58(), { owner: receiver, data }],
    ]);
    const connection = {
      getAccountInfo: async (key: PublicKey) => accounts.get(key.toBase58()) ?? null,
      getAccountInfoAndContext: async (key: PublicKey) => ({ context: { slot: Number(SLOT) }, value: accounts.get(key.toBase58()) ?? null }),
    } as unknown as Connection;
    const read = async (account = canonical, maxAgeSeconds?: number, policyMaxAgeSecs = 300) =>
      new PriceReader(connection, { [mint.toBase58()]: account.toBase58() }, { maxAgeSeconds, now: () => Number(NOW) * 1000 + 999 }).priceFor(mint, policyMaxAgeSecs);
    return { elsewhere, read };
  }

  it("reads prices only from the sponsored push-feed account of their feed", async () => {
    const { elsewhere, read } = feed();
    await expect(read()).resolves.toEqual({ price: 15_625_000_000n, exponent: -8, decimals: 9 });
    await expect(read(elsewhere)).rejects.toThrow(/sponsored push-feed/);
  });

  it("refuses a price published or posted longer ago than the maximum age", async () => {
    expect(MAX_PRICE_AGE_SECONDS).toBe(90);
    await expect(feed(NOW - 90n).read()).resolves.toMatchObject({ decimals: 9 });
    await expect(feed(NOW - 91n).read()).rejects.toThrow(StalePriceError);
    await expect(feed(0n).read()).rejects.toThrow(StalePriceError);
    // Solana's own clock is the backstop for a publisher whose timestamps run ahead.
    await expect(feed(NOW, SLOT - 900n).read()).resolves.toMatchObject({ decimals: 9 });
    await expect(feed(NOW + 86_400n, SLOT - 901n).read()).rejects.toThrow(StalePriceError);
    // The program accepts a time or slot ahead of its clock, so the solver does too.
    await expect(feed(NOW + 86_400n, 0xffff_ffff_ffff_ffffn).read()).resolves.toMatchObject({ decimals: 9 });
    await expect(feed(NOW - 30n).read(undefined, 30)).resolves.toMatchObject({ decimals: 9 });
    await expect(feed(NOW - 31n).read(undefined, 30)).rejects.toThrow(StalePriceError);
    await expect(feed(NOW, SLOT - 301n).read(undefined, 30)).rejects.toThrow(StalePriceError);
    for (const age of [0, -1, 1.5, NaN]) await expect(feed().read(undefined, age)).rejects.toThrow(/age/);
  });

  it("follows the pocket policy's price age when that is the stricter limit, and its own otherwise", async () => {
    // Policy 45 s, solver 90 s: the program would refuse the fill, so the quote is refused first.
    await expect(feed(NOW - 45n).read(undefined, 90, 45)).resolves.toMatchObject({ decimals: 9 });
    await expect(feed(NOW - 46n).read(undefined, 90, 45)).rejects.toThrow(StalePriceError);
    await expect(feed(NOW, SLOT - 451n).read(undefined, 90, 45)).rejects.toThrow(StalePriceError);
    // Policy 300 s, solver 90 s: the program would accept the price, the solver's inventory does not.
    await expect(feed(NOW - 90n).read(undefined, 90, 300)).resolves.toMatchObject({ decimals: 9 });
    await expect(feed(NOW - 91n).read(undefined, 90, 300)).rejects.toThrow(StalePriceError);
    for (const age of [0, NaN]) await expect(feed().read(undefined, 90, age)).rejects.toThrow(/policy's maximum price age/);
  });
});
