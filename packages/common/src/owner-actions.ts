/**
 * What the owner (by proof) or the live session (by signature) authorizes
 * for a sweep, a revoke and a change of home or policy: SHA-256 over a tag
 * and fixed-width fields, every integer little endian. An owner proof binds
 * `hashToField(digest)` as its action hash; a session key signs the digest.
 *
 * Every action has its own preimage, so nothing done with one can use up or
 * invalidate an authorization for another (docs/adr/0009). Byte-for-byte
 * programs/pocket/src/actions.rs, vector-tested in both languages.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { u64le } from "./intent.js";
import type { ClusterClock } from "./time.js";

/**
 * The pocket accepts an owner proof from `validUntil - MAX_OWNER_PROOF_SECS`
 * up to and including `validUntil`, in unix seconds on the cluster clock.
 * Take the time from the chain's Clock sysvar, not from the device, and
 * leave minutes of margin: a device clock that is wrong makes proofs the
 * pocket refuses.
 */
export const MAX_OWNER_PROOF_SECS = 3_600n;

/**
 * A staged change can be executed once both have passed since the proposal:
 * this much time on the cluster clock, and this many slots. The clock runs
 * on while the chain is halted; slots do not (docs/adr/0009).
 */
export const TIMELOCK_SECS = 86_400n;
export const TIMELOCK_MIN_SLOTS = 216_000n;

/**
 * Whether a staged change can be executed at `clock`: both waits are over.
 * `executableAt` (unix seconds) and `proposedSlot` are the pending change's
 * own fields. Showing only one of the two misleads the owner: after an
 * outage the time has passed and the slots have not.
 */
export function timelockPassed(pending: { executableAt: bigint; proposedSlot: bigint }, clock: ClusterClock): boolean {
  return clock.unixTimestamp >= pending.executableAt && clock.slot >= pending.proposedSlot + TIMELOCK_MIN_SLOTS;
}

const I64_MAX = (1n << 63n) - 1n;

function key(bytes: Uint8Array, what: string): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) throw new Error(`${what} must be 32 bytes`);
  return bytes;
}

/** i64 on chain; never negative here, so the bytes equal the u64 encoding. */
function validUntilBytes(validUntil: bigint): Uint8Array {
  if (typeof validUntil !== "bigint" || validUntil < 0n || validUntil > I64_MAX) {
    throw new Error("validUntil must be unix seconds");
  }
  return u64le(validUntil);
}

function digest(tag: string, pocket: Uint8Array, ...fields: Uint8Array[]): Uint8Array {
  const hash = sha256.create().update(new TextEncoder().encode(tag)).update(key(pocket, "pocket"));
  for (const field of fields) hash.update(field);
  return hash.digest();
}

/** Not consumed on chain: until it expires, the proof covers any number of batches, always to this home. */
export function ownerSweepDigest(pocket: Uint8Array, home: Uint8Array, validUntil: bigint): Uint8Array {
  return digest("ghostlink:sweep-owner:v2", pocket, key(home, "home"), validUntilBytes(validUntil));
}

/** `sessionSweepNonce` is the pocket's current one; only a session-signed sweep advances it. */
export function sessionSweepDigest(pocket: Uint8Array, home: Uint8Array, sessionSweepNonce: bigint): Uint8Array {
  return digest("ghostlink:sweep-session:v2", pocket, key(home, "home"), u64le(sessionSweepNonce));
}

export function ownerRevokeDigest(pocket: Uint8Array, authorizationEpoch: bigint, validUntil: bigint): Uint8Array {
  return digest("ghostlink:revoke-owner:v2", pocket, u64le(authorizationEpoch), validUntilBytes(validUntil));
}

export function sessionRevokeDigest(pocket: Uint8Array, authorizationEpoch: bigint): Uint8Array {
  return digest("ghostlink:revoke-session:v2", pocket, u64le(authorizationEpoch));
}

/** `changeBorsh` is the Borsh-encoded Change; `changeCount` the pocket's current count of proposals. */
export function proposeChangeDigest(
  pocket: Uint8Array, changeBorsh: Uint8Array, changeCount: bigint, validUntil: bigint,
): Uint8Array {
  return digest("ghostlink:change:v2", pocket, sha256(changeBorsh), u64le(changeCount), validUntilBytes(validUntil));
}

/** `changeId` is the id of the pending change; only that change ending invalidates the proof early. */
export function cancelChangeDigest(
  pocket: Uint8Array, changeBorsh: Uint8Array, changeId: bigint, validUntil: bigint,
): Uint8Array {
  return digest("ghostlink:cancel:v2", pocket, sha256(changeBorsh), u64le(changeId), validUntilBytes(validUntil));
}
