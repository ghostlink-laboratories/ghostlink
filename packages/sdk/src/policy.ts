/**
 * Pocket policies as JSON: the codec every request uses, and the strict
 * decoder for a policy that came from someone else.
 */
import bs58 from "bs58";
import {
  assertPolicyCanTrade, bytesToHex, hexToBytes, pk, policyHash, toBase58, type Policy, type PolicyDto,
} from "@ghostlink/common";

export function policyToDto(p: Policy): PolicyDto {
  return {
    dailyCapUsdE6: p.dailyCapUsdE6.toString(),
    maxSlippageBps: p.maxSlippageBps,
    bigActionThresholdUsdE6: p.bigActionThresholdUsdE6.toString(),
    noOracleCapUsdE6: p.noOracleCapUsdE6.toString(),
    sessionMaxSlots: p.sessionMaxSlots.toString(),
    maxPriceAgeSecs: p.maxPriceAgeSecs,
    allowedOutMints: p.allowedOutMints.map(toBase58),
    speculative: p.speculative && { dailyBuyCapUsdE6: p.speculative.dailyBuyCapUsdE6.toString(),
      maxCostExposureUsdE6: p.speculative.maxCostExposureUsdE6.toString(),
      maxPositions: p.speculative.maxPositions, baseMints: p.speculative.baseMints.map(toBase58) },
    oracleFeeds: p.oracleFeeds.map((f) => ({
      mint: toBase58(f.mint),
      feedIdHex: bytesToHex(f.feedId),
      decimals: f.decimals,
    })),
  };
}

export function policyFromDto(d: PolicyDto): Policy {
  const bs58decode = (s: string) => hexToBytes(bytesToHex(pk(s)));
  return {
    dailyCapUsdE6: BigInt(d.dailyCapUsdE6),
    maxSlippageBps: d.maxSlippageBps,
    bigActionThresholdUsdE6: BigInt(d.bigActionThresholdUsdE6),
    noOracleCapUsdE6: BigInt(d.noOracleCapUsdE6),
    sessionMaxSlots: BigInt(d.sessionMaxSlots),
    maxPriceAgeSecs: d.maxPriceAgeSecs,
    allowedOutMints: d.allowedOutMints.map(bs58decode),
    speculative: d.speculative && { dailyBuyCapUsdE6: BigInt(d.speculative.dailyBuyCapUsdE6),
      maxCostExposureUsdE6: BigInt(d.speculative.maxCostExposureUsdE6),
      maxPositions: d.speculative.maxPositions, baseMints: d.speculative.baseMints.map(bs58decode) },
    oracleFeeds: d.oracleFeeds.map((f) => ({
      mint: bs58decode(f.mint),
      feedId: hexToBytes(f.feedIdHex),
      decimals: f.decimals,
    })),
  };
}

/** Internal strict wire validators. Errors deliberately exclude submitted values. */
export function consentObject(value: unknown, required: string[], optional: string[] = []): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("invalid consent object");
  const v = value as Record<string, unknown>;
  if (required.some(k => !Object.hasOwn(v, k)) ||
    Object.keys(v).some(k => !required.includes(k) && !optional.includes(k))) throw new Error("invalid consent fields");
  return v;
}

export function consentDecimal(value: unknown, max = (1n << 64n) - 1n): string {
  if (typeof value !== "string" || value.length > 78 || !/^(0|[1-9][0-9]*)$/.test(value) || BigInt(value) > max) {
    throw new Error("invalid consent integer");
  }
  return value;
}
export function consentAddress(value: unknown): string {
  if (typeof value !== "string" || value.length > 44) throw new Error("invalid consent address");
  try {
    const bytes = bs58.decode(value);
    if (bytes.length === 32 && bs58.encode(bytes) === value) return value;
  } catch { /* Generic error below. */ }
  throw new Error("invalid consent address");
}

/**
 * Decodes a policy strictly: every known field, no unknown one, all values
 * within the program's limits, and at least one trade possible. Returns a
 * fresh canonical copy; throws otherwise, without repeating what was sent.
 */
export function canonicalConsentPolicy(raw: unknown): PolicyDto {
  const p = consentObject(raw, ["dailyCapUsdE6", "maxSlippageBps", "bigActionThresholdUsdE6", "noOracleCapUsdE6",
    "sessionMaxSlots", "maxPriceAgeSecs", "allowedOutMints", "oracleFeeds"], ["speculative"]);
  for (const k of ["dailyCapUsdE6", "bigActionThresholdUsdE6", "noOracleCapUsdE6", "sessionMaxSlots"]) consentDecimal(p[k]);
  if (BigInt(p.sessionMaxSlots) === 0n || !Number.isInteger(p.maxSlippageBps) || p.maxSlippageBps < 0 || p.maxSlippageBps > 10_000 ||
    !Number.isInteger(p.maxPriceAgeSecs)) {
    throw new Error("invalid consent policy limits");
  }
  if (!Array.isArray(p.allowedOutMints) || p.allowedOutMints.length > 8 || !Array.isArray(p.oracleFeeds) || p.oracleFeeds.length > 8) {
    throw new Error("invalid consent policy assets");
  }
  p.allowedOutMints.forEach(consentAddress);
  for (const f of p.oracleFeeds) {
    consentObject(f, ["mint", "feedIdHex", "decimals"]);
    consentAddress(f.mint);
    if (typeof f.feedIdHex !== "string" || !/^[0-9a-f]{64}$/.test(f.feedIdHex)) throw new Error("invalid oracle feed");
  }
  if (p.speculative !== undefined) {
    const s = consentObject(p.speculative, ["dailyBuyCapUsdE6", "maxCostExposureUsdE6", "maxPositions", "baseMints"]);
    consentDecimal(s.dailyBuyCapUsdE6); consentDecimal(s.maxCostExposureUsdE6);
    if (!Array.isArray(s.baseMints) || s.baseMints.length > 4) throw new Error("invalid speculative bases");
    s.baseMints.forEach(consentAddress);
  }
  const policy = policyFromDto(p as PolicyDto);
  policyHash(policy); // The identical policy encoder used by on-chain authorization. It also checks the range of the price age.
  assertPolicyCanTrade(policy); // An owner should never be asked to approve a pocket nobody can use.
  return JSON.parse(JSON.stringify(policyToDto(policy))) as PolicyDto;
}
