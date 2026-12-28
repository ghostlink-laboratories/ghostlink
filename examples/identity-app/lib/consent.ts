/** The facts the consent screen shows about a request, looked up here and never taken from the site. */
import { SOL_DECIMALS, SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, SLOT_MS_ESTIMATE, formatTokenAmount, mintDecimals, slotsToDuration, toBase58 } from "@ghostlink/common";
import type { ChainReader, GhostLink } from "@ghostlink/sdk";
import { NATIVE_MINT } from "./approve";

/** A slot count the way a person reads it. */
export function slotsToText(slots: bigint, slotMs: number = SLOT_MS_ESTIMATE): string {
  const minutes = slotsToDuration(slots, slotMs) / 60_000;
  if (minutes < 1.5) return "about a minute";
  if (minutes < 90) return `about ${Math.round(minutes)} minutes`;
  return `about ${Math.round(minutes / 60)} hours`;
}

/** The mint's decimals from its account on chain; null when there is no such mint. */
export async function readDecimals(chain: ChainReader, mint: Uint8Array): Promise<number | null> {
  if (toBase58(mint) === NATIVE_MINT) return SOL_DECIMALS;
  const account = await chain.getAccount(mint);
  // Any program can write bytes that look like a mint.
  if (!account || ![SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].includes(toBase58(account.owner))) return null;
  return mintDecimals(account.data);
}

/** What a claim asks for, in whole tokens when the decimals are known and as base units, named so, when not. */
export function claimAmount(claim: { mint: Uint8Array; threshold: bigint }, decimals: number | null): { amount: string; unit: string; mint: string | null } {
  const mint = toBase58(claim.mint);
  if (mint === NATIVE_MINT) return { amount: formatTokenAmount(claim.threshold, SOL_DECIMALS), unit: "SOL", mint: null };
  return decimals === null
    ? { amount: claim.threshold.toString(), unit: "base units (the token's smallest unit; its decimals could not be read) of token", mint }
    : { amount: formatTokenAmount(claim.threshold, decimals), unit: "of token", mint };
}

/** Everything the screen needs before the user may approve. */
export interface RequestFacts {
  decimals: number | null;
  slotMs: number;
}

/** Looks both up; a service that does not answer leaves the plain figures, it does not block the sign-in. */
export async function requestFacts(client: Pick<GhostLink, "config" | "slotLengthMs">, claim: { mint: Uint8Array } | undefined): Promise<RequestFacts> {
  const [decimals, slotMs] = await Promise.all([
    claim && client.config.chain ? readDecimals(client.config.chain, claim.mint).catch(() => null) : null,
    client.slotLengthMs().catch(() => SLOT_MS_ESTIMATE),
  ]);
  return { decimals, slotMs };
}
