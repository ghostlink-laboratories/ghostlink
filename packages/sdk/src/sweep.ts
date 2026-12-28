/**
 * Reading a sweep's token accounts back from the chain. The program skips an
 * account it cannot sweep, so that one bad account never blocks the others,
 * and the transaction still succeeds. Whether every account was swept is
 * therefore something to read, not to assume.
 */
import { SPL_TOKEN_PROGRAM_ID, bytesToHex, pk, toBase58, type RelayerReceipt, type SkippedSource } from "@ghostlink/common";
import type { ChainAccount } from "./chain.js";
import type { OwnerActionKind } from "./owner.js";

const TOKEN_PROGRAM = bytesToHex(pk(SPL_TOKEN_PROGRAM_ID));

/**
 * What the chain shows for one token account of a sweep. `holds_tokens` can
 * be swept, `empty` holds none, and a sweep skips the others:
 *
 * - `frozen`: the token's issuer froze it. Only the issuer can release it.
 * - `closed`: no account at that address. A sweep closes what it empties, so
 *   before a sweep this means a wrong address or an earlier sweep.
 * - `other_mint`: it holds another mint than the one named.
 * - `not_pocket_account`: not a classic SPL token account of this pocket.
 */
export interface SweepSource {
  /** The token account, base58. */
  source: string;
  state: SkippedSource | "holds_tokens";
  /** Base58. The mint it holds, or the one that was named when it holds none. */
  mint?: string;
  /** In the token's smallest unit. */
  amount?: bigint;
}

/** Reads one account as a sweep of `pocket` would see it. */
export function readSweepSource(account: ChainAccount | null, pocket: Uint8Array, pair: { source: Uint8Array; mint?: Uint8Array }): SweepSource {
  const source = toBase58(pair.source), named = pair.mint && toBase58(pair.mint);
  // Lamports sent to a closed address leave a system-owned account without data.
  if (!account || (account.data.length === 0 && account.owner.every((b) => b === 0))) return { source, state: "closed", ...(named ? { mint: named } : {}) };
  const { data } = account, state = data[108];
  if (bytesToHex(account.owner) !== TOKEN_PROGRAM || data.length !== 165 || (state !== 1 && state !== 2) ||
    bytesToHex(data.subarray(32, 64)) !== bytesToHex(pocket)) return { source, state: "not_pocket_account", ...(named ? { mint: named } : {}) };
  const mint = toBase58(data.slice(0, 32)), amount = new DataView(data.buffer, data.byteOffset, data.length).getBigUint64(64, true);
  return { source, mint, amount, state: named && named !== mint ? "other_mint" : state === 2 ? "frozen" : amount > 0n ? "holds_tokens" : "empty" };
}

const REASON: Readonly<Record<SweepSource["state"], string>> = {
  holds_tokens: "still holds tokens",
  frozen: "frozen by the token's issuer",
  closed: "there is no account at this address",
  other_mint: "holds another token than the one named",
  not_pocket_account: "not a token account of this pocket",
  empty: "empty, and home has no account for this token",
};
const describe = (sources: readonly SweepSource[]) => sources.map((s) => `${s.source} (${REASON[s.state]})`).join(", ");

/**
 * The relayer reported the revoke or sweep as confirmed, but the chain did
 * not show its effect in time. Treat it as not done: read `pocketState` and,
 * if the session is still open, revoke again through another relayer or your
 * own transaction (`ownerActionInstructions`). For a sweep, `notSwept` names
 * the accounts that were not empty at the last read.
 */
export class OwnerActionUnconfirmedError extends Error {
  constructor(readonly action: OwnerActionKind, readonly receipt: RelayerReceipt, readonly notSwept: readonly SweepSource[] = []) {
    super(`the relayer reported the ${action} as confirmed, but the chain does not show it` +
      (notSwept.length ? `. Not swept: ${describe(notSwept)}` : ""));
    this.name = "OwnerActionUnconfirmedError";
  }
}

/**
 * The sweep is done, but not for everything it named. What it could move is
 * at home. `notSwept` names every other account with the reason, and
 * `lamportsKept` is SOL that stays in the pocket because it is too little to
 * open a home account that holds none. Doing the same sweep again changes
 * nothing: show the user what is left and why.
 */
export class SweepIncompleteError extends Error {
  constructor(readonly receipt: RelayerReceipt, readonly notSwept: readonly SweepSource[], readonly lamportsKept = 0n) {
    super("the sweep is done, except for: " + [describe(notSwept),
      lamportsKept > 0n ? `${lamportsKept} lamports of SOL (too little to open an empty home)` : ""].filter(Boolean).join(", "));
    this.name = "SweepIncompleteError";
  }
}

/**
 * The named accounts a finished sweep left behind, judged by reading each
 * one before and after. An account that is gone was swept if it was there
 * before, or if the receipt says where it went: a retry after a lost reply
 * finds it gone already. Otherwise nothing was ever at that address.
 */
export function unsweptSources(before: readonly SweepSource[], after: readonly SweepSource[], receipt?: Pick<RelayerReceipt, "tokenPairs">): SweepSource[] {
  const earlier = new Map(before.map((s) => [s.source, s.state])), told = new Map(receipt?.tokenPairs?.map((p) => [p.source, p]));
  return after.filter(({ source, state }) => {
    if (state === "closed") return !told.get(source)?.destination && ["closed", "not_pocket_account", undefined].includes(earlier.get(source));
    return state !== "empty" || told.get(source)?.skipped === "empty";
  });
}
