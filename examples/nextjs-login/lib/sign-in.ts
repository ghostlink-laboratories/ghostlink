/**
 * The two server steps of "Continue with GhostLink", without Next.js types
 * so the route handlers, the tests and the local end-to-end check share them.
 *
 *   1. issueChallenge: a single-use 32-byte nonce for one sign-in attempt.
 *   2. verifySignIn: check that the session key the browser announced signed
 *      that nonce, use the nonce up, and check the proof is valid, bound to
 *      THIS site's origin and to that session key, and built on roots your
 *      indexer knows. Only then create a session.
 *
 * Every trusted input comes from this server's configuration: the expected
 * origin, the indexer (roots) and the RPC (current slot). The browser
 * supplies only the proof, its public signals, the session key, the expiry
 * and the signature, and the server checks each of them.
 */
import { bytesToHex, requestJson, slotsAgo, slotsToDuration } from "@ghostlink/common";
import { appIdToBase58, parseHandoffSignIn } from "@ghostlink/sdk";
import { holdingsClaim, verifyLogin, verifyLoginChallenge, type VerifyLoginErrorCode } from "@ghostlink/verify";
import type { SiteConfig } from "./config";
import { BusyError, type SignInStore } from "./store";

export type SignInResult =
  | { ok: true; sessionId: string; appId: string; maxAgeSeconds: number }
  | { ok: false; status: number; code: VerifyLoginErrorCode | "cross_origin" | "malformed_request" | "unknown_challenge" | "bad_signature" | "rpc_unavailable" | "busy" };

/** Refuse requests a browser sent from another site (login CSRF). Browsers always send Origin on POST. */
export function sameOrigin(originHeader: string | null, config: SiteConfig): boolean {
  return originHeader === config.siteOrigin;
}

export function issueChallenge(store: SignInStore): { challengeId: string; nonce: string } {
  const { challengeId, nonce } = store.issue();
  return { challengeId, nonce: bytesToHex(nonce) };
}

/** The request's text, reading no more than `maxBytes` of it; null when it is longer. */
export async function readBody(request: Request, maxBytes: number): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) return null;
  if (!request.body) return "";
  const reader = request.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new TextDecoder().decode(Buffer.concat(chunks));
    size += value.length;
    // A request can come without a length, or with a false one.
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

/** The chain's current slot from your own RPC; never from the client. */
export async function rpcSlot(rpc: string, fetchFn: typeof fetch = fetch): Promise<bigint> {
  // Gives up after 10 seconds.
  const { ok, body } = await requestJson(fetchFn, rpc, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [{ commitment: "confirmed" }] }) });
  const slot = (body as { result?: unknown } | null)?.result;
  if (!ok || typeof slot !== "number" || !Number.isSafeInteger(slot) || slot < 0) throw new Error("RPC getSlot failed");
  return BigInt(slot);
}

const MAX_SESSION_SECONDS = 3_600;

export async function verifySignIn(params: {
  body: unknown;
  config: SiteConfig;
  store: SignInStore;
  currentSlot?: () => Promise<bigint>;
  fetchFn?: typeof fetch;
}): Promise<SignInResult> {
  const { body, config, store } = params;
  const challengeId = (body as { challengeId?: unknown } | null)?.challengeId;
  const signIn = parseHandoffSignIn(body);
  if (typeof challengeId !== "string" || !signIn) return { ok: false, status: 400, code: "malformed_request" };
  const nonce = store.nonce(challengeId);
  if (!nonce) return { ok: false, status: 400, code: "unknown_challenge" };
  // The proof is public; only the holder of its session key can sign this server's fresh nonce.
  if (!verifyLoginChallenge({ key32: signIn.key32, nonce, signature: signIn.signature })) {
    return { ok: false, status: 401, code: "bad_signature" };
  }
  // Used up before anything waits, whatever happens next: a signed nonce is good for one attempt.
  try {
    if (!store.use(challengeId)) return { ok: false, status: 400, code: "unknown_challenge" };
  } catch (e) {
    return busy(e);
  }

  let currentSlot: bigint;
  try {
    currentSlot = await (params.currentSlot ?? (() => rpcSlot(config.rpc, params.fetchFn)))();
  } catch {
    return { ok: false, status: 503, code: "rpc_unavailable" };
  }
  const gate = config.gate;
  const result = await verifyLogin({
    proof: signIn.proof,
    publicSignals: signIn.publicSignals,
    expectedDomain: config.siteOrigin,
    roots: config.indexer,
    ...(config.deployment ? { deployment: config.deployment } : {}),
    ...(config.verificationKey ? { verificationKey: config.verificationKey } : {}),
    requests: { retryForMs: 3_000 }, // an indexer answers 503 for a moment while it checks its history; someone is waiting for this
    ...(params.fetchFn ? { fetchFn: params.fetchFn } : {}),
    expect: {
      session: { key32: signIn.key32, expirySlot: signIn.expirySlot, currentSlot, maxSessionSlots: config.maxSessionSlots },
      ...(gate ? {
        holdsAtLeast: holdingsClaim(gate.mint, gate.threshold),
        minSlot: slotsAgo(currentSlot, gate.windowSlots),
      } : {}),
    },
  });
  if (!result.ok) {
    const status = ["server_configuration", "roots_unavailable", "invalid_expectation"].includes(result.code) ? 503 : 401;
    return { ok: false, status, code: result.code };
  }
  // The estimate is shorter than a real slot, so the cookie never outlives the proof's session key.
  const maxAgeSeconds = Math.max(1, Math.min(MAX_SESSION_SECONDS, Math.floor(slotsToDuration(signIn.expirySlot - currentSlot) / 1000)));
  const appId = appIdToBase58(result.appId);
  try {
    const sessionId = store.createSession({
      appId,
      ...(gate ? { gate: { mint: gate.mint, threshold: gate.threshold.toString() } } : {}),
      expiresAt: Date.now() + maxAgeSeconds * 1000,
    });
    return { ok: true, sessionId, appId, maxAgeSeconds };
  } catch (e) {
    return busy(e);
  }
}

function busy(e: unknown): SignInResult {
  if (e instanceof BusyError) return { ok: false, status: 503, code: "busy" };
  throw e;
}

