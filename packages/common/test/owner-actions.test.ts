import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  MAX_OWNER_PROOF_SECS, POCKET_ACCOUNT_SIZE, TIMELOCK_MIN_SLOTS, TIMELOCK_SECS, bytesToHex, cancelChangeDigest,
  hexToBytes, ownerRevokeDigest, ownerSweepDigest, proposeChangeDigest, sessionRevokeDigest, sessionSweepDigest, timelockPassed,
} from "../src/index.js";

const { ownerActions: v, pocketAccount } = JSON.parse(readFileSync(new URL("../fixtures/vectors.json", import.meta.url), "utf8"));
const pocket = hexToBytes(v.pocket), home = hexToBytes(v.home), change = hexToBytes(v.changeBorsh);
const [until, nonce, epoch, count, id] = [v.validUntil, v.sessionSweepNonce, v.authorizationEpoch, v.changeCount, v.changeId]
  .map(BigInt) as [bigint, bigint, bigint, bigint, bigint];

describe("owner and session action digests", () => {
  it("match the cross-language vectors and an independent preimage", () => {
    const le = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigInt64LE(n); return b; };
    const sha = (...parts: (string | Uint8Array)[]) => parts.reduce((h, p) => h.update(p), createHash("sha256")).digest("hex");
    const changeDigest = Buffer.from(sha(change), "hex");
    const cases: [string, Uint8Array, string][] = [
      ["ownerSweep", ownerSweepDigest(pocket, home, until), sha("ghostlink:sweep-owner:v2", pocket, home, le(until))],
      ["sessionSweep", sessionSweepDigest(pocket, home, nonce), sha("ghostlink:sweep-session:v2", pocket, home, le(nonce))],
      ["ownerRevoke", ownerRevokeDigest(pocket, epoch, until), sha("ghostlink:revoke-owner:v2", pocket, le(epoch), le(until))],
      ["sessionRevoke", sessionRevokeDigest(pocket, epoch), sha("ghostlink:revoke-session:v2", pocket, le(epoch))],
      ["proposeChange", proposeChangeDigest(pocket, change, count, until), sha("ghostlink:change:v2", pocket, changeDigest, le(count), le(until))],
      ["cancelChange", cancelChangeDigest(pocket, change, id, until), sha("ghostlink:cancel:v2", pocket, changeDigest, le(id), le(until))],
    ];
    expect(cases.map(c => c[0]).sort()).toEqual(Object.keys(v.digests).sort());
    for (const [name, digest, independent] of cases) {
      expect(bytesToHex(digest), name).toBe(v.digests[name]);
      expect(independent, name).toBe(v.digests[name]);
    }
  });

  it("never gives two actions the same digest, even with equal numbers", () => {
    const digests = [ownerSweepDigest(pocket, home, 7n), sessionSweepDigest(pocket, home, 7n), ownerRevokeDigest(pocket, 7n, 7n),
      sessionRevokeDigest(pocket, 7n), proposeChangeDigest(pocket, change, 7n, 7n), cancelChangeDigest(pocket, change, 7n, 7n)];
    expect(new Set(digests.map(bytesToHex)).size).toBe(digests.length);
  });

  it("agrees with the program on a staged change and on what it waits for", () => {
    const { id: stagedId, executableAt, proposedSlot, bytes } = pocketAccount.pendingChange;
    const staged = Buffer.alloc(33 + 3 * 8);
    staged.set(change);
    [stagedId, executableAt, proposedSlot].forEach((n, i) => staged.writeBigUInt64LE(BigInt(n), 33 + 8 * i));
    expect(staged.toString("hex")).toBe(bytes);
    expect([TIMELOCK_SECS, TIMELOCK_MIN_SLOTS]).toEqual([86_400n, 216_000n]);
    expect([pocketAccount.timelockSecs, pocketAccount.timelockMinSlots].map(BigInt)).toEqual([TIMELOCK_SECS, TIMELOCK_MIN_SLOTS]);
    expect(pocketAccount.size).toBe(POCKET_ACCOUNT_SIZE);
  });

  it("lets a staged change through only after both the time and the slots", () => {
    const pending = { executableAt: 1_800_086_400n, proposedSlot: 1_000n };
    const at = (unixTimestamp: bigint, slot: bigint) => timelockPassed(pending, { unixTimestamp, slot });
    expect(at(1_800_086_400n, 217_000n)).toBe(true);
    expect(at(1_800_086_399n, 217_000n)).toBe(false);
    // After an outage the clock has moved on and the slots have not.
    expect(at(1_900_000_000n, 216_999n)).toBe(false);
  });

  it("refuses values the program could not have bound", () => {
    expect(MAX_OWNER_PROOF_SECS).toBe(3_600n);
    for (const bad of [-1n, 1n << 63n, 1_800_000_000 as unknown as bigint]) {
      expect(() => ownerSweepDigest(pocket, home, bad)).toThrow(/unix seconds/);
    }
    expect(() => sessionSweepDigest(pocket, home, 1n << 64n)).toThrow(/u64/);
    expect(() => ownerSweepDigest(pocket, home.subarray(1), until)).toThrow(/home must be 32 bytes/);
    expect(() => ownerRevokeDigest(new Uint8Array(33), epoch, until)).toThrow(/pocket must be 32 bytes/);
  });
});
