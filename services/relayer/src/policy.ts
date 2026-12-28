/** PolicyDto (JSON wire shape) -> the byte-level policy the kit encodes. */
import { hexToBytes, type Policy, type PolicyDto } from "@ghostlink/common";
import { badRequest, BorshWriter, decodeBase58, writePolicy } from "@ghostlink/service-kit";

export function policyFromDtoBytes(d: PolicyDto): Policy {
  try {
    if (!d || !Array.isArray(d.allowedOutMints) || d.allowedOutMints.length > 8 ||
      !Array.isArray(d.oracleFeeds) || d.oracleFeeds.length > 8 ||
      (d.speculative && (!Array.isArray(d.speculative.baseMints) || d.speculative.baseMints.length > 4)) ||
      !Number.isInteger(d.maxSlippageBps) || d.maxSlippageBps < 0 || d.maxSlippageBps > 10_000) {
      throw new Error("invalid policy limits");
    }
    for (const value of [d.dailyCapUsdE6, d.bigActionThresholdUsdE6, d.noOracleCapUsdE6, d.sessionMaxSlots,
      ...(d.speculative ? [d.speculative.dailyBuyCapUsdE6, d.speculative.maxCostExposureUsdE6] : [])]) {
      if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value)) throw new Error("invalid policy amount");
    }
    const policy = {
      dailyCapUsdE6: BigInt(d.dailyCapUsdE6),
      maxSlippageBps: d.maxSlippageBps,
      bigActionThresholdUsdE6: BigInt(d.bigActionThresholdUsdE6),
      noOracleCapUsdE6: BigInt(d.noOracleCapUsdE6),
      sessionMaxSlots: BigInt(d.sessionMaxSlots),
      maxPriceAgeSecs: d.maxPriceAgeSecs,
      allowedOutMints: d.allowedOutMints.map((m) => decodeBase58(m, 32)),
      speculative: d.speculative && { dailyBuyCapUsdE6: BigInt(d.speculative.dailyBuyCapUsdE6),
        maxCostExposureUsdE6: BigInt(d.speculative.maxCostExposureUsdE6),
        maxPositions: d.speculative.maxPositions, baseMints: d.speculative.baseMints.map(m => decodeBase58(m, 32)) },
      oracleFeeds: d.oracleFeeds.map((f) => ({
        mint: decodeBase58(f.mint, 32),
        feedId: hexToBytes(f.feedIdHex),
        decimals: f.decimals,
      })),
    };
    // Check fixed byte lengths and integer ranges before building a paid transaction.
    writePolicy(new BorshWriter(), policy);
    return policy;
  } catch {
    throw badRequest("invalid policy: check amounts, keys, feeds and vector limits");
  }
}
