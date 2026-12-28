/**
 * Identity handoff: "Continue with GhostLink" on a site that never holds
 * the identity secret.
 *
 * A site opens a separate identity app (another origin, run by whoever
 * operates the deployment's identity origin) in a popup and asks it for a
 * login proof. The identity app learns who is asking only from the
 * browser, as `MessageEvent.origin` of a message sent by its own
 * `window.opener`; it shows that origin to the user, proves for exactly
 * that origin, and posts the answer to exactly that origin. The identity
 * secret, the wallet's signatures and the Merkle witnesses stay in the
 * identity app. The site receives a proof, its public signals and an
 * expiry, bound to a session key the site generated itself: the site keeps
 * the private half and signs its backend's single-use nonce with it.
 *
 * The same window can approve an app pocket: an on-chain account with
 * spending rules that the site's session key may trade from. The site
 * proposes the rules and gives a public key, usually its server's. The user
 * chooses the home address and may lower the daily limit; the proof binds
 * the result. Whoever holds the session key opens the pocket.
 *
 * Protocol version 1. The message table, origin rules and the security
 * argument are in docs/IDENTITY-HANDOFF.md; this module is the reference
 * implementation of both sides. It touches no Node built-in, so it runs in
 * any page; `parseHandoffSignIn` and `parseHandoffPocket` are the only
 * parts a backend needs.
 */
import {
  FIELD_PRIME,
  bytesToHex,
  domainHash,
  fieldToBytes32,
  homeHash,
  hexToBytes,
  loginChallengeDigest,
  parseDeployment,
  pk,
  pocketAuthorizationContext,
  pocketPda,
  policyHash,
  proofToBytes,
  publicSignalsToBytes,
  sessionCommitment,
  sessionDeployment,
  toBase58,
  type DeploymentManifest,
  type Policy,
  type PolicyDto,
  type SnarkjsProof,
} from "@ghostlink/common";
import type { GhostLinkAuthorization } from "./ghostlink.js";
import { provenClaim, type HoldsAtLeastClaim, type ProvenClaim } from "./login.js";
import { canonicalConsentPolicy, policyFromDto, policyToDto } from "./policy.js";
import { SESSION_KIND_ED25519, sessionPublicKey, softwareSession, type SessionPublicKey, type SessionSigner } from "./session.js";

/** The `protocol` field of every handoff message. */
export const HANDOFF_PROTOCOL = "ghostlink-handoff" as const;
/** The protocol version this module speaks; messages of any other version are not answered. */
export const HANDOFF_VERSION = 1 as const;
/** Where the identity app answers requests, unless a site is told otherwise. */
export const HANDOFF_PATH = "/handoff";
/** The longest login session a request may ask for, `@ghostlink/verify`'s default limit: 12 to 15 hours at late-2026 slot times. */
export const HANDOFF_MAX_SESSION_SLOTS = 216_000n;
/** What a request asks for when the site does not say: about half an hour at late-2026 slot times. */
export const HANDOFF_DEFAULT_SESSION_SLOTS = 9_000n;
/**
 * The freshest snapshot a site may insist on, in slots (about half an hour).
 * Snapshots are public and a login proof publishes the oldest slot it
 * accepts, so the people a gated sign-in could be are those who took a
 * snapshot since then. A shorter window could leave only one of them. This
 * is the least, not the advice: with a day (432,000 slots) or more, members
 * rarely need a new public snapshot around the time they sign in.
 */
export const HANDOFF_MIN_CLAIM_AGE_SLOTS = 9_000n;
/** How long a site waits for the user by default: five minutes. */
export const HANDOFF_DEFAULT_TIMEOUT_MS = 300_000;

// ---- origins ---------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The canonical form of an origin both sides accept, or null: exactly
 * `scheme://host[:port]` as browsers serialize `location.origin` and
 * `MessageEvent.origin`, with https, or http on a loopback host (local
 * development). Opaque origins ("null"), paths, credentials, trailing
 * slashes and other schemes are refused, so a proof is never made for a
 * string that a browser would not report as some page's origin.
 */
export function handoffOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.origin !== value) return null;
  if (url.protocol === "https:") return value;
  if (url.protocol === "http:" && (LOOPBACK_HOSTS.has(url.hostname) || url.hostname.endsWith(".localhost"))) return value;
  return null;
}

function requireOrigin(value: unknown, what: string): string {
  const origin = handoffOrigin(value);
  if (!origin) {
    throw new HandoffError("invalid_request", `${what} must be an exact origin such as https://id.example.com ` +
      "(https, or http on localhost for development; no path or trailing slash)");
  }
  return origin;
}

// ---- wire messages -----------------------------------------------------------

/** What a site may ask the identity app to prove besides membership: a holdings claim. */
export interface HandoffClaim {
  /** The token mint, as a base58 address or 32 bytes. */
  mint: string | Uint8Array;
  /** At least this many base units; 1 or more. */
  threshold: bigint;
  /** The census snapshot may be at most this many slots old when the proof is made; at least `HANDOFF_MIN_CLAIM_AGE_SLOTS`. */
  maxAgeSlots: bigint;
}

/** What a site can ask for. */
export type HandoffRequestKind = "login" | "pocket";

/** Identity app to site, before anything else: "I am loaded; send your request". Says nothing about the user. */
export interface HandoffReadyMessage {
  protocol: typeof HANDOFF_PROTOCOL;
  version: number;
  type: "ready";
  /** The requests this app answers. Absent, it answers logins only. */
  accepts?: HandoffRequestKind[];
}

/** Site to identity app. Only public values: the session's public key, a lifetime and an optional claim. */
export interface HandoffRequestMessage {
  protocol: typeof HANDOFF_PROTOCOL;
  version: typeof HANDOFF_VERSION;
  type: "login-request";
  /** 32 random bytes as lowercase hex; every answer repeats it. */
  id: string;
  request: {
    /** The site's Ed25519 session public key, 32 bytes as lowercase hex. */
    sessionKeyHex: string;
    /** Requested session lifetime in slots, decimal, 1 to `HANDOFF_MAX_SESSION_SLOTS`. */
    sessionSlots: string;
    /** Optional holdings claim, every number as a decimal string. The identity app refuses a zero threshold or a too short age. */
    claim?: { mint: string; threshold: string; maxAgeSlots: string };
  };
}

/** The Groth16 proof JSON `@ghostlink/verify` checks (snarkjs's format). */
export interface Groth16ProofJson {
  pi_a: string[];
  pi_b: string[][];
  pi_c: string[];
  protocol: "groth16";
  curve: "bn128";
}

/** Identity app to site, after the user approved. */
export interface HandoffResultMessage {
  protocol: typeof HANDOFF_PROTOCOL;
  version: typeof HANDOFF_VERSION;
  type: "login-result";
  id: string;
  result: {
    proof: Groth16ProofJson;
    /** The 12 login public signals, canonical decimal strings in circuit order. */
    publicSignals: string[];
    /** The slot the session key expires at, decimal. The proof binds it with the key. */
    expirySlot: string;
  };
}

/**
 * Site to identity app: "may this public key spend from a pocket under
 * these rules?" It has no field for a home address, a wallet, an origin or
 * an existing pocket: the user, the browser and the chain supply those.
 */
export interface HandoffPocketRequestMessage {
  protocol: typeof HANDOFF_PROTOCOL;
  version: typeof HANDOFF_VERSION;
  type: "pocket-request";
  /** 32 random bytes as lowercase hex; every answer repeats it. */
  id: string;
  request: {
    /** The Ed25519 public key that will sign trades, 32 bytes as lowercase hex. For a bot, its server's. */
    sessionKeyHex: string;
    /** Requested session lifetime in slots, decimal, 1 to `policy.sessionMaxSlots`. */
    sessionSlots: string;
    /** The proposed rules. Not used when the user already has a pocket for this site. */
    policy: PolicyDto;
  };
}

/** Identity app to site, after the user approved a pocket. */
export interface HandoffPocketResultMessage {
  protocol: typeof HANDOFF_PROTOCOL;
  version: typeof HANDOFF_VERSION;
  type: "pocket-result";
  id: string;
  result: {
    proof: Groth16ProofJson;
    /** The 12 public signals, canonical decimal strings in circuit order. */
    publicSignals: string[];
    /** The slot the session key expires at, decimal. */
    expirySlot: string;
    /** The address every withdrawal goes to, base58. The user chose it. */
    home: string;
    /** The rules the proof binds: the proposal, perhaps with a lower daily limit, or those of the existing pocket. */
    policy: PolicyDto;
    /** The pocket's revocation epoch the proof binds, decimal; 0 for a new pocket. */
    authorizationEpoch: string;
    /** True when the pocket does not exist yet, so opening this session creates it. */
    created: boolean;
  };
}

/** Identity app to site: the user declined a login or a pocket. */
export interface HandoffRefusalMessage {
  protocol: typeof HANDOFF_PROTOCOL;
  version: typeof HANDOFF_VERSION;
  type: "login-refused";
  id: string;
}

/** Identity app to site: a login or a pocket could not be completed. It never says why in terms of the user or their wallet. */
export interface HandoffFailureMessage {
  protocol: typeof HANDOFF_PROTOCOL;
  version: typeof HANDOFF_VERSION;
  type: "login-error";
  id: string;
  code: HandoffFailureCode;
  /** The fixed sentence for `code` (`HANDOFF_FAILURE_TEXT` or `HANDOFF_POCKET_FAILURE_TEXT`). Receivers use the code, not this text. */
  message: string;
}

/**
 * All a site learns when a request fails:
 * - `not_completed`: the user could not finish. The site is not told why: whether a wallet is
 *   registered, was registered a moment ago or holds enough of a token is the user's to tell.
 * - `unavailable`: a service the identity app needs did not answer; trying again later can work.
 * - `request_refused`: the site asked for something no identity app should answer (a holdings claim
 *   with a zero threshold or a snapshot age below `HANDOFF_MIN_CLAIM_AGE_SLOTS`; pocket rules that are
 *   malformed, outside the program's limits or could never trade), or that this one does not allow. It
 *   depends on the request alone, never on who the user is or what they have.
 */
export type HandoffFailureCode = "not_completed" | "unavailable" | "request_refused";

/** The one sentence per failure code that a site receives and may show. */
export const HANDOFF_FAILURE_TEXT: Readonly<Record<HandoffFailureCode, string>> = Object.freeze({
  not_completed: "The sign-in was not completed. The sign-in window told you why.",
  unavailable: "The sign-in service is not available right now. Please try again later.",
  request_refused: "The sign-in service does not accept this request: a token gate needs a threshold above zero and " +
    `a snapshot age of at least ${HANDOFF_MIN_CLAIM_AGE_SLOTS} slots.`,
});

/** The same for a pocket request. */
export const HANDOFF_POCKET_FAILURE_TEXT: Readonly<Record<HandoffFailureCode, string>> = Object.freeze({
  not_completed: "The approval was not completed. The approval window told you why.",
  unavailable: "The approval service is not available right now. Please try again later.",
  request_refused: "The approval service does not accept this request: the proposed rules are not valid or could never trade, " +
    "or the session is longer than it allows.",
});

/** A code from the wire. Anything unknown, such as an older identity app's more detailed code, is "not completed". */
function failureCode(value: unknown): HandoffFailureCode {
  return typeof value === "string" && Object.hasOwn(HANDOFF_FAILURE_TEXT, value) ? value as HandoffFailureCode : "not_completed";
}

export type HandoffMessage = HandoffReadyMessage | HandoffRequestMessage | HandoffResultMessage |
  HandoffPocketRequestMessage | HandoffPocketResultMessage | HandoffRefusalMessage | HandoffFailureMessage;

// ---- errors ------------------------------------------------------------------

/**
 * How a handoff ended without a result. Each is a distinct outcome:
 * - `popup_blocked`: the browser did not open the window (call `requestLogin` or `requestPocket` directly in a click handler).
 * - `closed`: the user closed the window before answering.
 * - `refused`: the user declined in the identity app.
 * - `failed`: the identity app could not complete the request; `identityCode` is its `HandoffFailureCode`.
 *   Without an `identityCode`, `requestPocket` could not read the current slot to check the answer.
 * - `timeout`: no answer within `timeoutMs`.
 * - `aborted`: the caller's `AbortSignal` fired.
 * - `unsupported_version`: the identity app speaks another protocol version.
 * - `unsupported_request`: the identity app does not answer this kind of request (an older one knows only logins).
 * - `invalid_response`: the identity app answered this request with a proof that is not for this
 *   site, this session key, the requested claim or acceptable pocket rules. Do not retry against that
 *   identity app. For a pocket, first check that both of you use the same deployment.
 * - `invalid_request`: the options were refused before anything was opened.
 */
export type HandoffErrorCode = "popup_blocked" | "closed" | "refused" | "failed" | "timeout" | "aborted" |
  "unsupported_version" | "unsupported_request" | "invalid_response" | "invalid_request";

export class HandoffError extends Error {
  constructor(readonly code: HandoffErrorCode, message: string, readonly identityCode?: HandoffFailureCode) {
    super(message);
    this.name = "HandoffError";
  }
}

// ---- validation shared by both sides ---------------------------------------

const DECIMAL = /^(0|[1-9][0-9]*)$/;
const MAX_U64 = (1n << 64n) - 1n;
const HEX64 = /^[0-9a-f]{64}$/;
const ZERO_HOME = new Uint8Array(32);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function u64(value: unknown): bigint | null {
  if (typeof value !== "string" || value.length > 20 || !DECIMAL.test(value)) return null;
  const v = BigInt(value);
  return v <= MAX_U64 ? v : null;
}

function field(value: unknown): bigint | null {
  if (typeof value !== "string" || value.length > 77 || !DECIMAL.test(value)) return null;
  const v = BigInt(value);
  return v < FIELD_PRIME ? v : null;
}

function base58Key(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) return null;
  try {
    const bytes = pk(value);
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}

function envelope(data: unknown): Record<string, unknown> | null {
  return isRecord(data) && data.protocol === HANDOFF_PROTOCOL && typeof data.type === "string" ? data : null;
}

function copyProof(value: unknown): Groth16ProofJson | null {
  if (!isRecord(value) || value.protocol !== "groth16" || value.curve !== "bn128") return null;
  const triple = (v: unknown): string[] | null =>
    Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "string" && x.length <= 78 && DECIMAL.test(x)) ? [...v] as string[] : null;
  const pairs = (v: unknown): string[][] | null => {
    if (!Array.isArray(v) || v.length !== 3) return null;
    const out: string[][] = [];
    for (const pair of v) {
      if (!Array.isArray(pair) || pair.length !== 2 || !pair.every((x) => typeof x === "string" && x.length <= 78 && DECIMAL.test(x))) return null;
      out.push([...pair] as string[]);
    }
    return out;
  };
  const pi_a = triple(value.pi_a), pi_b = pairs(value.pi_b), pi_c = triple(value.pi_c);
  return pi_a && pi_b && pi_c ? { pi_a, pi_b, pi_c, protocol: "groth16", curve: "bn128" } : null;
}

/** An Ed25519 session key as a request carries it, or null when it is not a usable public key. */
function wireSession(value: unknown): SessionPublicKey | null {
  if (typeof value !== "string" || !HEX64.test(value)) return null;
  try { return sessionPublicKey(SESSION_KIND_ED25519, hexToBytes(value)); } catch { return null; }
}

/** A login request the identity app accepted, decoded. */
interface DecodedRequest {
  id: string;
  session: SessionPublicKey;
  sessionSlots: bigint;
  claim?: HoldsAtLeastClaim;
}

/** A decoded request, the id of a well-formed one that must not be answered with a proof, or null for anything else. */
function decodeRequest(data: Record<string, unknown>): DecodedRequest | { refusedId: string } | null {
  if (data.type !== "login-request" || data.version !== HANDOFF_VERSION) return null;
  if (typeof data.id !== "string" || !HEX64.test(data.id) || !isRecord(data.request)) return null;
  const r = data.request;
  const session = wireSession(r.sessionKeyHex);
  if (!session) return null;
  const sessionSlots = u64(r.sessionSlots);
  if (sessionSlots === null || sessionSlots < 1n || sessionSlots > HANDOFF_MAX_SESSION_SLOTS) return null;
  let claim: HoldsAtLeastClaim | undefined;
  if (r.claim !== undefined) {
    if (!isRecord(r.claim)) return null;
    const mint = base58Key(r.claim.mint), threshold = u64(r.claim.threshold), maxAgeSlots = u64(r.claim.maxAgeSlots);
    if (!mint || threshold === null || maxAgeSlots === null) return null;
    if (threshold === 0n || maxAgeSlots < HANDOFF_MIN_CLAIM_AGE_SLOTS) return { refusedId: data.id };
    claim = { kind: "holdsAtLeast", mint, threshold, maxAgeSlots };
  }
  return { id: data.id, session, sessionSlots, ...(claim ? { claim } : {}) };
}

/** A pocket request the identity app accepted, decoded. */
interface DecodedPocketRequest {
  id: string;
  session: SessionPublicKey;
  sessionSlots: bigint;
  policy: PolicyDto;
}

/**
 * The canonical form of rules a site may propose. Throws for anything
 * malformed, outside the program's limits or unable to trade. A field this
 * version does not know is refused too: the user could not be shown it.
 */
function proposedPolicy(raw: unknown): PolicyDto {
  const policy = canonicalConsentPolicy(raw);
  // The pocket refuses any trade above this value unless a passkey signed it, and the handoff binds no passkeys.
  if (policy.bigActionThresholdUsdE6 === "0") {
    throw new Error("this policy could never trade: bigActionThresholdUsdE6 is zero, the most one trade signed by an Ed25519 key may spend");
  }
  return policy;
}

/**
 * A decoded pocket request, the id of one that must be refused, or null for
 * anything that is not a pocket request. Fields the protocol does not name
 * (a home address, a wallet, an origin) are never read.
 */
function decodePocketRequest(data: Record<string, unknown>): DecodedPocketRequest | { refusedId: string } | null {
  if (data.type !== "pocket-request" || data.version !== HANDOFF_VERSION) return null;
  if (typeof data.id !== "string" || !HEX64.test(data.id)) return null;
  const refused = { refusedId: data.id };
  if (!isRecord(data.request)) return refused;
  const session = wireSession(data.request.sessionKeyHex), sessionSlots = u64(data.request.sessionSlots);
  if (!session || sessionSlots === null || sessionSlots < 1n) return refused;
  let policy: PolicyDto;
  try { policy = proposedPolicy(data.request.policy); } catch { return refused; }
  if (sessionSlots > BigInt(policy.sessionMaxSlots)) return refused;
  return { id: data.id, session, sessionSlots, policy };
}

/** What a site expects a result to prove. */
interface Expectation {
  origin: string;
  key32: Uint8Array;
  claim?: { mint: Uint8Array; threshold: bigint };
}

interface CheckedProof { ok: true; proof: Groth16ProofJson; publicSignals: string[]; signals: bigint[]; expirySlot: bigint }
interface Rejected { ok: false; reason: string }

/** What every result must be: a well-formed proof for this origin, bound to this session key and the expiry it names. */
function checkProof(body: unknown, origin: string, key32: Uint8Array): CheckedProof | Rejected {
  if (!isRecord(body)) return { ok: false, reason: "result is not an object" };
  const proof = copyProof(body.proof);
  if (!proof) return { ok: false, reason: "proof is not a Groth16 proof object" };
  const raw = body.publicSignals;
  if (!Array.isArray(raw) || raw.length !== 12) return { ok: false, reason: "expected 12 public signals" };
  const signals: bigint[] = [];
  for (const s of raw) {
    const v = field(s);
    if (v === null) return { ok: false, reason: "public signals are not canonical field elements" };
    signals.push(v);
  }
  const expirySlot = u64(body.expirySlot);
  if (expirySlot === null) return { ok: false, reason: "expiry slot is not a u64" };
  if (signals[2] !== domainHash(origin)) return { ok: false, reason: "proof is bound to another origin" };
  if (signals[8] !== sessionCommitment(key32, expirySlot)) return { ok: false, reason: "proof is bound to another session key or expiry" };
  return { ok: true, proof, publicSignals: (raw as string[]).slice(), signals, expirySlot };
}

/**
 * Checks a login result against what was asked. Returns the decoded result,
 * or a reason. Both sides run it: the identity app before posting (so a bug
 * cannot send a proof for the wrong site), the site before accepting.
 */
function checkResult(body: unknown, want: Expectation):
  { ok: true; proof: Groth16ProofJson; publicSignals: string[]; expirySlot: bigint; claim: ProvenClaim | null } | Rejected {
  const checked = checkProof(body, want.origin, want.key32);
  if (!checked.ok) return checked;
  const { proof, publicSignals, signals, expirySlot } = checked;
  // A login proof publishes home_hash; it must be the zero home, never the wallet.
  if (signals[9] !== homeHash(ZERO_HOME)) return { ok: false, reason: "login proof binds a home address" };
  if (signals[11] !== 0n) return { ok: false, reason: "proof is a pocket authorization, not a login" };
  const claim = provenClaim(publicSignals);
  if (want.claim) {
    if (!claim) return { ok: false, reason: "proof makes no holdings claim" };
    if (bytesToHex(claim.mint) !== bytesToHex(want.claim.mint) || claim.threshold < want.claim.threshold) {
      return { ok: false, reason: "proof claims another mint or a lower threshold" };
    }
  } else if (claim) {
    return { ok: false, reason: "proof makes a holdings claim the site did not ask for" };
  }
  return { ok: true, proof, publicSignals, expirySlot, claim };
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

/**
 * True when `approved` is what `proposed` asked for, or the same with a
 * lower daily limit: the only thing a user may change. A site's server uses
 * it for a new pocket (`created`), whose rules nothing on chain confirms yet.
 */
export function pocketPolicyWithin(proposed: Policy, approved: Policy): boolean {
  return approved.dailyCapUsdE6 > 0n && approved.dailyCapUsdE6 <= proposed.dailyCapUsdE6 &&
    sameBytes(policyHash({ ...approved, dailyCapUsdE6: proposed.dailyCapUsdE6 }), policyHash(proposed));
}

/** The fields a pocket result adds to a login result. */
interface PocketFields { home: Uint8Array; policy: Policy; authorizationEpoch: bigint; created: boolean }

function pocketFields(body: Record<string, unknown>): PocketFields | null {
  const home = base58Key(body.home), authorizationEpoch = u64(body.authorizationEpoch);
  if (!home || authorizationEpoch === null || typeof body.created !== "boolean") return null;
  try {
    return { home, policy: policyFromDto(canonicalConsentPolicy(body.policy)), authorizationEpoch, created: body.created };
  } catch {
    return null;
  }
}

/** The authorization a pocket is opened with, rebuilt from its public parts; null when the proof's numbers do not fit. */
function pocketAuthorization(proof: Groth16ProofJson, publicSignals: string[], signer: SessionPublicKey, expirySlot: bigint,
  authorizationEpoch: bigint): GhostLinkAuthorization | null {
  const appId = BigInt(publicSignals[3]!);
  try {
    return { appId, appIdBase58: toBase58(fieldToBytes32(appId)), signer, expirySlot, authorizationEpoch,
      proof: { appId, snarkjsProof: proof, proof: proofToBytes(proof as unknown as SnarkjsProof), publicSignals,
        publicInputBytes: publicSignalsToBytes(publicSignals) } };
  } catch {
    return null;
  }
}

interface PocketExpectation {
  origin: string;
  session: SessionPublicKey;
  sessionSlots: bigint;
  policy: PolicyDto;
  deployment: Readonly<DeploymentManifest>;
  /** The current slot, and how many slots older than the prover's it may be. */
  clock?: { slot: bigint; slack: bigint };
}

/** The address a pocket has under `deployment`, for the app ID a proof names. */
const pocketAddress = (appId: bigint, deployment: DeploymentManifest) => pocketPda(appId, pk(deployment.pocketProgram)).address;

/**
 * `checkResult` for pockets, run by both sides too: the proof binds the
 * home, rules, deployment and epoch the result names, the rules are the
 * proposal (or lower daily limit) unless the pocket exists already, and the
 * session is no longer than asked.
 */
function checkPocketResult(body: unknown, want: PocketExpectation):
  { ok: true; authorization: GhostLinkAuthorization; pocket: PocketFields } | Rejected {
  const checked = checkProof(body, want.origin, want.session.key32);
  if (!checked.ok) return checked;
  const { proof, publicSignals, signals, expirySlot } = checked;
  const pocket = pocketFields(body as Record<string, unknown>);
  if (!pocket) return { ok: false, reason: "result does not name a home address, valid rules and an epoch" };
  const { home, policy, authorizationEpoch, created } = pocket;
  if (signals[10] !== 0n) return { ok: false, reason: "proof makes a holdings claim the site did not ask for" };
  if (signals[9] !== homeHash(home)) return { ok: false, reason: "proof is bound to another home address" };
  // Money sent to any of these could not be withdrawn by the user.
  if (sameBytes(home, ZERO_HOME) || sameBytes(home, want.session.key32) || sameBytes(home, pocketAddress(signals[3]!, want.deployment))) {
    return { ok: false, reason: "home is empty, the session key or the pocket itself" };
  }
  if (signals[11] !== pocketAuthorizationContext(policy, SESSION_KIND_ED25519, sessionDeployment(want.deployment), authorizationEpoch)) {
    return { ok: false, reason: "proof authorizes other rules, another deployment or another epoch than the result names" };
  }
  if (created) {
    if (authorizationEpoch !== 0n) return { ok: false, reason: "a pocket that does not exist yet has epoch 0" };
    if (!pocketPolicyWithin(policyFromDto(want.policy), policy)) return { ok: false, reason: "rules are not the proposed ones" };
  }
  if (want.clock) {
    const { slot, slack } = want.clock, longest = want.sessionSlots < policy.sessionMaxSlots ? want.sessionSlots : policy.sessionMaxSlots;
    if (expirySlot <= slot) return { ok: false, reason: "session has already expired" };
    if (expirySlot > slot + longest + slack) return { ok: false, reason: "session is longer than asked" };
  }
  const authorization = pocketAuthorization(proof, publicSignals, want.session, expirySlot, authorizationEpoch);
  return authorization ? { ok: true, authorization, pocket } : { ok: false, reason: "proof is not a Groth16 proof object" };
}

function randomHex32(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

// ---- site side ---------------------------------------------------------------

/** A popup window as the site sees it (a `WindowProxy`). */
export interface HandoffPopup {
  readonly closed: boolean;
  postMessage(message: unknown, targetOrigin: string): void;
  close(): void;
}

/** The fields of a `MessageEvent` the protocol reads. */
export interface HandoffMessageEvent {
  readonly data: unknown;
  readonly origin: string;
  readonly source: unknown;
}

/** The parts of `window` the site side uses; injectable for tests and non-browser hosts. */
export interface HandoffSiteWindow {
  readonly location: { readonly origin: string };
  open(url: string, target: string, features: string): HandoffPopup | null;
  addEventListener(type: "message", listener: (event: HandoffMessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: HandoffMessageEvent) => void): void;
  readonly screenX?: number;
  readonly screenY?: number;
  readonly outerWidth?: number;
  readonly outerHeight?: number;
}

/** What both kinds of request take. */
export interface HandoffWindowOptions {
  /** The identity app's exact origin, e.g. "https://id.example.com". Must differ from this page's origin. */
  identityOrigin: string;
  /** The identity app's handoff page; default `HANDOFF_PATH`. */
  path?: string;
  /** Give up after this long; default `HANDOFF_DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Defaults to the global `window`. */
  window?: HandoffSiteWindow;
}

export interface RequestLoginOptions extends HandoffWindowOptions {
  /** Ask the user to prove a holding as well. */
  claim?: HandoffClaim;
  /** Session lifetime to ask for, in slots; default `HANDOFF_DEFAULT_SESSION_SLOTS`. The identity app may grant less. */
  sessionSlots?: bigint;
  /**
   * The Ed25519 session key the proof binds; default a fresh in-memory
   * `softwareSession()`. Its private half never leaves this page.
   */
  session?: SessionSigner;
}

/** The JSON a site sends its backend: everything `verifyLogin` and `verifyLoginChallenge` need. */
export interface HandoffSignInBody {
  proof: Groth16ProofJson;
  publicSignals: string[];
  /** The session public key, 32 bytes as hex: `expect.session.key32` and `verifyLoginChallenge`'s `key32`. */
  key32Hex: string;
  expirySlot: string;
  /** The session key's signature over `loginChallengeDigest(nonce)`, 64 bytes as hex. */
  signatureHex: string;
}

/** A login the identity app approved for this site. Nothing in it is secret except `session`. */
export interface HandoffLogin {
  identityOrigin: string;
  /** This page's origin: the proof's domain, and `expectedDomain` on the backend. */
  origin: string;
  /** The user's stable ID for this site (the proof's app_id), decimal. The backend learns it from `verifyLogin`. */
  appId: string;
  proof: Groth16ProofJson;
  publicSignals: string[];
  expirySlot: bigint;
  /** The holdings claim the proof makes, or null. */
  claim: ProvenClaim | null;
  /** The session key the proof binds; keep it in memory only. */
  session: SessionSigner;
  /** Signs the backend's single-use 32-byte nonce and returns the body to send it. */
  signChallenge(nonce: Uint8Array): Promise<HandoffSignInBody>;
}

function popupFeatures(host: HandoffSiteWindow): string {
  const width = 460, height = 680;
  const parts = ["popup=yes", `width=${width}`, `height=${height}`];
  const { screenX, screenY, outerWidth, outerHeight } = host;
  if ([screenX, screenY, outerWidth, outerHeight].every((v) => typeof v === "number" && Number.isFinite(v))) {
    parts.push(`left=${Math.max(0, Math.round(screenX! + (outerWidth! - width) / 2))}`,
      `top=${Math.max(0, Math.round(screenY! + (outerHeight! - height) / 2))}`);
  }
  return parts.join(",");
}

function claimMint(mint: string | Uint8Array): Uint8Array {
  const bytes = typeof mint === "string" ? base58Key(mint) : mint instanceof Uint8Array && mint.length === 32 ? mint.slice() : null;
  if (!bytes) throw new HandoffError("invalid_request", "claim mint must be a base58 address or 32 bytes");
  return bytes;
}

/**
 * Opens the identity app in a popup and resolves with a login it approved
 * for this page's origin. Call it directly from a click handler: the popup
 * is opened synchronously, before this function first awaits, so popup
 * blockers allow it. Rejects with a `HandoffError` whose `code` says how the
 * handoff ended. Ignores every message that is not from the popup it
 * opened, from `identityOrigin`, in protocol form and about this request.
 *
 * The result has not been verified cryptographically here (that needs the
 * verifying key and the roots): send `signChallenge(nonce)` to a backend
 * that runs `verifyLogin` and `verifyLoginChallenge`.
 */
export function requestLogin(options: RequestLoginOptions): Promise<HandoffLogin> {
  try {
    return start(options);
  } catch (error) {
    return Promise.reject(error);
  }
}

/** What the site shows the user about a window, by kind of request. */
const SITE_TEXT = {
  login: {
    cancelled: "The sign-in was cancelled.",
    blocked: "The browser blocked the sign-in window. Allow pop-ups for this site and try again.",
    refused: "You declined the sign-in request.",
    timeout: "The sign-in window did not answer in time.",
    closed: "The sign-in window was closed before you answered.",
    failure: HANDOFF_FAILURE_TEXT,
  },
  pocket: {
    cancelled: "The approval was cancelled.",
    blocked: "The browser blocked the approval window. Allow pop-ups for this site and try again.",
    refused: "You declined the request.",
    timeout: "The approval window did not answer in time.",
    closed: "The approval window was closed before you answered.",
    failure: HANDOFF_POCKET_FAILURE_TEXT,
  },
} as const;

interface Site { host: HandoffSiteWindow; origin: string; identityOrigin: string; url: URL; timeoutMs: number; signal?: AbortSignal }

/** Checks everything about a request that does not depend on what is asked. Opens nothing. */
function siteFor(options: HandoffWindowOptions, caller: string): Site {
  const host = options.window ?? (globalThis as { window?: HandoffSiteWindow }).window;
  if (!host || typeof host.open !== "function") throw new HandoffError("invalid_request", `${caller} needs a browser window`);
  const origin = requireOrigin(host.location?.origin, "this page's origin");
  const identityOrigin = requireOrigin(options.identityOrigin, "identityOrigin");
  if (identityOrigin === origin) {
    throw new HandoffError("invalid_request", "the identity app must run on its own origin, not this site's: " +
      "a page on the identity origin could read the identity secret");
  }
  const path = options.path ?? HANDOFF_PATH;
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
    throw new HandoffError("invalid_request", "path must be an absolute path on the identity origin");
  }
  const url = new URL(path, identityOrigin);
  if (url.origin !== identityOrigin) throw new HandoffError("invalid_request", "path leaves the identity origin");
  const timeoutMs = options.timeoutMs ?? HANDOFF_DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new HandoffError("invalid_request", "timeoutMs must be positive");
  return { host, origin, identityOrigin, url, timeoutMs, ...(options.signal ? { signal: options.signal } : {}) };
}

function start(options: RequestLoginOptions): Promise<HandoffLogin> {
  const site = siteFor(options, "requestLogin");
  const { origin, identityOrigin } = site;
  const sessionSlots = options.sessionSlots ?? HANDOFF_DEFAULT_SESSION_SLOTS;
  if (typeof sessionSlots !== "bigint" || sessionSlots < 1n || sessionSlots > HANDOFF_MAX_SESSION_SLOTS) {
    throw new HandoffError("invalid_request", `sessionSlots must be a bigint from 1 to ${HANDOFF_MAX_SESSION_SLOTS}`);
  }
  let want: Expectation["claim"];
  let wireClaim: HandoffRequestMessage["request"]["claim"];
  if (options.claim !== undefined) {
    const { threshold, maxAgeSlots } = options.claim;
    if (typeof threshold !== "bigint" || threshold < 0n || threshold > MAX_U64 ||
      typeof maxAgeSlots !== "bigint" || maxAgeSlots < 0n || maxAgeSlots > MAX_U64) {
      throw new HandoffError("invalid_request", "claim threshold and maxAgeSlots must be u64 bigints");
    }
    if (threshold === 0n) throw new HandoffError("invalid_request", "claim threshold must be at least 1: holding zero proves nothing");
    if (maxAgeSlots < HANDOFF_MIN_CLAIM_AGE_SLOTS) {
      throw new HandoffError("invalid_request", `claim maxAgeSlots must be at least ${HANDOFF_MIN_CLAIM_AGE_SLOTS}: ` +
        "snapshots are public, so a shorter window could single out the person signing in");
    }
    const mint = claimMint(options.claim.mint);
    want = { mint, threshold };
    wireClaim = { mint: toBase58(mint), threshold: threshold.toString(), maxAgeSlots: maxAgeSlots.toString() };
  }
  const session = options.session ?? softwareSession();
  if (session.kind !== SESSION_KIND_ED25519 || typeof session.sign !== "function") {
    throw new HandoffError("invalid_request", "the handoff binds an Ed25519 session key (verifyLoginChallenge checks only those)");
  }
  const key32 = sessionPublicKey(SESSION_KIND_ED25519, session.key32).key32;

  const request: HandoffRequestMessage["request"] =
    { sessionKeyHex: bytesToHex(key32), sessionSlots: sessionSlots.toString(), ...(wireClaim ? { claim: wireClaim } : {}) };
  return ask(site, "login", request, (result) => {
    const checked = checkResult(result, { origin, key32, claim: want });
    if (!checked.ok) return checked;
    const { proof, publicSignals, expirySlot, claim } = checked;
    return { ok: true, value: {
      identityOrigin, origin, appId: publicSignals[3]!, proof, publicSignals, expirySlot, claim, session,
      async signChallenge(nonce: Uint8Array): Promise<HandoffSignInBody> {
        const { signature } = await session.sign(loginChallengeDigest(nonce));
        return { proof: copyProof(proof)!, publicSignals: [...publicSignals], key32Hex: bytesToHex(key32),
          expirySlot: expirySlot.toString(), signatureHex: bytesToHex(signature) };
      },
    } };
  });
}

type Accepted<T> = { ok: true; value: T } | Rejected;

/**
 * One request in one popup: opens it, sends the request when the identity
 * app announces itself, and settles with the first answer to it. `accept`
 * checks a result. The popup is opened before this returns.
 */
function ask<T>(site: Site, kind: HandoffRequestKind, request: (HandoffRequestMessage | HandoffPocketRequestMessage)["request"],
  accept: (result: unknown) => Accepted<T> | Promise<Accepted<T>>): Promise<T> {
  const { host, identityOrigin, signal } = site, text = SITE_TEXT[kind];
  if (signal?.aborted) throw new HandoffError("aborted", text.cancelled);
  const id = randomHex32();
  const message = { protocol: HANDOFF_PROTOCOL, version: HANDOFF_VERSION, type: `${kind}-request`, id, request } as
    HandoffRequestMessage | HandoffPocketRequestMessage;

  // Synchronous on purpose: a popup opened after an await is no longer a user gesture.
  const opened = host.open(site.url.href, `ghostlink-handoff-${id.slice(0, 16)}`, popupFeatures(host));
  if (!opened) throw new HandoffError("popup_blocked", text.blocked);
  const popup: HandoffPopup = opened;

  return new Promise<T>((resolve, reject) => {
    let settled = false, answered = false, sent = 0;
    const timers: ReturnType<typeof setTimeout>[] = [];
    let poll: ReturnType<typeof setInterval> | undefined;

    const finish = (outcome: { value: T } | { error: HandoffError }) => {
      if (settled) return;
      settled = true;
      host.removeEventListener("message", onMessage);
      for (const t of timers) clearTimeout(t);
      if (poll !== undefined) clearInterval(poll);
      signal?.removeEventListener("abort", onAbort);
      try { if (!popup.closed) popup.close(); } catch { /* a cross-origin close can be refused; nothing to do */ }
      if ("value" in outcome) resolve(outcome.value); else reject(outcome.error);
    };
    const onAbort = () => finish({ error: new HandoffError("aborted", text.cancelled) });
    const settle = (checked: Accepted<T>) => finish(checked.ok ? { value: checked.value } :
      { error: new HandoffError("invalid_response", `The identity app answered with an unusable proof: ${checked.reason}.`) });

    function onMessage(event: HandoffMessageEvent) {
      if (settled || answered) return;
      // Only the window this call opened, at the origin it was opened for.
      if (event.source !== popup || event.origin !== identityOrigin) return;
      const data = envelope(event.data);
      if (!data) return;
      if (data.type === "ready") {
        if (data.version !== HANDOFF_VERSION) {
          finish({ error: new HandoffError("unsupported_version", `The identity app speaks handoff version ${String(data.version)}, not ${HANDOFF_VERSION}.`) });
          return;
        }
        // An app that does not say what it accepts answers logins only, and would leave any other request waiting.
        if (kind !== "login" && !(Array.isArray(data.accepts) && data.accepts.includes(kind))) {
          finish({ error: new HandoffError("unsupported_request", "This identity app cannot approve spending. It only offers sign-in.") });
          return;
        }
        // A reload of the popup announces itself again; resend the same request a bounded number of times.
        if (sent >= 5) return;
        sent += 1;
        popup.postMessage(message, identityOrigin);
        return;
      }
      // Answers count only for this request, after it was sent, in this version.
      if (sent === 0 || data.id !== id || data.version !== HANDOFF_VERSION) return;
      if (data.type === "login-refused") {
        finish({ error: new HandoffError("refused", text.refused) });
      } else if (data.type === "login-error") {
        // The text that came with the code is not used: it could carry whatever an identity app put in it.
        const code = failureCode(data.code);
        finish({ error: new HandoffError("failed", text.failure[code], code) });
      } else if (data.type === `${kind}-result`) {
        const checked = accept(data.result);
        if (!(checked instanceof Promise)) { settle(checked); return; }
        answered = true; // The first result decides, even while it is being checked.
        checked.then(settle, (error: HandoffError) => finish({ error }));
      }
    }

    host.addEventListener("message", onMessage);
    signal?.addEventListener("abort", onAbort, { once: true });
    timers.push(setTimeout(() => finish({ error: new HandoffError("timeout", text.timeout) }), site.timeoutMs));
    poll = setInterval(() => {
      if (settled || answered || !popup.closed) return;
      if (poll !== undefined) clearInterval(poll);
      poll = undefined;
      // An answer posted just before the window closed is still queued; let it arrive first.
      timers.push(setTimeout(() => { if (!answered) finish({ error: new HandoffError("closed", text.closed) }); }, 300));
    }, 400);
  });
}

export interface RequestPocketOptions extends HandoffWindowOptions {
  /**
   * The deployment your server uses. The approval binds its programs, so
   * the answer can only be checked against the right one. On a local
   * validator: `LOCALNET_DEPLOYMENT` from `@ghostlink/common`.
   */
  deployment: DeploymentManifest;
  /**
   * The Ed25519 public key that will sign trades, 32 bytes. For a bot, your
   * server makes the pair and this page gets the public half only.
   */
  sessionKey: Uint8Array;
  /** How long that key may trade, in slots: 1 to `policy.sessionMaxSlots`. */
  sessionSlots: bigint;
  /**
   * The rules you propose. The user can lower `dailyCapUsdE6` and nothing
   * else. If they already have a pocket for this site, its own rules apply.
   */
  policy: Policy;
  /**
   * Reads the chain's current slot. With it, an approval that lasts longer
   * than `sessionSlots`, or has expired, is refused here. Your server must
   * check that in any case, with a slot from its own RPC.
   */
  currentSlot?: () => Promise<bigint>;
}

/** The JSON a site sends its backend: everything `verifyLogin` and `client.openSession` need. */
export interface HandoffPocketBody {
  proof: Groth16ProofJson;
  publicSignals: string[];
  /** The session public key, 32 bytes as hex. */
  key32Hex: string;
  expirySlot: string;
  home: string;
  policy: PolicyDto;
  authorizationEpoch: string;
  created: boolean;
}

/** A pocket the user approved. Nothing in it is secret, and nothing is on chain yet. */
export interface HandoffPocket {
  identityOrigin: string;
  /** This page's origin: the proof's domain, and `expectedDomain` on the backend. */
  origin: string;
  /** What `client.pocketFor` and `client.openSession` take. Only its session key can use the pocket. */
  authorization: GhostLinkAuthorization;
  /** The pocket's address, base58. */
  pocket: string;
  /** Where every withdrawal goes. The user chose it, and it cannot be changed without them. */
  home: Uint8Array;
  /** The rules the approval binds. The daily limit may be lower than the one you proposed. */
  policy: Policy;
  /** True when opening the session creates the pocket; false when the user already had one for this site. */
  created: boolean;
  /** The body to post to your backend, which reads it with `parseHandoffPocket`. */
  toBody(): HandoffPocketBody;
}

/** How far this page's node may be behind the identity app's, in slots: about half a minute. */
const SLOT_SLACK = 150n;

/**
 * Opens the identity app in a popup and resolves with a pocket the user
 * approved for this page's origin and `sessionKey`. Call it directly from a
 * click handler, like `requestLogin`; it rejects with the same
 * `HandoffError`s, and with `unsupported_request` when the identity app
 * only offers sign-in.
 *
 * The result has not been verified cryptographically here. Send `toBody()`
 * to a backend that runs `verifyLogin` with `expect.session`, `expect.home`
 * and `expect.pocket`, then opens the pocket.
 */
export function requestPocket(options: RequestPocketOptions): Promise<HandoffPocket> {
  try {
    return startPocket(options);
  } catch (error) {
    return Promise.reject(error);
  }
}

function startPocket(options: RequestPocketOptions): Promise<HandoffPocket> {
  const site = siteFor(options, "requestPocket");
  const { origin, identityOrigin } = site;
  const checkedOption = <T>(what: string, read: () => T): T => {
    try { return read(); } catch (error) {
      throw new HandoffError("invalid_request", `${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const deployment = checkedOption("deployment", () => parseDeployment(options.deployment));
  const session = checkedOption("sessionKey", () => sessionPublicKey(SESSION_KIND_ED25519, options.sessionKey));
  const policy = checkedOption("policy", () => proposedPolicy(policyToDto(options.policy)));
  const { sessionSlots, currentSlot } = options;
  if (typeof sessionSlots !== "bigint" || sessionSlots < 1n || sessionSlots > BigInt(policy.sessionMaxSlots)) {
    throw new HandoffError("invalid_request", "sessionSlots must be a bigint from 1 to policy.sessionMaxSlots");
  }
  const request: HandoffPocketRequestMessage["request"] =
    { sessionKeyHex: bytesToHex(session.key32), sessionSlots: sessionSlots.toString(), policy };
  return ask(site, "pocket", request, (result) => {
    const accept = (clock?: PocketExpectation["clock"]): Accepted<HandoffPocket> => {
      const checked = checkPocketResult(result, { origin, session, sessionSlots, policy, deployment, ...(clock ? { clock } : {}) });
      if (!checked.ok) return checked;
      const { authorization, pocket } = checked;
      return { ok: true, value: {
        identityOrigin, origin, authorization, pocket: toBase58(pocketAddress(authorization.appId, deployment)),
        home: pocket.home, policy: pocket.policy, created: pocket.created,
        toBody: () => ({
          proof: copyProof(authorization.proof.snarkjsProof)!, publicSignals: [...authorization.proof.publicSignals],
          key32Hex: bytesToHex(session.key32), expirySlot: authorization.expirySlot.toString(), home: toBase58(pocket.home),
          policy: canonicalConsentPolicy(policyToDto(pocket.policy)), authorizationEpoch: authorization.authorizationEpoch.toString(),
          created: pocket.created,
        }),
      } };
    };
    if (!currentSlot) return accept();
    return Promise.resolve().then(() => currentSlot()).then((slot) => {
      if (typeof slot !== "bigint" || slot < 0n) throw new Error("not a slot");
      return slot;
    }).catch(() => {
      throw new HandoffError("failed", "The approval could not be checked: this site could not read the current slot.");
    }).then((slot) => accept({ slot, slack: SLOT_SLACK }));
  });
}

/**
 * Decodes a `HandoffSignInBody` on a backend, or returns null when any
 * field is malformed. The result feeds `verifyLogin` (`proof`,
 * `publicSignals`, `expect.session.key32`/`expirySlot`) and
 * `verifyLoginChallenge` (`key32`, `signature`).
 */
export function parseHandoffSignIn(body: unknown):
  { proof: Groth16ProofJson; publicSignals: string[]; key32: Uint8Array; expirySlot: bigint; signature: Uint8Array } | null {
  if (!isRecord(body)) return null;
  const proof = copyProof(body.proof);
  const signals = body.publicSignals;
  if (!proof || !Array.isArray(signals) || signals.length !== 12 || !signals.every((s) => field(s) !== null)) return null;
  const expirySlot = u64(body.expirySlot);
  if (expirySlot === null) return null;
  if (typeof body.key32Hex !== "string" || !HEX64.test(body.key32Hex)) return null;
  if (typeof body.signatureHex !== "string" || !/^[0-9a-f]{128}$/.test(body.signatureHex)) return null;
  return { proof, publicSignals: [...signals] as string[], key32: hexToBytes(body.key32Hex), expirySlot, signature: hexToBytes(body.signatureHex) };
}

/**
 * Decodes a `HandoffPocketBody` on a backend, or returns null when any
 * field is malformed or the proof makes a holdings claim, which no pocket
 * request asks for. Nothing in the result has been checked against the
 * chain, your proposal or the signed-in user:
 * docs/guides/bot-budget.md shows the whole path.
 */
export function parseHandoffPocket(body: unknown): {
  /** For `client.pocketFor` and `client.openSession`, after `verifyLogin` accepted the proof. */
  authorization: GhostLinkAuthorization;
  proof: Groth16ProofJson; publicSignals: string[]; key32: Uint8Array; expirySlot: bigint;
  home: Uint8Array; policy: Policy; authorizationEpoch: bigint; created: boolean;
} | null {
  if (!isRecord(body)) return null;
  const proof = copyProof(body.proof), session = wireSession(body.key32Hex), expirySlot = u64(body.expirySlot), fields = pocketFields(body);
  const signals = body.publicSignals;
  if (!proof || !session || expirySlot === null || !fields) return null;
  if (!Array.isArray(signals) || signals.length !== 12 || !signals.every((s) => field(s) !== null) || signals[10] !== "0") return null;
  const publicSignals = [...signals] as string[];
  const authorization = pocketAuthorization(proof, publicSignals, session, expirySlot, fields.authorizationEpoch);
  return authorization && { authorization, proof, publicSignals, key32: session.key32, expirySlot, ...fields };
}

// ---- identity app side -----------------------------------------------------

/** The site's window as the identity app sees it (`window.opener`). */
export interface HandoffOpener {
  postMessage(message: unknown, targetOrigin: string): void;
}

/** The parts of `window` the identity app side uses; injectable for tests. */
export interface HandoffIdentityWindow {
  readonly location: { readonly origin: string };
  readonly opener: HandoffOpener | null;
  addEventListener(type: "message", listener: (event: HandoffMessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: HandoffMessageEvent) => void): void;
}

/** What the identity app may answer with: the proof, made for `request.origin` and `request.session`. */
export interface HandoffApproval {
  proof: { snarkjsProof: object; publicSignals: string[] };
  expirySlot: bigint;
}

/**
 * A login request as the identity app received it. `origin` comes from the
 * browser (the `MessageEvent.origin` of a message sent by this window's
 * opener), never from the message; show it to the user. Answer once.
 */
export interface HandoffLoginRequest {
  /** The requesting site's origin: prove for exactly this, and show it. */
  readonly origin: string;
  readonly id: string;
  /** The site's session public key; the proof binds it. */
  readonly session: SessionPublicKey;
  /** The lifetime the site asked for (1 to `HANDOFF_MAX_SESSION_SLOTS`); grant at most this. */
  readonly sessionSlots: bigint;
  readonly claim?: HoldsAtLeastClaim;
  /** False once any answer was sent. */
  readonly open: boolean;
  /**
   * Posts the proof to `origin` only. Throws, and sends nothing, if the
   * proof is not a login for `origin` and `session` making the requested claim.
   */
  approve(approval: HandoffApproval): void;
  refuse(): void;
  /**
   * Tells the site the login failed: the code and its fixed sentence, nothing else. Show the user the
   * details in your own window; there is deliberately no way to pass them on to the site.
   */
  fail(code: HandoffFailureCode): void;
}

/** What the identity app answers a pocket request with: the authorization it proved, and what it proved it for. */
export interface HandoffPocketApproval {
  proof: { snarkjsProof: object; publicSignals: string[] };
  expirySlot: bigint;
  /** The home the user entered, or the existing pocket's. */
  home: Uint8Array;
  /** The rules the user approved, or the existing pocket's. */
  policy: Policy;
  /** The pocket's epoch as you read it from the chain before and again after proving; 0n for a new pocket. */
  authorizationEpoch: bigint;
  /** True when the chain showed no pocket at this user's address for the site. */
  created: boolean;
  /** The slot the expiry was counted from, read from the chain before proving. */
  currentSlot: bigint;
}

/**
 * A pocket request as the identity app received it. `origin` comes from the
 * browser; everything else is a proposal by an untrusted site. Look up the
 * pocket, the epoch and the home yourself, on a chain connection you trust.
 */
export interface HandoffPocketRequest {
  /** The requesting site's origin: prove for exactly this, and show it. */
  readonly origin: string;
  readonly id: string;
  /** The public key that will be able to trade; the proof binds it. */
  readonly session: SessionPublicKey;
  /** The lifetime the site asked for, 1 to `policy.sessionMaxSlots`; grant at most this. */
  readonly sessionSlots: bigint;
  /** The proposed rules: within the program's limits and able to trade. For a new pocket only. */
  readonly policy: Policy;
  /** False once any answer was sent. */
  readonly open: boolean;
  /**
   * Posts the approval to `origin` only. Throws, and sends nothing, if the proof does not bind exactly
   * what the approval names, the rules of a new pocket are not the proposal (or a lower daily limit),
   * or the session is longer than asked.
   */
  approve(approval: HandoffPocketApproval): void;
  refuse(): void;
  /** Like `HandoffLoginRequest.fail`. Whether the user has a pocket already is theirs to tell: that is `not_completed`. */
  fail(code: HandoffFailureCode): void;
}

export interface HandoffResponderOptions {
  /** Defaults to the global `window`. */
  window?: HandoffIdentityWindow;
  /** Called once, for the first valid request from the opener. */
  onRequest(request: HandoffLoginRequest): void;
  /**
   * Called once instead of `onRequest` when the first valid request asks for a pocket. Without it, sites
   * are told that this app only answers logins. Needs `deployment`.
   */
  onPocketRequest?(request: HandoffPocketRequest): void;
  /** The deployment this app proves for. Required with `onPocketRequest`. */
  deployment?: DeploymentManifest;
  /**
   * Called instead of `onPocketRequest` when the proposal of the site at `origin` is malformed, outside
   * the program's limits or could never trade. The site has already been told `request_refused`; tell the user.
   */
  onPocketRefused?(origin: string): void;
  /**
   * Called instead of `onRequest` when the site at `origin` asked for a holdings claim that could
   * single the user out. The site has already been told `request_refused`; tell the user.
   */
  onRefused?(origin: string): void;
}

export interface HandoffResponder {
  /** False when this page has no opener: it was not opened by a site, so no request can come. */
  readonly opened: boolean;
  /** Stops listening. Answers to a request already received still go out. */
  stop(): void;
}

/**
 * The identity app's side. Announces itself to `window.opener`, then waits
 * for one request from it, for a login or a pocket. A message counts only if its `source` is
 * this window's opener, its `origin` is an acceptable origin other than
 * this app's own, and it is a well-formed version-1 request; everything
 * else, including any request after the first, is ignored. The answer is
 * posted to the opener with `targetOrigin` set to the requesting origin, so
 * the browser drops it if the opener has navigated anywhere else meanwhile.
 */
export function listenForHandoffRequest(options: HandoffResponderOptions): HandoffResponder {
  const host = options.window ?? (globalThis as { window?: HandoffIdentityWindow }).window;
  if (!host) throw new Error("listenForHandoffRequest needs a browser window");
  const self = host.location.origin;
  const { onPocketRequest } = options;
  if (onPocketRequest && !options.deployment) throw new Error("onPocketRequest needs the deployment this app proves for");
  const deployment = options.deployment && parseDeployment(options.deployment);
  const opener = host.opener;
  if (!opener) return { opened: false, stop: () => undefined };
  let received = false, stopped = false;

  const onMessage = (event: HandoffMessageEvent) => {
    if (received || stopped) return;
    // The opener at the time of the message: another window, or a frame inside the opener, is ignored.
    if (!host.opener || event.source !== host.opener) return;
    const origin = handoffOrigin(event.origin);
    if (!origin || origin === self) return;
    const data = envelope(event.data);
    const login = data && decodeRequest(data);
    const pocket = data && !login && onPocketRequest ? decodePocketRequest(data) : null;
    if (!login && !pocket) return;
    received = true;
    host.removeEventListener("message", onMessage);
    const kind = login ? "login" : "pocket", decoded = (login ?? pocket)!;
    if ("refusedId" in decoded) {
      host.opener.postMessage(failureMessage(decoded.refusedId, "request_refused", kind), origin);
      if (login) options.onRefused?.(origin); else options.onPocketRefused?.(origin);
      return;
    }
    if ("policy" in decoded) onPocketRequest!(answerablePocket(host, origin, decoded, deployment!));
    else options.onRequest(answerable(host, origin, decoded));
  };
  host.addEventListener("message", onMessage);
  // The one message sent before the opener's origin is known. It carries no data, so "*" reveals
  // only that this page loaded, which the opener already knows: it opened it.
  const ready: HandoffReadyMessage = { protocol: HANDOFF_PROTOCOL, version: HANDOFF_VERSION, type: "ready",
    ...(onPocketRequest ? { accepts: ["login", "pocket"] as HandoffRequestKind[] } : {}) };
  opener.postMessage(ready, "*");
  return {
    opened: true,
    stop() {
      stopped = true;
      host.removeEventListener("message", onMessage);
    },
  };
}

function failureMessage(id: string, code: HandoffFailureCode, kind: HandoffRequestKind): HandoffFailureMessage {
  const text = kind === "login" ? HANDOFF_FAILURE_TEXT : HANDOFF_POCKET_FAILURE_TEXT;
  return { protocol: HANDOFF_PROTOCOL, version: HANDOFF_VERSION, type: "login-error", id, code, message: text[code] };
}

/** One answer to one request, to exactly the origin that asked. */
function answerOnce(host: HandoffIdentityWindow, origin: string, id: string, kind: HandoffRequestKind) {
  let open = true;
  const post = (message: HandoffResultMessage | HandoffPocketResultMessage | HandoffRefusalMessage | HandoffFailureMessage) => {
    open = false;
    // Exactly the requesting origin, never "*": if the opener now shows another site, the browser drops this.
    host.opener?.postMessage(message, origin);
  };
  return {
    isOpen: () => open,
    base: { protocol: HANDOFF_PROTOCOL, version: HANDOFF_VERSION, id } as const,
    post,
    refuse() {
      if (open) post({ protocol: HANDOFF_PROTOCOL, version: HANDOFF_VERSION, id, type: "login-refused" });
    },
    fail(code: HandoffFailureCode) {
      if (open) post(failureMessage(id, failureCode(code), kind));
    },
  };
}

/** The parts of an approval both kinds share, as they go on the wire. */
const approvedProof = (approval: HandoffApproval) => ({
  proof: approval?.proof?.snarkjsProof,
  publicSignals: approval?.proof?.publicSignals,
  expirySlot: typeof approval?.expirySlot === "bigint" ? approval.expirySlot.toString() : undefined,
});

function answerable(host: HandoffIdentityWindow, origin: string, request: DecodedRequest): HandoffLoginRequest {
  const answer = answerOnce(host, origin, request.id, "login");
  return {
    origin, id: request.id, session: request.session, sessionSlots: request.sessionSlots,
    ...(request.claim ? { claim: request.claim } : {}),
    get open() { return answer.isOpen(); },
    approve(approval: HandoffApproval) {
      if (!answer.isOpen()) throw new Error("this request was already answered");
      const checked = checkResult(approvedProof(approval), { origin, key32: request.session.key32,
        claim: request.claim && { mint: request.claim.mint, threshold: request.claim.threshold } });
      if (!checked.ok) throw new Error(`refusing to send this proof: ${checked.reason}`);
      answer.post({ ...answer.base, type: "login-result",
        result: { proof: checked.proof, publicSignals: checked.publicSignals, expirySlot: checked.expirySlot.toString() } });
    },
    refuse: answer.refuse,
    fail: answer.fail,
  };
}

function answerablePocket(host: HandoffIdentityWindow, origin: string, request: DecodedPocketRequest,
  deployment: Readonly<DeploymentManifest>): HandoffPocketRequest {
  const answer = answerOnce(host, origin, request.id, "pocket");
  const { id, session, sessionSlots, policy } = request;
  return {
    origin, id, sessionSlots,
    // Copies: what is checked in `approve` is what the site sent, whatever the app does with these.
    session: sessionPublicKey(SESSION_KIND_ED25519, session.key32),
    policy: policyFromDto(policy),
    get open() { return answer.isOpen(); },
    approve(approval: HandoffPocketApproval) {
      if (!answer.isOpen()) throw new Error("this request was already answered");
      if (typeof approval?.currentSlot !== "bigint") throw new Error("approve needs the slot the expiry was counted from");
      const checked = checkPocketResult({
        ...approvedProof(approval), home: toBase58(approval.home), policy: policyToDto(approval.policy),
        authorizationEpoch: approval.authorizationEpoch.toString(), created: approval.created,
      }, { origin, session, sessionSlots, policy, deployment, clock: { slot: approval.currentSlot, slack: 0n } });
      if (!checked.ok) throw new Error(`refusing to send this approval: ${checked.reason}`);
      const { authorization, pocket } = checked;
      answer.post({ ...answer.base, type: "pocket-result", result: {
        proof: copyProof(authorization.proof.snarkjsProof)!, publicSignals: authorization.proof.publicSignals,
        expirySlot: authorization.expirySlot.toString(), home: toBase58(pocket.home),
        policy: canonicalConsentPolicy(policyToDto(pocket.policy)), authorizationEpoch: pocket.authorizationEpoch.toString(),
        created: pocket.created,
      } });
    },
    refuse: answer.refuse,
    fail: answer.fail,
  };
}

/** The user's stable ID for a site as the identity app and the backend see it, in base58 (display form). */
export function appIdToBase58(appId: string | bigint): string {
  const v = typeof appId === "bigint" ? appId : field(appId);
  if (v === null || v < 0n || v >= FIELD_PRIME) throw new Error("not an app ID");
  return toBase58(fieldToBytes32(v));
}
