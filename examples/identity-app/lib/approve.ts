/**
 * What happens when the user approves a site's sign-in request: gather the
 * witness, prove for the requesting origin on this device, answer. The
 * same function the consent screen calls is what scripts/handoff-e2e.ts in
 * the starter site drives against a local validator.
 *
 * Only `request.approve` sends anything to the site, and it sends the proof,
 * its public signals and the expiry. The identity, the wallet address and
 * the witness stay here.
 */
import {
  IndexerRequestError, WitnessPendingError,
  type DerivedIdentity, type GhostLink, type HandoffFailureCode, type HandoffLoginRequest, type SnapshotParams,
} from "@ghostlink/sdk";
import { RequestTimeoutError, bytesToHex, pk } from "@ghostlink/common";

/** The mint ID census snapshots of native SOL use. */
export const NATIVE_MINT = "So11111111111111111111111111111111111111112";

/** Where this browser keeps the tokens sites asked the user to prove, so the home page can suggest them. */
export const ASKED_MINTS = "identity-app:asked-mints";

export interface ApproveParams {
  client: GhostLink;
  identity: DerivedIdentity;
  wallet: Uint8Array;
  request: HandoffLoginRequest;
  /** The longest session this app grants; a request for more gets this. */
  maxSessionSlots: bigint;
  /** Wait for a registration or snapshot that is not provable yet, instead of failing. */
  wait?: { timeoutMs: number; pollMs?: number; signal?: AbortSignal };
  onStep?: (step: "witness" | "proving" | "sending") => void;
}

/** Proves the request for `request.origin` and sends it there. Resolves with the user's ID for that site (base58). */
export async function approveLogin(params: ApproveParams): Promise<string> {
  const { client, identity, wallet, request } = params;
  params.onStep?.("witness");
  const witness = await client.witness({ identity, wallet, mint: request.claim?.mint, wait: params.wait });
  const currentSlot = await client.currentSlot();
  const slots = request.sessionSlots < params.maxSessionSlots ? request.sessionSlots : params.maxSessionSlots;
  params.onStep?.("proving");
  const authorization = await client.forOrigin(request.origin).authorizeLogin({
    identity, witness, claim: request.claim, currentSlot, session: request.session, expirySlot: currentSlot + slots,
  });
  params.onStep?.("sending");
  request.approve({ proof: authorization.proof, expirySlot: authorization.expirySlot });
  return authorization.appIdBase58;
}

/** The snapshot that would satisfy a claim on `mint`: native SOL is the wallet itself. */
export function snapshotFor(wallet: Uint8Array, mint: Uint8Array): SnapshotParams {
  return bytesToHex(mint) === bytesToHex(pk(NATIVE_MINT)) ? { wallet, holding: wallet } : { wallet, mint };
}

export interface Failure {
  /** All the site receives if the user gives up: "not completed", or "a service was down". Never why. */
  code: HandoffFailureCode;
  /** What the user reads in this window. It may describe their wallet, so it never leaves it. */
  message: string;
  canSnapshot: boolean;
}

/** A failure as the user should read it, and the little the site is told about it. */
export function explainFailure(error: unknown): Failure {
  const text = error instanceof Error ? error.message : String(error);
  const userSide = (message: string, canSnapshot = false): Failure => ({ code: "not_completed", message, canSnapshot });
  if (error instanceof WitnessPendingError) {
    return userSide("Your registration or snapshot is recorded but cannot be proved yet. That takes up to a minute after it confirms. Try again shortly.");
  }
  if (error instanceof IndexerRequestError && error.status === 404) {
    return error.path.startsWith("/census")
      ? userSide("There is no snapshot of this token for your wallet yet.", true)
      : userSide("No registration was found for this wallet. If you registered a moment ago, try again in a minute. If not, register on this app's home page first.");
  }
  if (/does not satisfy the holdings claim/.test(text)) {
    return userSide("Your latest snapshot of this token is too old or below what the site asks for.", true);
  }
  if (/registered with a different identity/.test(text)) {
    return userSide("This wallet is registered with a different identity (another identity domain, cluster or second factor).");
  }
  if (error instanceof IndexerRequestError || error instanceof RequestTimeoutError || error instanceof TypeError || /HTTP (429|5\d\d)|fetch|network/i.test(text)) {
    return { code: "unavailable", canSnapshot: false, message: "A service this app needs did not answer. Try again in a moment." };
  }
  return userSide(`Something went wrong: ${text}`);
}
