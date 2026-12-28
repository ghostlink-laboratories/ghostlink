/**
 * Slots and time. Solana promises no slot length, and it changes: at the
 * end of 2026 a mainnet slot lasted about 216 ms and a devnet slot about
 * 240 ms, while a local test validator can still take about 400 ms. Never
 * turn a duration into slots with a constant of your own: measure the
 * cluster (`GhostLink.slotLengthMs` in @ghostlink/sdk) and pass the result
 * here.
 */

/**
 * The slot length to assume when nothing was measured, in milliseconds. It
 * is slightly shorter than any public cluster's, so a duration turned into
 * slots lasts at least that long, and a slot count turned into time is
 * never overstated.
 */
export const SLOT_MS_ESTIMATE = 200;

function checked(slotMs: number): number {
  if (typeof slotMs !== "number" || !Number.isFinite(slotMs) || slotMs <= 0) throw new Error("slot length must be a positive number of milliseconds");
  return slotMs;
}

/** The slots that cover `durationMs`, rounded up, for a slot length you measured (or the estimate). */
export function durationToSlots(durationMs: number, slotMs: number = SLOT_MS_ESTIMATE): bigint {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) throw new Error("duration must be a non-negative number of milliseconds");
  return BigInt(Math.ceil(durationMs / checked(slotMs)));
}

/** How long `slots` last, in milliseconds rounded down, for a slot length you measured (or the estimate). */
export function slotsToDuration(slots: bigint, slotMs: number = SLOT_MS_ESTIMATE): number {
  if (typeof slots !== "bigint" || slots < 0n) throw new Error("slots must be a non-negative bigint");
  return Math.floor(Number(slots) * checked(slotMs));
}
