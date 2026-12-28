import { describe, expect, it } from "vitest";
import { assertPolicyCanTrade, conservativePolicy, policyCanTrade, policyHash, type Policy } from "../src/index.js";

const mint = (n: number) => new Uint8Array(32).fill(n);
const feed = (n: number) => ({ mint: mint(n), feedId: mint(n + 100), decimals: 6 });
const speculative = { dailyBuyCapUsdE6: 10_000_000n, maxCostExposureUsdE6: 10_000_000n, maxPositions: 2, baseMints: [mint(1)] };

describe("conservativePolicy", () => {
  it("needs a price for both sides of at least one trade", () => {
    const refused = (options: unknown, message: RegExp) =>
      expect(() => conservativePolicy(options as never)).toThrow(message);
    refused(undefined, /needs \{ oracleFeeds/);
    refused({}, /needs \{ oracleFeeds/);
    refused({ oracleFeeds: [] }, /could never trade: oracleFeeds prices no mint/);
    refused({ oracleFeeds: [feed(1)] }, /could never trade: oracleFeeds prices only one mint/);
    // The same mint twice is still one priced mint.
    refused({ oracleFeeds: [feed(1), feed(1)] }, /only one mint/);
    refused({ oracleFeeds: [feed(1), feed(2)], allowedOutMints: [mint(9)] }, /names no mint with an oracle feed/);
    refused({ oracleFeeds: [feed(1), feed(2)], dailyCapUsdE6: 0n }, /dailyCapUsdE6 is zero/);
  });

  it("keeps the low defaults and applies only the limits you name", () => {
    const policy = conservativePolicy({ oracleFeeds: [feed(1), feed(2)], dailyCapUsdE6: 50_000_000n, maxSlippageBps: undefined });
    expect(policy).toMatchObject({ dailyCapUsdE6: 50_000_000n, maxSlippageBps: 100, bigActionThresholdUsdE6: 50_000_000n,
      noOracleCapUsdE6: 20_000_000n, sessionMaxSlots: 216_000n, maxPriceAgeSecs: 90, allowedOutMints: [] });
    expect(conservativePolicy({ oracleFeeds: [feed(1), feed(2)], maxPriceAgeSecs: 30 }).maxPriceAgeSecs).toBe(30);
    expect(policy.oracleFeeds).toHaveLength(2);
    expect(policyHash(policy)).toHaveLength(32);
  });
});

describe("policyCanTrade", () => {
  const base = (): Policy => ({ ...conservativePolicy({ oracleFeeds: [feed(1), feed(2)] }) });
  it("follows the pocket program's trade modes", () => {
    expect(policyCanTrade(base())).toBe(true);
    // One priced base is enough once speculative limits allow buys without a price.
    expect(policyCanTrade({ ...base(), oracleFeeds: [feed(1)], speculative })).toBe(true);
    expect(policyCanTrade({ ...base(), oracleFeeds: [feed(1)] })).toBe(false);
    expect(policyCanTrade({ ...base(), oracleFeeds: [], speculative })).toBe(false);
    expect(policyCanTrade({ ...base(), oracleFeeds: [feed(1)], speculative, noOracleCapUsdE6: 0n })).toBe(false);
    // The allow-list must leave something to buy for the kind of trade the feeds permit.
    expect(policyCanTrade({ ...base(), oracleFeeds: [feed(1)], speculative, allowedOutMints: [mint(1)] })).toBe(false);
    expect(policyCanTrade({ ...base(), oracleFeeds: [feed(1)], speculative, allowedOutMints: [mint(1), mint(7)] })).toBe(true);
    expect(() => assertPolicyCanTrade({ ...base(), oracleFeeds: [] })).toThrow(/add \{ mint, feedId, decimals \}/);
  });
});
