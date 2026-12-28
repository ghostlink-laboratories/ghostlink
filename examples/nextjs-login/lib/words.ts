/** Amounts and times the way a person reads them. */

/** Dollars from millionths of a dollar: `50_000_000n` is "$50.00". */
export function dollars(e6: bigint): string {
  const fraction = (e6 % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
  return `$${(e6 / 1_000_000n).toLocaleString("en-US")}.${fraction}`;
}

/** "about 3 hours"; slots are not a clock, so never more exact than this. */
export function about(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 120) return `about ${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  return hours < 72 ? `about ${hours} hours` : `about ${Math.round(hours / 24)} days`;
}
