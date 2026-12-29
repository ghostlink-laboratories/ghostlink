import { describe, expect, it, vi } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { BorshWriter, POCKET, POCKET_ACCOUNT_SIZE, encodePocketAccount, isPocketAccount, isPocketNonceUsed, proposedChange, readClusterClock, readPocketAccount,
  rollingWindowTotal, writeChange, writePolicy, type ChangeFields } from "../src/index.js";
import { SYSVAR_CLOCK_ID, pocketAuthorizationEpoch, type Policy } from "@ghostlink/common";

const appId = new Uint8Array(32).fill(3);
const policy: Policy = { dailyCapUsdE6: 1n, maxSlippageBps: 100, bigActionThresholdUsdE6: 2n, noOracleCapUsdE6: 0n,
  sessionMaxSlots: 10n, maxPriceAgeSecs: 45, allowedOutMints: [new Uint8Array(32).fill(5)],
  oracleFeeds: [{ mint: new Uint8Array(32).fill(5), feedId: new Uint8Array(32).fill(6), decimals: 9 }] };

describe("Pocket account decoding", () => {
  it("interprets wrapped nonce bits and never reuses values below the on-chain window", () => {
    const a = { nonceBase: 3000n, nonceBitmap: new Uint8Array(256) };
    a.nonceBitmap[0] = 128; // circular bit 7 belongs to 4103 in this window.
    expect(isPocketNonceUsed(a, 7n)).toBe(true);
    expect(isPocketNonceUsed(a, 2999n)).toBe(true);
    expect(isPocketNonceUsed(a, 3000n)).toBe(false);
    expect(isPocketNonceUsed(a, 4103n)).toBe(true);
    expect(isPocketNonceUsed(a, 6151n)).toBe(false); // same bit, beyond this window.
    expect(() => isPocketNonceUsed(a, 1n << 64n)).toThrow();
  });
  it("finds the sweep nonce and the change count after dynamic policy and pending-change layouts", () => {
    for (const enabled of [false, true]) for (const pending of [undefined, "home", "policy"]) {
      const chosen: Policy = enabled ? { ...policy, noOracleCapUsdE6: 1n,
        speculative: { dailyBuyCapUsdE6: 2n, maxCostExposureUsdE6: 3n, maxPositions: 1,
          baseMints: [policy.oracleFeeds[0]!.mint] } } : policy;
      const w = new BorshWriter().fixed(sha256(new TextEncoder().encode("account:PocketV4")).subarray(0, 8))
        .fixed(appId).fixed(new Uint8Array(32)).fixed(SystemProgram.programId.toBytes())
        .u8(0).fixed(new Uint8Array(33)).u64(100n).u64(4n); // session expiry, revocation epoch
      writePolicy(w, chosen);
      w.option(pending, (writer, value) => {
        if (value === "home") writer.u8(0).fixed(SystemProgram.programId.toBytes());
        else { writer.u8(1); writePolicy(writer, chosen); }
        writer.u64(6n).u64(1_800_086_400n).u64(500n); // id, executable at, proposed slot
      });
      // Rolling windows: newest bucket index, then 25 hourly amounts (bucket b at b % 25).
      const window = (latest: bigint, entries: [number, bigint][]) => {
        w.u64(latest);
        for (let i = 0; i < 25; i++) w.u64(entries.find(([at]) => at === i)?.[1] ?? 0n);
      };
      window(500_016n, [[16, 2n], [17, 3n]]); // index 16 is hour 500,016; index 17 is hour 499,992.
      w.fixed(new Uint8Array(256)).u8(254).u64(100n).u64(2048n).u64(17n).u64(7n);
      window(500_016n, [[16, 9n]]);
      w.fixed(new Uint8Array(32).fill(7)).fixed(new Uint8Array(32).fill(5))
        .fixed(SystemProgram.programId.toBytes()).u64(12n).u64(13n);
      const data = new Uint8Array(POCKET_ACCOUNT_SIZE);
      data.set(w.out());
      const info = { owner: POCKET, data, executable: false, lamports: 1, rentEpoch: 0 };
      expect(readPocketAccount(info)).toMatchObject({ sessionSweepNonce: 17n, changeCount: 7n });
      expect(readPocketAccount(info).pending).toEqual(pending && { id: 6n, executableAt: 1_800_086_400n, proposedSlot: 500n,
        change: pending === "home" ? { home: SystemProgram.programId } : { policy: chosen } });
      expect(readPocketAccount(info).authorizationEpoch).toBe(4n);
      expect(pocketAuthorizationEpoch(data)).toBe(4n);
      expect(readPocketAccount(info).policy).toEqual(chosen);
      const at = (hour: bigint) => ({ unixTimestamp: hour * 3_600n });
      expect(rollingWindowTotal(readPocketAccount(info).speculativeBuys, at(500_016n))).toBe(9n);
      // Hour 499,992 is the oldest still inside the window at hour 500,016 and leaves it next hour.
      expect(rollingWindowTotal(readPocketAccount(info).spending, at(500_016n))).toBe(5n);
      expect(rollingWindowTotal(readPocketAccount(info).spending, { unixTimestamp: 500_017n * 3_600n - 1n })).toBe(5n);
      expect(rollingWindowTotal(readPocketAccount(info).spending, at(500_017n))).toBe(2n);
      expect(rollingWindowTotal(readPocketAccount(info).spending, at(500_041n))).toBe(0n);
      expect(readPocketAccount(info).speculativePositions).toHaveLength(1);
      expect(readPocketAccount(info).speculativePositions[0]).toMatchObject({ quantity: 12n, costUsdE6: 13n });
      expect(isPocketAccount({ ...info, owner: SystemProgram.programId }, appId)).toBe(false);
      // Old allocations had padding that looks like a zero owner nonce.
      expect(() => readPocketAccount({ ...info, data: info.data.subarray(0, 2081) })).toThrow(/unsupported Pocket account size/);
      // The fixture encoder agrees with this independent byte layout.
      const decoded = readPocketAccount(info);
      expect(Buffer.from(encodePocketAccount(decoded)).equals(Buffer.from(data))).toBe(true);
    }
  });
  it("encodes fixture accounts that decode to the same state", () => {
    const home = SystemProgram.programId, position = { mint: home, baseMint: POCKET, tokenAccount: POCKET, quantity: 4n, costUsdE6: 5n };
    const spending = { latestBucket: 14n, amounts: Array.from({ length: 25 }, (_, i) => BigInt(i)) };
    const state = { appId, home, policy, bump: 7, sessionExpirySlot: 9n, authorizationEpoch: 3n, nonceBase: 10n, sessionSweepNonce: 11n, changeCount: 13n,
      pending: { id: 12n, change: { policy }, executableAt: 1_800_086_400n, proposedSlot: 14n }, speculativePositions: [position], spending };
    const data = encodePocketAccount(state);
    const decoded = readPocketAccount({ owner: POCKET, data, executable: false, lamports: 1, rentEpoch: 0 });
    expect([decoded.bump, decoded.sessionExpirySlot, decoded.authorizationEpoch, decoded.nonceBase, decoded.sessionSweepNonce, decoded.changeCount])
      .toEqual([7, 9n, 3n, 10n, 11n, 13n]);
    expect(Buffer.from(decoded.appId).equals(Buffer.from(appId)) && decoded.home.equals(home)).toBe(true);
    expect(decoded.pending).toMatchObject({ id: 12n, executableAt: 1_800_086_400n, proposedSlot: 14n });
    expect(decoded.speculativePositions).toEqual([position]);
    expect(decoded.spending).toEqual(spending);
    expect(decoded.speculativeBuys).toEqual({ latestBucket: 0n, amounts: Array(25).fill(0n) });
    expect(encodePocketAccount(decoded).equals(data)).toBe(true);
    expect(() => encodePocketAccount({ ...state, speculativePositions: Array(9).fill(position) })).toThrow(/too many/);
    expect(() => encodePocketAccount({ ...state, spending: { latestBucket: 0n, amounts: [1n] } })).toThrow(/rolling window/);
  });
});

/** A chain that holds one account, read at `slot`. */
const holding = (value: { owner: PublicKey; data: Uint8Array; executable?: boolean } | null, slot: number) => ({ getAccountInfoAndContext: vi.fn(async (_address: PublicKey, _config: unknown) =>
  ({ context: { slot }, value: value && { lamports: 1, executable: false, ...value, data: Buffer.from(value.data) } })) });

describe("the change behind a proposal whose event is missing", () => {
  const pocket = Keypair.generate().publicKey.toBase58(), home = Keypair.generate().publicKey, other = Keypair.generate().publicKey;
  const args = (change: ChangeFields) => { const w = new BorshWriter(); writeChange(w, change); return Buffer.concat([w.out(), Buffer.alloc(296, 7)]); };
  const pending = { id: 4n, change: { home }, executableAt: 1_800_086_400n, proposedSlot: 77n };
  const read = (args: Uint8Array, slot = 77, held: typeof pending | undefined = pending, contextSlot = 90) =>
    proposedChange(holding({ owner: POCKET, data: encodePocketAccount({ appId, home, policy, pending: held }) }, contextSlot) as any, pocket, args, "confirmed", slot);
  it("comes from the pocket, with its id and both waits", async () => {
    expect(await read(args({ home }))).toEqual(pending);
    const change = { policy }, chain = holding({ owner: POCKET, data: encodePocketAccount({ appId, home, policy, pending: { ...pending, change } }) }, 77);
    expect(await proposedChange(chain as any, pocket, args(change), "finalized", 77)).toMatchObject({ id: 4n, executableAt: 1_800_086_400n, proposedSlot: 77n });
    expect(chain.getAccountInfoAndContext.mock.calls[0]![1]).toEqual({ commitment: "finalized", minContextSlot: 77 });
  });
  it("is missing once the pocket holds another change, or the same one proposed again later", async () => {
    expect(await read(args({ home: other }))).toBeUndefined();
    expect(await read(args({ home }), 77, { ...pending, id: 5n, proposedSlot: 78n })).toBeUndefined();
    const gone = holding({ owner: POCKET, data: encodePocketAccount({ appId, home, policy }) }, 90);
    expect(await proposedChange(gone as any, pocket, args({ home }), "confirmed", 77)).toBeUndefined();
    expect(await proposedChange(holding(null, 90) as any, pocket, args({ home }), "confirmed", 77)).toBeUndefined();
  });
  it("is not read from an account older than the proposal", async () => {
    await expect(read(args({ home }), 77, pending, 76)).rejects.toThrow(/stale/);
  });
});

describe("the cluster's clock", () => {
  const sysvar = new PublicKey("Sysvar1111111111111111111111111111111111111");
  const data = (slot: bigint, time: bigint) => { const bytes = Buffer.alloc(40); bytes.writeBigUInt64LE(slot, 0); bytes.writeBigInt64LE(time, 32); return bytes; };
  it("is read from the clock account at the slot asked for", async () => {
    const chain = holding({ owner: sysvar, data: data(500n, 1_800_000_000n) }, 500);
    expect(await readClusterClock(chain as any, "confirmed", 480)).toEqual({ slot: 500n, unixTimestamp: 1_800_000_000n });
    expect(chain.getAccountInfoAndContext.mock.calls).toEqual([[new PublicKey(SYSVAR_CLOCK_ID), { commitment: "confirmed", minContextSlot: 480 }]]);
  });
  it("is refused when it is missing, older than asked for or not the runtime's own account", async () => {
    const good = { owner: sysvar, data: data(500n, 1n) };
    for (const [chain, reason] of [[holding(null, 500), /unavailable/], [holding(good, 479), /stale/], [holding({ ...good, data: data(479n, 1n) }, 500), /stale/],
      [holding({ ...good, owner: SystemProgram.programId }, 500), /unavailable/], [holding({ ...good, data: Buffer.alloc(39) }, 500), /not a clock account/]] as const) {
      await expect(readClusterClock(chain as any, "confirmed", 480)).rejects.toThrow(reason);
    }
  });
});
