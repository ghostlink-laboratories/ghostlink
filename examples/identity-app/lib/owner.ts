/**
 * Owner actions on the pocket this identity has at one site: look it up,
 * revoke its session, sweep its funds home. Each proof is made here, for
 * that site's origin, with the owner circuit; the relayer submits it.
 */
import { TIMELOCK_MIN_SLOTS, appId as deriveAppId, domainHash, formatTokenAmount, pk, toBase58, type Policy } from "@ghostlink/common";
import {
  SweepIncompleteError, appIdToBase58, associatedTokenAddress, recoverPockets,
  type DerivedIdentity, type GhostLink, type PendingChange, type PocketState,
} from "@ghostlink/sdk";
import { LONGEST_SLOT_MS, slotsToText } from "./consent";
import { dollars, percent } from "./words";

export interface PocketView {
  origin: string;
  /** The user's ID at that site, base58. */
  appId: string;
  address: string;
  state: PocketState | null;
}

export async function lookupPocket(client: GhostLink, identity: DerivedIdentity, origin: string): Promise<PocketView> {
  const forSite = client.forOrigin(origin);
  const [pocket] = recoverPockets(identity.sField, [forSite.origin()], client.deployment);
  return {
    origin: forSite.origin(),
    appId: appIdToBase58(deriveAppId(identity.sField, domainHash(forSite.origin()))),
    address: toBase58(pocket!.pocketAddress),
    state: await forSite.pocketState(pocket!.pocketAddress),
  };
}

/** Whether a pocket's session is still running, and for how long, in the user's words. */
export async function sessionText(client: Pick<GhostLink, "currentSlot" | "slotLengthMs">, { sessionExpirySlot }: Pick<PocketState, "sessionExpirySlot">): Promise<string> {
  if (sessionExpirySlot === 0n) return "none (ended, or never opened)";
  try {
    const left = sessionExpirySlot - await client.currentSlot();
    return left > 0n ? `running, ends in ${slotsToText(left, await client.slotLengthMs(LONGEST_SLOT_MS))}` : "over (its time ran out)";
  } catch {
    return `runs until slot ${sessionExpirySlot}`; // the clock could not be read
  }
}

export interface OwnerActionParams {
  client: GhostLink;
  identity: DerivedIdentity;
  wallet: Uint8Array;
  origin: string;
}

const newRules = (policy: Policy): string => {
  const day = policy.dailyCapUsdE6, trade = policy.bigActionThresholdUsdE6 < day ? policy.bigActionThresholdUsdE6 : day;
  return `at most ${dollars(day)} in any 24 hours and ${dollars(trade)} in one trade, prices up to ${percent(policy.maxSlippageBps)} worse than the ` +
    `reported one, sessions of ${slotsToText(policy.sessionMaxSlots, LONGEST_SLOT_MS)}, trades in ${policy.oracleFeeds.map((feed) => toBase58(feed.mint)).join(", ")}` +
    `${policy.speculative ? `, and ${dollars(policy.speculative.dailyBuyCapUsdE6)} in any 24 hours for tokens without a price` : ""}`;
};

/** When a staged change can take effect. It waits for a time and for a slot, and both have to pass. */
export function pendingText(pending: Pick<PendingChange, "change" | "executableAt" | "executableFromSlot">): string {
  const what = "home" in pending.change ? `new home ${toBase58(pending.change.home)}` : `new rules (${newRules(pending.change.policy)})`;
  const time = new Date(Number(pending.executableAt) * 1_000).toISOString().slice(0, 16).replace("T", " ");
  return `${what}, not before ${time} UTC (24 hours after it was proposed) and not before slot ${pending.executableFromSlot} ` +
    `(${TIMELOCK_MIN_SLOTS.toLocaleString("en")} slots after it), whichever is later`;
}

/** What a sweep that is done left in the pocket, in the user's words. */
export function sweepText(error: SweepIncompleteError): string {
  const lines = error.notSwept.map(({ source, state, mint }) => state === "closed" || state === "empty"
    ? `This pocket holds no ${mint ?? source}.`
    : state === "frozen" ? `The issuer of ${mint} froze it in account ${source}: only the issuer can release it.`
    : `Account ${source} is not this pocket's account for ${mint}.`);
  if (error.lamportsKept > 0n) lines.push(`${formatTokenAmount(error.lamportsKept, 9)} SOL stays in the pocket: it is too little to open the home address, ` +
    "which holds no SOL. Send some SOL there, then sweep again.");
  const kept = error.lamportsKept > 0n || error.notSwept.some(({ state }) => state !== "closed" && state !== "empty");
  return `${kept ? "Not everything was sent home" : "Funds sent home"}. Confirmed: ${error.receipt.signature ?? ""}. ${lines.join(" ")}`;
}

/** Ends the pocket's session now and invalidates every earlier session authorization. */
export async function revokePocket(params: OwnerActionParams): Promise<string> {
  const { client, identity, wallet, origin } = params;
  const witness = await client.witness({ identity, wallet });
  const forSite = client.forOrigin(origin);
  const receipt = await forSite.submitOwnerAction(await forSite.proveOwnerAction({ identity, witness, action: "revoke" }));
  return receipt.signature ?? "";
}

/** What the pocket screen shows after an owner action. */
export interface OwnerActionResult {
  message: string;
  /** The pocket as the chain has it now; null when it could not be read again. */
  view: PocketView | null;
}

/**
 * Runs an owner action, then reads the pocket again. The confirmation comes
 * back together with the new state, so the screen never replaces one with
 * the other; and a failed second read does not hide an action that is done.
 */
export async function ownerActionThenLook(kind: "revoke" | "sweep", params: OwnerActionParams & { mints: readonly string[] }): Promise<OwnerActionResult> {
  let done: string;
  try {
    const signature = kind === "revoke" ? await revokePocket(params) : await sweepPocket(params);
    done = `${kind === "revoke" ? "Session ended" : "Funds sent home"}. Confirmed: ${signature}.`;
  } catch (error) {
    if (!(error instanceof SweepIncompleteError)) throw error;
    done = sweepText(error); // The sweep is done; say what it could not move.
  }
  try {
    return { message: done, view: await lookupPocket(params.client, params.identity, params.origin) };
  } catch {
    return { message: `${done} The pocket could not be read again; look it up to see its new state.`, view: null };
  }
}

/**
 * Returns the pocket's surplus SOL and the full balance of each named
 * token's pocket account to the home stored on chain. At most two mints
 * per sweep fit a transaction; sweep again for more. Throws
 * `SweepIncompleteError` when a named account could not be swept.
 */
export async function sweepPocket(params: OwnerActionParams & { mints: readonly string[] }): Promise<string> {
  const { client, identity, wallet, origin } = params;
  if (params.mints.length > 2) throw new Error("sweep at most two token mints at a time");
  const witness = await client.witness({ identity, wallet });
  const forSite = client.forOrigin(origin);
  const authorization = await forSite.proveOwnerAction({ identity, witness, action: "sweep" });
  const tokenPairs = params.mints.map((m) => {
    const mint = pk(m);
    if (mint.length !== 32) throw new Error(`not a mint address: ${m}`);
    return { source: associatedTokenAddress(authorization.pocket, mint), mint };
  });
  const receipt = await forSite.submitOwnerAction(authorization, { tokenPairs });
  return receipt.signature ?? "";
}
