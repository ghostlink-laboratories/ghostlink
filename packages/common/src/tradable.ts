/**
 * Can a policy ever trade? The pocket program values every trade with the
 * oracle feeds the owner pinned in the policy (`fill_begin` in
 * programs/pocket). It takes a sale only when:
 *
 * - both mints have a feed (a priced trade), or
 * - one of them has a feed and the policy carries `speculative` limits:
 *   buying a mint without a feed, and selling it back.
 *
 * Without a feed on either side it refuses. A policy that allows neither
 * kind opens a pocket that can be funded and swept but never used, so the
 * SDK refuses to build one.
 */
import { bytesToHex } from "./field.js";
import type { Policy } from "./intent.js";

const NEEDS_PAIR = "a trade needs a price for the mint it sells and for the mint it buys: " +
  "add { mint, feedId, decimals } to oracleFeeds for both";

function neverTrades(policy: Policy): string | null {
  const priced = new Set(policy.oracleFeeds.map((f) => bytesToHex(f.mint)));
  const buyable = policy.allowedOutMints.map(bytesToHex);
  if (policy.dailyCapUsdE6 <= 0n) return "dailyCapUsdE6 is zero, so nothing can be spent";
  // A priced trade: buy one priced mint with another.
  if (priced.size >= 2 && (buyable.length === 0 || buyable.some((mint) => priced.has(mint)))) return null;
  // An unpriced buy, bounded by the speculative limits. Its base mints must be priced.
  if (policy.speculative && priced.size >= 1 && policy.noOracleCapUsdE6 > 0n &&
    (buyable.length === 0 || buyable.some((mint) => !priced.has(mint)))) return null;
  if (priced.size < 2) return `oracleFeeds prices ${priced.size === 0 ? "no mint" : "only one mint"}; ${NEEDS_PAIR}`;
  return "allowedOutMints names no mint with an oracle feed, so nothing the pocket may buy has a price";
}

/** True when the pocket program could accept at least one trade under this policy. */
export function policyCanTrade(policy: Policy): boolean {
  return neverTrades(policy) === null;
}

/** Throws, saying what is missing, when no trade could ever pass this policy. */
export function assertPolicyCanTrade(policy: Policy): void {
  const reason = neverTrades(policy);
  if (reason) throw new Error(`this policy could never trade: ${reason}`);
}
