/**
 * The tokens this app knows by name. A site can write any name and any
 * price source into the rules it proposes, so a name appears on the consent
 * screen only for a mint on this list, with this price feed and these
 * decimals. Every other token is shown by its address.
 */
import { SOL_DECIMALS, bytesToHex, pk, toBase58, type DeploymentManifest, type Policy } from "@ghostlink/common";
import { NATIVE_MINT } from "./approve";

export interface KnownToken {
  symbol: string;
  /** The mint address, base58. */
  mint: string;
  /** The Pyth price feed of this token in US dollars, 32 bytes as lowercase hex. */
  feedIdHex: string;
  decimals: number;
}

/** Pyth's sponsored SOL/USD and USDC/USD feeds: https://docs.pyth.network/pro/sponsored-feeds */
const SOL: KnownToken = { symbol: "SOL", mint: NATIVE_MINT, decimals: SOL_DECIMALS,
  feedIdHex: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d" };
const USDC: KnownToken = { symbol: "USDC", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6,
  feedIdHex: "eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a" };

export const builtInTokens = (cluster: DeploymentManifest["cluster"]): KnownToken[] => cluster === "mainnet-beta" ? [SOL, USDC] : [SOL];

/** Reads the operator's own list, a JSON array of `KnownToken`; an entry replaces the built-in one for its mint. Throws when it is not one. */
export function parseTokens(raw: unknown, builtIn: readonly KnownToken[]): KnownToken[] {
  if (!Array.isArray(raw) || raw.length > 500) throw new Error("it must be a JSON array of at most 500 tokens");
  const tokens = new Map(builtIn.map((token) => [token.mint, token]));
  const mints = new Set<string>(), symbols = new Set<string>();
  raw.forEach((entry: unknown, i) => {
    const bad = (what: string) => new Error(`entry ${i + 1} ${what}`);
    if (typeof entry !== "object" || entry === null) throw bad("is not an object");
    const { symbol, mint, feedIdHex, decimals } = entry as Record<string, unknown>;
    // Plain letters and digits: a look-alike character would make one token pass for another.
    if (typeof symbol !== "string" || !/^[A-Za-z0-9]{1,12}$/.test(symbol)) throw bad("needs a symbol of 1 to 12 letters and digits");
    let canonical = "";
    try { canonical = typeof mint === "string" && pk(mint).length === 32 ? toBase58(pk(mint)) : ""; } catch { /* reported below */ }
    if (!canonical || canonical !== mint) throw bad("needs a mint address");
    if (typeof feedIdHex !== "string" || !/^[0-9a-f]{64}$/.test(feedIdHex)) throw bad("needs feedIdHex, 64 lowercase hex characters");
    if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) throw bad("needs decimals from 0 to 255");
    if (mints.has(canonical)) throw bad("repeats a mint");
    if (symbols.has(symbol)) throw bad("repeats a symbol");
    mints.add(canonical);
    symbols.add(symbol);
    tokens.set(canonical, { symbol, mint: canonical, feedIdHex, decimals });
  });
  const all = [...tokens.values()];
  if (new Set(all.map((t) => t.symbol)).size !== all.length) throw new Error("two different mints have the same symbol");
  return all;
}

/** A priced token of a policy as the user should see it. */
export const knownToken = (mint: Uint8Array, known: readonly KnownToken[]): KnownToken | undefined => {
  const address = toBase58(mint);
  return known.find((token) => token.mint === address);
};

/** Names a token this app knows whose price source or decimals the rules give differently; null when there is none. */
export function mispricedToken(policy: Pick<Policy, "oracleFeeds">, known: readonly KnownToken[]): string | null {
  for (const feed of policy.oracleFeeds) {
    const token = knownToken(feed.mint, known);
    if (token && (token.decimals !== feed.decimals || token.feedIdHex !== bytesToHex(feed.feedId))) return token.symbol;
  }
  return null;
}
