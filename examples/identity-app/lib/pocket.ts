/**
 * What happens when a user approves a pocket for a site: look up what is on
 * chain, prove for the requesting origin, look again, answer. The consent
 * screen and scripts/handoff-e2e.ts in the starter site both call this.
 *
 * Only `request.approve` sends anything to the site: the proof, its public
 * signals, the expiry, the home address and the rules. The identity, the
 * wallet address and the witness stay here.
 */
import { SPL_TOKEN_PROGRAM_ID, bytesToHex, policyCanTrade, policyHash, toBase58, type Policy } from "@ghostlink/common";
import type { DerivedIdentity, GhostLink, HandoffFailureCode, HandoffPocketRequest, PocketState } from "@ghostlink/sdk";
import { explainFailure, type ApproveParams, type Failure } from "./approve";
import { LONGEST_SLOT_MS, readDecimals, slotsToText } from "./consent";
import { checkHome } from "./home";
import { lookupPocket, type PocketView } from "./owner";
import { knownToken, mispricedToken, type KnownToken } from "./tokens";

/** A reason to stop, in the user's words, and the little the site may be told about it. */
export class PocketStop extends Error {
  constructor(message: string, readonly code: HandoffFailureCode = "not_completed") {
    super(message);
    this.name = "PocketStop";
  }
}

/**
 * Why this app does not answer a request at all, or null. It looks at the
 * request and this app's settings only, before anything about the user is
 * known, so telling the site `request_refused` says nothing about them.
 */
export function refusedRequest(request: Pick<HandoffPocketRequest, "sessionSlots" | "policy">, limits: { maxSessionSlots: bigint; tokens: readonly KnownToken[] }): string | null {
  if (request.sessionSlots > limits.maxSessionSlots) {
    return `It asked to trade for ${slotsToText(request.sessionSlots)} at a time. This app allows ${slotsToText(limits.maxSessionSlots)} at most.`;
  }
  const token = mispricedToken(request.policy, limits.tokens);
  return token && `Its rules take the price of ${token} from another place than this app knows, so the limits in dollars could be wrong.`;
}

/** A token of the rules, as this app can vouch for it. */
export interface TokenFact {
  /** The mint address, base58. */
  mint: string;
  /** From this app's own list; null for a token it does not know. */
  symbol: string | null;
}

/** What the screen needs to describe a set of rules. */
export interface PocketFacts {
  slotMs: number;
  /** The tokens with a price in these rules. */
  priced: TokenFact[];
}

/**
 * Reads what the rules cannot say about themselves. The program takes a
 * token's decimals from the rules: a wrong number there makes every dollar
 * limit wrong, so each is compared with the token's own account. Throws a
 * `PocketStop` when one differs, and the reader's error when the chain does
 * not answer.
 */
export async function pocketFacts(client: Pick<GhostLink, "config" | "slotLengthMs">, policy: Policy, known: readonly KnownToken[],
  whenWrong: HandoffFailureCode = "request_refused"): Promise<PocketFacts> {
  const chain = client.config.chain;
  if (!chain) throw new PocketStop("This app has no connection to the chain, so it cannot check a pocket.", "unavailable");
  const [slotMs, ...decimals] = await Promise.all([client.slotLengthMs(LONGEST_SLOT_MS),
    ...policy.oracleFeeds.map((feed) => readDecimals(chain, feed.mint, [SPL_TOKEN_PROGRAM_ID]))]); // a pocket can hold no Token-2022
  const priced = policy.oracleFeeds.map((feed, i) => {
    const mint = toBase58(feed.mint);
    if (decimals[i] !== feed.decimals) {
      throw new PocketStop(decimals[i] === null ? `The rules name a token that does not exist on this chain, or that no pocket can hold: ${mint}.`
        : `The rules count the units of token ${mint} wrongly, so the limits in dollars would be wrong.`, whenWrong);
    }
    return { mint, symbol: knownToken(feed.mint, known)?.symbol ?? null };
  });
  return { slotMs, priced };
}

/** What the user has on chain for a site, and what this app can say about its rules. */
export interface FoundPocket {
  view: PocketView;
  /** The rules in force: those on record, or the proposal when there is no pocket yet. */
  policy: Policy;
  /** The longest the site's key may trade after this approval, in slots. */
  sessionSlots: bigint;
  facts: PocketFacts;
}

/** Looks the user's pocket for the requesting site up. Throws a `PocketStop` when no approval could help. */
export async function findPocket(client: GhostLink, identity: DerivedIdentity, request: HandoffPocketRequest, tokens: readonly KnownToken[]): Promise<FoundPocket> {
  const view = await lookupPocket(client, identity, request.origin), { state } = view;
  if (!state) return { view, policy: request.policy, sessionSlots: request.sessionSlots, facts: await pocketFacts(client, request.policy, tokens) };
  const { policy } = state;
  // The site's keys are Ed25519 keys: the pocket refuses their trades above this amount.
  if (!policyCanTrade(policy) || policy.bigActionThresholdUsdE6 === 0n || policy.sessionMaxSlots === 0n) {
    throw new PocketStop("You already have a pocket at this site, and its rules allow this site no trade. Approving would change nothing.");
  }
  const wrong = mispricedToken(policy, tokens);
  if (wrong) throw new PocketStop(`You already have a pocket at this site. Its rules take the price of ${wrong} from another place than this app knows, so this app does not renew it.`);
  const facts = await pocketFacts(client, policy, tokens, "not_completed");
  const sessionSlots = request.sessionSlots < policy.sessionMaxSlots ? request.sessionSlots : policy.sessionMaxSlots;
  // The program takes a new key only if it lasts longer than every earlier one, until a revoke.
  const slot = await client.currentSlot();
  if (slot + sessionSlots <= state.maxSessionExpirySlot) throw new PocketStop(earlierSession(state.maxSessionExpirySlot - slot, facts.slotMs));
  return { view, policy, sessionSlots, facts };
}

const earlierSession = (slotsLeft: bigint, slotMs?: number) =>
  `You approved this site before, and that approval still lasts ${slotsToText(slotsLeft, slotMs)}, longer than the new one would. ` +
  "Wait until then, or end it on this app's home page first and try again.";

/** Everything an approval depends on. When any of it moves, what the user saw is no longer what they would approve. */
const sameState = (a: PocketState | null, b: PocketState | null): boolean => a === null || b === null ? a === b :
  a.authorizationEpoch === b.authorizationEpoch && a.maxSessionExpirySlot === b.maxSessionExpirySlot &&
  bytesToHex(a.home) === bytesToHex(b.home) && bytesToHex(policyHash(a.policy)) === bytesToHex(policyHash(b.policy)) &&
  a.pending?.id === b.pending?.id;

const MOVED = "Your pocket at this site changed while you were deciding, so nothing was sent. Read the request again.";

export interface ApprovePocketParams extends Pick<ApproveParams, "client" | "identity" | "wallet" | "wait" | "onStep"> {
  request: HandoffPocketRequest;
  /** What the user was shown (`findPocket`). */
  found: Pick<FoundPocket, "view" | "sessionSlots">;
  /** For a new pocket: what the user entered, and the warnings about it that they accepted. */
  choice?: { home: string; accepted: readonly string[]; dailyCapUsdE6: bigint };
}

export interface ApprovedPocket {
  /** The user's ID for that site, base58. */
  appId: string;
  /** The pocket's address, base58. */
  pocket: string;
  created: boolean;
}

/**
 * Proves the approval for `request.origin` and sends it there. The chain is
 * read before and after proving, which takes a while: a revoke, a new pocket
 * or a change of its rules in between stops it, and nothing is sent.
 */
export async function approvePocket(params: ApprovePocketParams): Promise<ApprovedPocket> {
  const { client, identity, wallet, request, found, choice } = params;
  params.onStep?.("witness");
  const witness = await client.witness({ identity, wallet, wait: params.wait });
  const { state, address } = await lookupPocket(client, identity, request.origin);
  if (!sameState(state, found.view.state)) throw new PocketStop(MOVED);
  let home: Uint8Array, policy: Policy;
  if (state) {
    ({ home, policy } = state);
  } else {
    if (!choice || !client.config.chain) throw new PocketStop("A new pocket needs a home address.");
    const checked = await checkHome(client.config.chain, choice.home, { pocket: address, sessionKey: request.session.key32, wallet });
    if (!checked.ok) throw new PocketStop(checked.problem);
    if (!checked.warnings.every((warning) => choice.accepted.includes(warning))) throw new PocketStop("Check the home address again: something about it changed.");
    if (choice.dailyCapUsdE6 <= 0n || choice.dailyCapUsdE6 > request.policy.dailyCapUsdE6) throw new PocketStop("The daily limit can only be lowered.");
    home = checked.home;
    policy = { ...request.policy, dailyCapUsdE6: choice.dailyCapUsdE6 };
  }
  const currentSlot = await client.currentSlot(), expirySlot = currentSlot + found.sessionSlots;
  if (state && expirySlot <= state.maxSessionExpirySlot) throw new PocketStop(earlierSession(state.maxSessionExpirySlot - currentSlot));
  const authorizationEpoch = state?.authorizationEpoch ?? 0n;
  params.onStep?.("proving");
  const authorization = await client.forOrigin(request.origin).authorizeSession({
    identity, witness, session: request.session, home, policy, authorizationEpoch, expirySlot,
  });
  if (!sameState((await lookupPocket(client, identity, request.origin)).state, state)) throw new PocketStop(MOVED);
  params.onStep?.("sending");
  request.approve({ proof: authorization.proof, expirySlot, home, policy, authorizationEpoch, created: !state, currentSlot });
  return { appId: authorization.appIdBase58, pocket: address, created: !state };
}

/** Like `explainFailure`, for a pocket: it never offers a snapshot, which no pocket needs. */
export function explainPocketFailure(error: unknown): Failure {
  return error instanceof PocketStop ? { code: error.code, message: error.message, canSnapshot: false } : { ...explainFailure(error), canSnapshot: false };
}
