import { describe, expect, it } from "vitest";
import { SLOT_MS_ESTIMATE, decodeClockAccount, durationToSlots, slotsAgo, slotsToDuration } from "../src/index.js";

describe("slots and time", () => {
  it("rounds so that a session is never shorter, and a cookie never longer, than its slots", () => {
    expect(SLOT_MS_ESTIMATE).toBe(200);
    expect(durationToSlots(60 * 60_000)).toBe(18_000n);
    expect(durationToSlots(60 * 60_000, 216)).toBe(16_667n);
    expect(durationToSlots(1, 216)).toBe(1n);
    expect(durationToSlots(0)).toBe(0n);
    expect(slotsToDuration(9_000n)).toBe(1_800_000);
    expect(slotsToDuration(9_000n, 216.5)).toBe(1_948_500);
    expect(slotsToDuration(3n, 216.5)).toBe(649);
  });
  it("never asks for a snapshot from before the chain began", () => {
    expect(slotsAgo(25_000n, 10_000n)).toBe(15_000n);
    expect(slotsAgo(10_000n, 10_000n)).toBe(0n);
    expect(slotsAgo(300n, 10_000n)).toBe(0n);
    expect(() => slotsAgo(-1n, 1n)).toThrow(/slots/);
  });
  it("reads the cluster's slot and time from the clock account, and nothing else", () => {
    const account = new Uint8Array(48), view = new DataView(account.buffer);
    const data = account.subarray(8); // A view into a larger buffer, as some RPC clients return.
    [424_242n, 1n, 2n, 3n, 1_800_000_000n].forEach((n, i) => view.setBigUint64(8 + 8 * i, n, true));
    expect(decodeClockAccount(data)).toEqual({ slot: 424_242n, unixTimestamp: 1_800_000_000n });
    for (const other of [data.subarray(1), account, new Uint8Array(0)]) expect(() => decodeClockAccount(other)).toThrow(/not a clock account/);
    view.setBigInt64(40, -1n, true);
    expect(() => decodeClockAccount(data)).toThrow(/negative time/);
  });
  it("refuses values that are not a duration or a slot length", () => {
    for (const bad of [0, -1, NaN, Infinity, "200" as never]) {
      expect(() => durationToSlots(1_000, bad)).toThrow(/slot length/);
      expect(() => slotsToDuration(1n, bad)).toThrow(/slot length/);
    }
    for (const bad of [-1, NaN, Infinity]) expect(() => durationToSlots(bad)).toThrow(/duration/);
    for (const bad of [-1n, 5 as never]) expect(() => slotsToDuration(bad)).toThrow(/slots/);
  });
});
