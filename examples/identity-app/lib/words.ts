/** Numbers from a pocket's rules the way a person reads them: dollars and percent, never e6 or basis points. */

/** Dollars from millionths of a dollar, exact: `50_000_000n` is "$50", `1_250_500_000n` is "$1,250.50". */
export function dollars(e6: bigint): string {
  const fraction = (e6 % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `$${(e6 / 1_000_000n).toLocaleString("en-US")}${fraction ? `.${fraction.padEnd(2, "0")}` : ""}`;
}

/** An amount as the user types it, in dollars, as millionths; null when it is not a plain amount above zero. */
export function parseDollars(text: string): bigint | null {
  const match = /^\$?([0-9]{1,14})(?:\.([0-9]{1,6}))?$/.exec(text.trim());
  if (!match) return null;
  const e6 = BigInt(match[1]!) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0"));
  return e6 > 0n ? e6 : null;
}

/** The amount for the input field: what `parseDollars` reads back to the same value. */
export const dollarsInput = (e6: bigint): string => dollars(e6).replace(/[$,]/g, "");

/** Percent from basis points: 100 is "1%", 5 is "0.05%". */
export const percent = (bps: number): string => `${bps / 100}%`;
