/** Event-to-notification mapping and the timelock crank's bookkeeping. */
import { describe, expect, it } from "vitest";
import { TIMELOCK_MIN_SLOTS } from "@ghostlink/common";
import { PendingChanges, eventsToNotifications } from "../src/index.js";

const proposed = (pocket: string, changeId: bigint, executableAt: bigint, proposedSlot: bigint) => ({ kind: "ChangeProposed" as const, pocket, changeId, executableAt, proposedSlot });
const LATE = 10n ** 12n;

describe("pending changes", () => {
  it("remembers proposals until executed or cancelled, and reports the due ones", () => {
    const pending = new PendingChanges(), due = (unixTimestamp: bigint) => pending.due({ slot: LATE, unixTimestamp }).map(change => change.pocket);
    pending.observe([proposed("A", 0n, 100n, 1n), proposed("B", 0n, 200n, 1n), proposed("C", 4n, 50n, 1n), { kind: "ChangeCanceled", pocket: "C" }]);
    expect(pending.size).toBe(2);
    expect(due(99n)).toEqual([]);
    expect(due(150n)).toEqual(["A"]);
    expect(due(1000n)).toEqual(["A", "B"]);
    pending.observe([{ kind: "ChangeExecuted", pocket: "A" }]);
    expect(due(1000n)).toEqual(["B"]);
    pending.forget("B");
    expect(pending.size).toBe(0);
  });
  it("holds a change until both waits are over, whichever ends last", () => {
    const pending = new PendingChanges(), from = 7n + TIMELOCK_MIN_SLOTS, due = (slot: bigint, unixTimestamp: bigint) => pending.due({ slot, unixTimestamp }).length;
    pending.observe([proposed("A", 0n, 500n, 7n)]);
    expect([due(from - 1n, 500n), due(from, 499n), due(from - 1n, LATE), due(LATE, 499n), due(from, 500n)]).toEqual([0, 0, 0, 0, 1]);
  });
  it("gives a change that is cancelled and proposed again its new id and its new waits", () => {
    const pending = new PendingChanges(); pending.observe([proposed("A", 3n, 100n, 1n), { kind: "ChangeCanceled", pocket: "A" }, proposed("A", 4n, 900n, 9n)]);
    expect(pending.snapshot()).toEqual([{ pocket: "A", changeId: "4", executableAt: "900", proposedSlot: "9" }]); expect(pending.due({ slot: LATE, unixTimestamp: 899n })).toEqual([]);
    pending.observe([{ kind: "ChangeProposed", pocket: "A", proposedSlot: 10n }]); expect(pending.size).toBe(0); // Already gone when its log could not be read.
  });
});

describe("watcher notifications", () => {
  it("alerts on every opened session, so an owner sees one they did not open", () => {
    const opened = { kind: "SessionOpened" as const, pocket: "Pkt111", appId: new Uint8Array(32), sessionExpirySlot: 900n };
    expect(eventsToNotifications([{ ...opened, created: false }, opened], 1n)).toEqual([
      { subject: "Session opened on your pocket", body: { pocket: "Pkt111", sessionExpirySlot: "900", created: false, hint: expect.stringContaining("revoke") } },
      { subject: "Session opened on your pocket", body: { pocket: "Pkt111", sessionExpirySlot: "900", hint: expect.stringContaining("revoke") } },
    ]);
  });

  it("alerts on change proposals and large fills, not on revocations, cancellations, sweeps or small fills", () => {
    const notifications = eventsToNotifications(
      [
        proposed("Pkt111", 2n, 1_800_086_400n, 123n),
        {
          kind: "Filled",
          pocket: "Pkt111",
          intentHash: new Uint8Array(32),
          inMint: "USDC",
          inMax: 1n,
          outMint: "SOL",
          outReceived: 1n,
          inValueUsdE6: 250_000_000n, // $250
          mode: 0, releasedCostUsdE6: 0n,
        },
        {
          kind: "Filled",
          pocket: "Pkt111",
          intentHash: new Uint8Array(32),
          inMint: "USDC",
          inMax: 1n,
          outMint: "SOL",
          outReceived: 1n,
          inValueUsdE6: 5_000_000n, // $5 — below threshold
          mode: 0, releasedCostUsdE6: 0n,
        },
        { kind: "SessionRevoked", pocket: "Pkt111" },
        { kind: "ChangeCanceled", pocket: "Pkt111" },
        { kind: "SweptHome", pocket: "Pkt111", home: "Home1111" },
      ],
      100_000_000n,
    );
    expect(notifications).toHaveLength(2);
    expect(notifications[0]!.subject).toContain("timelock");
    expect(notifications[0]!.body).toEqual({ pocket: "Pkt111", changeId: "2", executableAt: "1800086400", executableFromSlot: "216123", hint: expect.stringMatching(/cancel it.*both waits/) });
    expect(notifications[1]!.subject).toContain("Large fill");
  });
});
