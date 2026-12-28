/**
 * Slots and time. Solana promises no slot length, and it changes: at the
 * end of 2026 a mainnet slot lasted about 216 ms and a devnet slot about
 * 240 ms, while a local test validator can still take about 400 ms. Never
 * turn a duration into slots with a constant of your own: measure the
 * cluster (`GhostLink.slotLengthMs` in @ghostlink/sdk) and pass the result
 * here. For anything the pocket program measures in seconds (daily caps, the
 * timelock, the expiry of an owner proof), read the cluster's own clock.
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

/**
 * The slot `slots` before `currentSlot`, never below 0: the oldest snapshot
 * to accept (`minSlot`) for a maximum age. A plain subtraction goes negative
 * on a young chain such as a fresh local validator.
 */
export function slotsAgo(currentSlot: bigint, slots: bigint): bigint {
  if (typeof currentSlot !== "bigint" || typeof slots !== "bigint" || currentSlot < 0n || slots < 0n) throw new Error("slots must be non-negative bigints");
  return currentSlot > slots ? currentSlot - slots : 0n;
}

/** The cluster's slot and time, as programs see them. */
export interface ClusterClock {
  slot: bigint;
  /** Unix seconds. */
  unixTimestamp: bigint;
}

/** Slot, epoch start, epoch, leader schedule epoch and unix time, 8 bytes each. */
const CLOCK_ACCOUNT_SIZE = 40;

/**
 * Reads the data of the clock account (`SYSVAR_CLOCK_ID`). This is the time
 * the programs use; a phone's or server's own clock can be wrong by minutes.
 */
export function decodeClockAccount(data: Uint8Array): ClusterClock {
  if (!(data instanceof Uint8Array) || data.length !== CLOCK_ACCOUNT_SIZE) throw new Error(`not a clock account of ${CLOCK_ACCOUNT_SIZE} bytes`);
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  const unixTimestamp = view.getBigInt64(32, true);
  if (unixTimestamp < 0n) throw new Error("the clock account holds a negative time");
  return { slot: view.getBigUint64(0, true), unixTimestamp };
}
