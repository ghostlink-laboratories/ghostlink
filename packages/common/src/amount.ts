/** Decimals of native SOL (1 SOL is 10^9 lamports). */
export const SOL_DECIMALS = 9;

/**
 * A token amount for people: `1500000000n` with 9 decimals is `"1.5"`. Exact,
 * without rounding. Take `decimals` from the mint account on chain
 * (`mintDecimals`), never from the page that asks for the amount.
 */
export function formatTokenAmount(baseUnits: bigint, decimals: number): string {
  if (typeof baseUnits !== "bigint" || baseUnits < 0n) throw new Error("amount must be a non-negative bigint");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) throw new Error("decimals must be a whole number from 0 to 255");
  const digits = baseUnits.toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals), fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

/** The decimals in an SPL Token or Token-2022 mint account's data; null when it is not an initialized mint. */
export function mintDecimals(data: Uint8Array): number | null {
  // Authority option and key (36), supply (8), decimals (1), initialized (1), freeze authority (36).
  // Longer Token-2022 mints name their account type (1 = mint) after the token account's 165 bytes.
  if (data.length !== 82 && !(data.length > 165 && data[165] === 1)) return null;
  return data[45] === 1 ? data[44]! : null;
}
