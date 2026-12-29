/**
 * "Give this site a budget", server side. The user approves an app pocket in
 * their identity app: an account on chain that this site's session key can
 * trade from, within rules the program enforces.
 *
 *   1. newBudgetKey: this server makes the key pair and keeps the private half.
 *   2. The page asks for the approval with the public half.
 *   3. openBudget: check the approval against this server's own key, its own
 *      origin, the signed-in user and the chain, open the pocket through the
 *      relayer, and read back what the chain now says.
 *
 * What the browser posts is only ever checked, never believed: the key comes
 * from this server's store, the rules and the home of a pocket that exists
 * from the chain, and those of a new one must be within this site's proposal.
 */
import { bytes32ToField, bytesToHex, pk, pocketPda, sessionDeployment, slotsToDuration, toBase58, type Policy } from "@ghostlink/common";
import { GhostLink, RelayerClient, RelayerOperationExpiredError, RelayerOperationFailedError, RelayerRequestError, appIdToBase58, jsonRpcChainReader,
  parseHandoffPocket, pocketPolicyWithin, prepareRelayerOperation, type PocketState } from "@ghostlink/sdk";
import { verifyLogin, type VerifyLoginErrorCode } from "@ghostlink/verify";
import { budgetConfig, siteConfig, type BudgetConfig, type SiteConfig } from "./config";
import { BudgetKeys } from "./budget-keys";
import { sameOrigin } from "./sign-in";
import { sessionCookieId, store } from "./store";

/** How long one request waits for the relayer. The page can ask again: the same approval reconciles the same transaction. */
const OPEN_TIMEOUT_MS = 45_000;

export interface Budget {
  /** `none`: no pocket yet. `ended`: its session was ended or ran out. `lost`: a session runs, with a key this server does not hold. */
  state: "none" | "ended" | "lost" | "open";
  /** How long a slot takes on this chain right now, in milliseconds, to say session lengths in hours. */
  slotMs: number;
  /** The pocket's address. The rest is what the chain says about it, once it exists. */
  address: string;
  pocket?: { home: string; policy: Policy; sessionKey: Uint8Array; sessionExpirySlot: bigint; endsInMs: number };
}

export interface BudgetContext { config: SiteConfig; budget: BudgetConfig; keys: BudgetKeys; appId: string }

/** Who is asking, for the budget routes: the switch, the origin and the sign-in, in that order. */
export function budgetRequest(request: Request): BudgetContext | Response {
  const budget = budgetConfig();
  if (!budget) return Response.json({ code: "not_found" }, { status: 404 });
  const config = siteConfig();
  if (!sameOrigin(request.headers.get("origin"), config)) return Response.json({ code: "cross_origin" }, { status: 403 });
  const session = store().session(sessionCookieId(request.headers.get("cookie")));
  if (!session) return Response.json({ code: "signed_out" }, { status: 401 });
  return { config, budget, keys: new BudgetKeys(budget.keyDir, budget.keySecret), appId: session.appId };
}

function chainClient({ config, budget }: BudgetContext): Promise<GhostLink> {
  return GhostLink.init({
    cluster: config.deployment?.cluster ?? "localnet",
    ...(config.deployment ? { deployment: config.deployment } : {}),
    indexer: config.indexer,
    relayer: budget.relayer,
    chain: jsonRpcChainReader(config.rpc),
    origin: config.siteOrigin,
  });
}

const pocketAddress = (client: GhostLink, appId: string): Uint8Array =>
  pocketPda(bytes32ToField(pk(appId)), pk(client.deployment.pocketProgram)).address;

/** The Ed25519 key of a pocket's session, as this server names its keys. */
const liveKey = (state: PocketState): Uint8Array => state.sessionKey.slice(0, 32);

async function describe(client: GhostLink, keys: BudgetKeys, appId: string, state: PocketState | null): Promise<Budget> {
  const address = toBase58(pocketAddress(client, appId)), slotMs = await client.slotLengthMs();
  if (!state) return { state: "none", slotMs, address };
  const slot = await client.currentSlot(), left = state.sessionExpirySlot > slot ? state.sessionExpirySlot - slot : 0n;
  const pocket = { home: toBase58(state.home), policy: state.policy, sessionKey: liveKey(state), sessionExpirySlot: state.sessionExpirySlot,
    endsInMs: slotsToDuration(left, slotMs) };
  return { state: left === 0n ? "ended" : state.sessionKind === 0 && keys.has(appId, pocket.sessionKey) ? "open" : "lost", slotMs, address, pocket };
}

/** What the chain says about this user's pocket at this site. Throws when the RPC does not answer. */
export async function readBudget(context: BudgetContext): Promise<Budget> {
  const client = await chainClient(context);
  return describe(client, context.keys, context.appId, await client.pocketState(pocketAddress(client, context.appId)));
}

export type OpenBudgetCode = VerifyLoginErrorCode | "malformed_request" | "unknown_key" | "rpc_unavailable" | "wrong_rules" | "other_user" |
  "relayer_refused" | "not_opened" | "not_confirmed";
export type OpenBudgetResult = { ok: true; budget: Budget } | { ok: false; status: number; code: OpenBudgetCode };

export async function openBudget(context: BudgetContext, body: unknown): Promise<OpenBudgetResult> {
  const { config, budget, keys, appId } = context;
  const refuse = (status: number, code: OpenBudgetCode): OpenBudgetResult => ({ ok: false, status, code });
  const approval = parseHandoffPocket(body);
  if (!approval) return refuse(400, "malformed_request");
  // Only a key this server made for this user, so an approval of someone else, or for another key, opens nothing here.
  const key32 = keys.find(appId, approval.key32);
  if (!key32) return refuse(400, "unknown_key");

  let client: GhostLink, address: Uint8Array, state: PocketState | null, currentSlot: bigint;
  try {
    client = await chainClient(context);
    address = pocketAddress(client, appId);
    state = await client.pocketState(address);
    currentSlot = await client.currentSlot();
  } catch {
    return refuse(503, "rpc_unavailable");
  }
  // This very approval is live already: an earlier answer was lost.
  if (state && isOpenWith(state, key32, approval.expirySlot)) return { ok: true, budget: await describe(client, keys, appId, state) };

  // A pocket that exists has its rules, home and epoch on chain. A new one takes them from the approval, within what this site proposed.
  if (!state && !pocketPolicyWithin(budget.policy, approval.policy)) return refuse(401, "wrong_rules");
  const { home, policy } = state ?? approval, authorizationEpoch = state?.authorizationEpoch ?? 0n;

  const result = await verifyLogin({
    proof: approval.proof,
    publicSignals: approval.publicSignals,
    expectedDomain: config.siteOrigin,
    roots: config.indexer,
    deployment: client.deployment,
    ...(config.verificationKey ? { verificationKey: config.verificationKey } : {}),
    requests: { retryForMs: 3_000 },
    expect: {
      session: { key32, expirySlot: approval.expirySlot, currentSlot, maxSessionSlots: budget.sessionSlots },
      home,
      pocket: { policy, sessionKind: 0, deployment: sessionDeployment(client.deployment), authorizationEpoch },
    },
  });
  if (!result.ok) {
    return refuse(["server_configuration", "roots_unavailable", "invalid_expectation"].includes(result.code) ? 503 : 401, result.code);
  }
  // The person who approved must be the person who is signed in.
  if (appIdToBase58(result.appId) !== appId) return refuse(403, "other_user");

  const authorization = { ...approval.authorization, authorizationEpoch };
  keys.markSent(appId, key32); // from here on the key may go live, whatever answer comes back
  try {
    const pocket = client.pocketFor(authorization, home, policy);
    try {
      await client.openSession(authorization, pocket, { claim: null, timeoutMs: OPEN_TIMEOUT_MS });
    } catch (error) {
      // The relayer proved that the transaction never landed: the same request once more, under a new ID.
      if (!(error instanceof RelayerOperationExpiredError)) throw error;
      await new RelayerClient(budget.relayer).settle(prepareRelayerOperation(error.operation.route, error.operation.request), { timeoutMs: OPEN_TIMEOUT_MS });
    }
  } catch (error) {
    // An earlier try of this opening may still land.
    if (error instanceof RelayerRequestError && error.code === "duplicate_request") return refuse(503, "not_confirmed");
    if (error instanceof RelayerRequestError) return refuse(error.status === 429 || error.status === 503 ? 503 : 502, "relayer_refused");
    if (error instanceof RelayerOperationFailedError) return refuse(502, "not_opened");
    return refuse(503, "not_confirmed");
  }

  // The relayer's word is not the result; the account on chain is. An RPC node can be a moment behind.
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1_000));
    try {
      const after = await client.pocketState(address);
      if (after && isOpenWith(after, key32, approval.expirySlot)) return { ok: true, budget: await describe(client, keys, appId, after) };
    } catch { /* asked again below */ }
  }
  return refuse(503, "not_confirmed");
}

const isOpenWith = (state: PocketState, key32: Uint8Array, expirySlot: bigint) =>
  state.sessionKind === 0 && state.sessionExpirySlot === expirySlot && bytesToHex(liveKey(state)) === bytesToHex(key32);
