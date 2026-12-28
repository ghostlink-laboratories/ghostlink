/**
 * Server-side login verification: the off-chain path, no transaction.
 *
 * In plain language: an app's backend calls `verifyLogin` with the proof
 * its frontend received. The function checks the zero-knowledge proof
 * itself, that it was made for YOUR domain (not another app's), that the
 * claims match what you asked for, that the Merkle roots inside it are
 * real recent roots, and — if you tell it which session key and expiry
 * the client announced — that the proof is bound to exactly those and
 * dies with its expiry. Session details are public: the backend must ALSO
 * verify a fresh, single-use challenge signed by that session key
 * (`verifyLoginChallenge`) before granting access. Binding alone does not
 * prevent captured-proof replay.
 *
 * A proof is not a password: checked without `expect.session`, any copy of
 * it would log in until its roots fall out of the ring. So the session is
 * required, and the client must also sign a nonce you issued with that key.
 *
 * Loading this module needs no Node.js built-in: the verifying key is
 * compiled in (./login-vk.js) and snarkjs is imported on first use.
 */
export { loginChallengeDigest, holdingsClaim, claimMintFields, type HoldingsClaim, type HoldingsClaimFields } from "@ghostlink/common";
import { ed25519 } from "@noble/curves/ed25519";
import { LOGIN_VERIFICATION_KEY } from "./login-vk.js";
import {
  BASE_FIELD_PRIME,
  FIELD_PRIME,
  assertSecureUrl,
  claimMintFields,
  domainHash,
  getJson,
  homeHash,
  joinUrl,
  loginChallengeDigest,
  parseDeployment,
  pocketAuthorizationContext,
  sessionCommitment,
  sessionDeployment,
  verifyingKeyDigest,
  type DeploymentManifest,
  type HoldingsClaim,
  type HoldingsClaimFields,
  type RequestOptions,
  type RootsResponse,
  type Policy,
  type SessionDeployment,
} from "@ghostlink/common";

/** Public signal order of the login circuit — the protocol contract. */
export const LOGIN_SIGNALS = [
  "registry_root",
  "census_root",
  "domain_hash",
  "app_id",
  "mint_hi",
  "mint_lo",
  "threshold",
  "min_slot",
  "session_commitment",
  "home_hash",
  "claim_holdings",
  "authorization_context",
] as const;

type SignalName = (typeof LOGIN_SIGNALS)[number];
type Signals = Record<SignalName, bigint>;

/** The longest session the default policy allows: 12 to 15 hours at late-2026 slot times. */
export const DEFAULT_MAX_SESSION_SLOTS = 216_000n;

export type RootSource = string | (() => Promise<{ registry: string[]; census: string[] }>);

export interface SessionExpectation {
  /**
   * 32 bytes of session key material as the pocket sees it: the Ed25519
   * public key itself, or SHA-256 of the 33-byte compressed P-256 key.
   */
  key32: Uint8Array;
  /** The expiry slot the client announced for this session. */
  expirySlot: bigint;
  /** The chain's current slot — fetch it yourself, never from the client. */
  currentSlot: bigint;
  /** Longest session you accept; default `DEFAULT_MAX_SESSION_SLOTS`. */
  maxSessionSlots?: bigint;
}

export interface VerifyLoginParams {
  /** The SDK's `session.proof.snarkjsProof`, not its on-chain proof bytes. */
  proof: object;
  /** The 12 V2 public signals, canonical decimal strings, in circuit order. */
  publicSignals: string[];
  /** Your app's origin, e.g. "https://app.example.com". */
  expectedDomain: string;
  /**
   * The login verifying key. Defaults to the key bundled with this
   * package (`bundledLoginVerificationKey()`); pass your own when you
   * verify against a different circuit build on purpose.
   */
  verificationKey?: object;
  /**
   * The deployment manifest your clients use (docs/DEPLOYMENTS.md). With
   * it, a verifying key from another circuit build is reported as
   * `server_configuration` instead of every login failing as
   * `invalid_proof`, and `expect.pocket` uses its programs by default.
   */
  deployment?: DeploymentManifest;
  /**
   * Where known roots come from: an indexer base URL (https, or http on
   * this machine), or a function — for instance one that reads the 128-root
   * ring straight from the on-chain TreeState account, or an indexer on your
   * private network. Required: a proof against a tree nobody recognizes
   * proves nothing. (`indexer` is the older name.)
   */
  roots?: RootSource;
  indexer?: RootSource;
  /** Skip the root check. Only for tests; never in production. */
  allowUnverifiedRoots?: boolean;
  expect?: {
    /**
     * Token gate: at least `threshold` base units of `mint` (a
     * `HoldingsClaim`, e.g. `holdingsClaim(mintAddress, 100_000_000n)`).
     * The older `{ mintHi, mintLo, threshold }` form is still accepted.
     * Requires `minSlot`.
     */
    holdsAtLeast?: HoldingsClaim | HoldingsClaimFields;
    /**
     * Oldest census snapshot slot you accept: `currentSlot` from your own
     * RPC minus a window a little wider than the clients' `maxAgeSlots`
     * (they subtract it from a slot read before proving). Required with
     * `holdsAtLeast`: the census tree only grows and the prover picks
     * `min_slot`, so without a bound a snapshot of a past peak or briefly
     * borrowed balance passes forever. `0n` deliberately accepts any age.
     */
    minSlot?: bigint;
    /**
     * The session key and expiry the client announced: binds the proof to
     * them and enforces the expiry. Required, unless `allowUnboundSession`.
     */
    session?: SessionExpectation;
    /** The home address the client announced (32 bytes). */
    home?: Uint8Array;
    /**
     * Explicitly verify a pocket authorization; absent means off-chain login only.
     * `authorizationEpoch` is the pocket's on-chain revocation epoch (default 0n,
     * a pocket not yet created); a proof for any other epoch is refused.
     */
    pocket?: { policy: Policy; sessionKind: number; deployment?: SessionDeployment; authorizationEpoch?: bigint };
  };
  /**
   * Accept a proof without checking whose session it is for. Anyone holding
   * a copy then passes, until its roots age out: only for inspecting a
   * proof, never for signing someone in.
   */
  allowUnboundSession?: boolean;
  fetchFn?: typeof fetch;
  /** Time limits of the root reads. Default: 10 s per answer, repeating after a 429 or 503 for up to 10 s. */
  requests?: RequestOptions;
}

/**
 * Why `verifyLogin` refused, as a stable machine-readable value. Branch on
 * the code; `reason` is a message for logs and may be reworded.
 *
 * Refusals of the proof: `wrong_domain`, `claim_missing`, `wrong_mint`,
 * `threshold_too_low`, `snapshot_too_old`, `wrong_session`,
 * `session_expired`, `session_too_long`, `wrong_home`,
 * `wrong_authorization`, `unknown_root`, `malformed_input`,
 * `malformed_signals`, `malformed_proof`, `invalid_proof`.
 * Problems on your side: `invalid_expectation` (a malformed or missing
 * `expect` or `expectedDomain`), `server_configuration` (no usable root
 * source, no verifying key, a key or manifest that do not belong together,
 * or a runtime that cannot verify), `roots_unavailable` (the root source
 * failed; retry).
 */
export type VerifyLoginErrorCode =
  | "malformed_input" | "malformed_signals" | "malformed_proof" | "invalid_proof"
  | "wrong_domain" | "claim_missing" | "wrong_mint" | "threshold_too_low" | "snapshot_too_old"
  | "wrong_session" | "session_expired" | "session_too_long" | "wrong_home" | "wrong_authorization" | "unknown_root"
  | "invalid_expectation" | "server_configuration" | "roots_unavailable";

/** `ok` narrows the result: a success always carries `appId`, a refusal always carries `code` and `reason`. */
export type VerifyLoginResult =
  | {
      ok: true;
      /** The user's stable ID for THIS app as a canonical decimal string. */
      appId: string;
      code?: undefined;
      reason?: undefined;
    }
  | { ok: false; code: VerifyLoginErrorCode; reason: string; appId?: undefined };

const fail = (code: VerifyLoginErrorCode, reason: string): VerifyLoginResult => ({ ok: false, code, reason });

const DECIMAL = /^(0|[1-9][0-9]*)$/;
const MAX_U64 = (1n << 64n) - 1n;

function parseSignals(raw: unknown): Signals | null {
  if (!Array.isArray(raw) || raw.length !== LOGIN_SIGNALS.length) return null;
  const out = {} as Signals;
  for (const [i, name] of LOGIN_SIGNALS.entries()) {
    const v = parseField(raw[i]);
    if (v === null) return null;
    out[name] = v;
  }
  return out;
}

function parseField(s: unknown): bigint | null {
  if (typeof s !== "string" || s.length > 77 || !DECIMAL.test(s)) return null;
  const v = BigInt(s);
  return v < FIELD_PRIME ? v : null;
}

/** A Groth16 proof as snarkjs writes it: points in affine form, coordinates canonical and below the base field prime. */
function wellFormedProof(proof: unknown): boolean {
  const p = proof as { pi_a?: unknown; pi_b?: unknown; pi_c?: unknown; protocol?: unknown; curve?: unknown } | null;
  const coordinate = (v: unknown) => typeof v === "string" && v.length <= 77 && DECIMAL.test(v) && BigInt(v) < BASE_FIELD_PRIME;
  const list = (v: unknown, length: number): v is unknown[] => Array.isArray(v) && v.length === length;
  const g1 = (v: unknown) => list(v, 3) && coordinate(v[0]) && coordinate(v[1]) && v[2] === "1";
  return typeof p === "object" && p !== null && g1(p.pi_a) && g1(p.pi_c) &&
    list(p.pi_b, 3) && p.pi_b.every((pair, i) => list(pair, 2) && (i < 2 ? pair.every(coordinate) : pair[0] === "1" && pair[1] === "0")) &&
    (p.protocol === undefined || p.protocol === "groth16") && (p.curve === undefined || p.curve === "bn128");
}

export async function verifyLogin(params: VerifyLoginParams): Promise<VerifyLoginResult> {
  // This boundary is routinely called with decoded request data. Its
  // TypeScript types cannot guarantee the runtime shape of that data.
  try {
    return await verifyLoginChecked(params);
  } catch {
    return fail("malformed_input", "malformed login input");
  }
}

async function verifyLoginChecked(params: VerifyLoginParams): Promise<VerifyLoginResult> {
  const signals = parseSignals(params.publicSignals);
  if (!signals) return fail("malformed_signals", "malformed public signals");
  if (typeof params.expectedDomain !== "string" || !params.expectedDomain) {
    return fail("invalid_expectation", "expected domain is required");
  }
  const session = params.expect?.session;
  if (!session && params.allowUnboundSession !== true) {
    return fail("invalid_expectation", "expect.session is required: without the session key, anyone holding a copy of the proof could sign in " +
      "(allowUnboundSession: true checks a proof without signing anyone in)");
  }

  // 1. The proof is bound to YOUR domain, or it is someone else's login.
  if (signals.domain_hash !== domainHash(params.expectedDomain)) {
    return fail("wrong_domain", "proof bound to a different domain");
  }

  // 2. Claim expectations.
  const want = params.expect?.holdsAtLeast;
  if (want) {
    if (typeof want.threshold !== "bigint" || want.threshold < 0n || want.threshold > MAX_U64) {
      return fail("invalid_expectation", "expected threshold must be a u64 bigint");
    }
    // Census leaves are never removed and the prover picks min_slot, so a
    // gate with no freshness bound accepts a past peak or a briefly
    // borrowed balance forever. 0n is the explicit way to accept any age.
    if (params.expect?.minSlot === undefined) {
      return fail("invalid_expectation", "holdings claim needs a freshness bound: set expect.minSlot (0n accepts snapshots of any age)");
    }
    if (signals.claim_holdings !== 1n) return fail("claim_missing", "holdings claim missing");
    let fields: { mintHi: string; mintLo: string };
    try { fields = "mint" in want ? claimMintFields(want.mint) : want; } catch { return fail("invalid_expectation", "malformed expected mint"); }
    const hi = parseField(fields.mintHi);
    const lo = parseField(fields.mintLo);
    if (hi === null || lo === null) return fail("invalid_expectation", "malformed expected mint");
    if (signals.mint_hi !== hi || signals.mint_lo !== lo) {
      return fail("wrong_mint", "claim is for a different mint");
    }
    if (signals.threshold < want.threshold) {
      return fail("threshold_too_low", "threshold below requirement");
    }
  }
  if (params.expect?.minSlot !== undefined) {
    if (typeof params.expect.minSlot !== "bigint" || params.expect.minSlot < 0n || params.expect.minSlot > MAX_U64) {
      return fail("invalid_expectation", "expected minSlot must be a u64 bigint");
    }
    // The circuit only enforces slot >= min_slot when the claim is on;
    // without it min_slot is whatever the prover typed.
    if (signals.claim_holdings !== 1n) {
      return fail("claim_missing", "minSlot is meaningless without a holdings claim");
    }
    if (signals.min_slot < params.expect.minSlot) {
      return fail("snapshot_too_old", "snapshot window too old");
    }
  }

  // 3. Session binding and expiry (replay control).
  if (session) {
    if (!(session.key32 instanceof Uint8Array) || session.key32.length !== 32) {
      return fail("invalid_expectation", "session key32 must be 32 bytes");
    }
    const max = session.maxSessionSlots ?? DEFAULT_MAX_SESSION_SLOTS;
    if (![session.expirySlot, session.currentSlot, max].every((v) => typeof v === "bigint" && v >= 0n && v <= MAX_U64)) {
      return fail("invalid_expectation", "session slots must be u64 bigints");
    }
    if (signals.session_commitment !== sessionCommitment(session.key32, session.expirySlot)) {
      return fail("wrong_session", "proof bound to a different session key or expiry");
    }
    if (session.expirySlot <= session.currentSlot) return fail("session_expired", "session expired");
    if (session.expirySlot > session.currentSlot + max) {
      return fail("session_too_long", "session expiry too far ahead");
    }
  }
  if (params.expect?.home) {
    if (!(params.expect.home instanceof Uint8Array) || params.expect.home.length !== 32) {
      return fail("invalid_expectation", "home must be 32 bytes");
    }
    if (signals.home_hash !== homeHash(params.expect.home)) {
      return fail("wrong_home", "proof bound to a different home address");
    }
  }

  // A website login grants no pocket authority. Callers that verify a
  // spending authorization must supply the owner-approved context.
  let deployment: Readonly<DeploymentManifest> | undefined;
  if (params.deployment !== undefined) {
    try { deployment = parseDeployment(params.deployment); }
    catch (e) { return fail("server_configuration", `invalid deployment manifest: ${errorMessage(e)}`); }
  }
  const pocket = params.expect?.pocket;
  const expectedContext = pocket
    ? pocketAuthorizationContext(pocket.policy, pocket.sessionKind, pocket.deployment ?? (deployment && sessionDeployment(deployment)),
      pocket.authorizationEpoch ?? 0n) : 0n;
  if (signals.authorization_context !== expectedContext) {
    return fail("wrong_authorization", "proof bound to a different authorization purpose, policy, deployment or revocation epoch");
  }

  // 4. The proof's shape, the key and where roots come from. Nothing goes over
  // the network until the proof has passed: anyone can send one that does not.
  if (!wellFormedProof(params.proof)) return fail("malformed_proof", "proof is malformed");
  // A missing key, or one from another circuit build, is the server's fault, not the proof's.
  let vk: unknown;
  try {
    vk = params.verificationKey ?? bundledLoginVerificationKey();
  } catch {
    vk = undefined;
  }
  if (typeof vk !== "object" || vk === null) {
    return fail("server_configuration",
      "login verifying key unavailable (server configuration): pass verificationKey as a parsed key object, or reinstall @ghostlink/verify");
  }
  if (deployment && verifyingKeyDigest(vk) !== deployment.verifyingKeys.login) {
    return fail("server_configuration", `the ${params.verificationKey ? "given" : "bundled"} login verifying key is not the one the deployment ` +
      "manifest names, so no proof made for that deployment can pass: set verificationKey to the key of its circuit build");
  }

  const source = params.roots ?? params.indexer;
  if (!source && !params.allowUnverifiedRoots) {
    return fail("server_configuration", "no root source configured (roots: indexer URL or function)");
  }
  if (source && typeof source !== "function") {
    try { assertSecureUrl(source, "the root source"); }
    catch (e) { return fail("server_configuration", `${errorMessage(e)}; for an indexer on a private network pass roots as a function`); }
  }

  // 5. The proof itself. A runtime that cannot run the verifier is the
  // server's fault, not the proof's.
  const wasm = (globalThis as { WebAssembly?: { CompileError: new () => Error } }).WebAssembly;
  if (typeof wasm !== "object") return verifierUnavailable("this runtime has no WebAssembly");
  let groth16: Groth16;
  try {
    groth16 = await loadGroth16();
  } catch (e) {
    return verifierUnavailable(`snarkjs failed to load: ${errorMessage(e)}`);
  }
  let valid = false;
  try {
    valid = await groth16.verify(vk, params.publicSignals, params.proof);
  } catch (e) {
    // snarkjs compiles its curve arithmetic to WebAssembly at run time.
    // Edge runtimes (Vercel Edge, Cloudflare Workers) forbid that. No proof
    // can cause these errors, so they must not be reported as a bad proof.
    if (e instanceof wasm.CompileError || e instanceof EvalError) {
      return verifierUnavailable(errorMessage(e));
    }
    return fail("malformed_proof", "proof is malformed");
  }
  if (!valid) return fail("invalid_proof", "proof failed verification");

  // 6. Roots must be known recent roots (stale-root control).
  if (source) {
    let roots: { registry: string[]; census: string[] };
    try {
      roots = typeof source === "function" ? await source() : await fetchRoots(source, params.fetchFn ?? fetch, params.requests);
    } catch (e) {
      return fail("roots_unavailable", `root source unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!Array.isArray(roots?.registry) || !Array.isArray(roots?.census)) {
      return fail("roots_unavailable", "root source returned an unexpected shape");
    }
    if (!roots.registry.some((r) => parseField(r) === signals.registry_root)) {
      return fail("unknown_root", "unknown registry root");
    }
    if (signals.claim_holdings === 1n && !roots.census.some((r) => parseField(r) === signals.census_root)) {
      return fail("unknown_root", "unknown census root");
    }
  }

  return { ok: true, appId: signals.app_id.toString() };
}

export interface LoginChallengeSignature {
  /** The proof-bound Ed25519 session key: the `expect.session.key32` you verified. */
  key32: Uint8Array;
  /** The 32-byte single-use nonce your server issued for this login. */
  nonce: Uint8Array;
  /** The client's 64-byte Ed25519 signature over `loginChallengeDigest(nonce)`. */
  signature: Uint8Array;
}

/**
 * Replay control: true when the session key signed `loginChallengeDigest(nonce)`,
 * exactly as the SDK's software (Ed25519) session signs it in `ghostlink:signIn`.
 * Pass the same key32 you bound with `verifyLogin`'s `expect.session`, and
 * consume the nonce atomically: a signature cannot tell a first use from a
 * replay. Malformed input returns false; this never throws.
 *
 * Ed25519 sessions only. A passkey (P-256) session's key32 is a hash of its
 * public key and its signature is a WebAuthn assertion, so this returns false
 * for it: verify those with a WebAuthn library against the 33-byte key (whose
 * SHA-256 must equal key32), expecting the challenge `loginChallengeDigest(nonce)`.
 */
export function verifyLoginChallenge(input: LoginChallengeSignature): boolean {
  try {
    const { key32, nonce, signature } = input;
    if (!(key32 instanceof Uint8Array) || key32.length !== 32) return false;
    if (!(nonce instanceof Uint8Array) || nonce.length !== 32) return false;
    if (!(signature instanceof Uint8Array) || signature.length !== 64) return false;
    // Anyone can sign for a small-order key; the SDK refuses such session
    // keys (and mixed-order ones), so a backend must as well.
    const point = ed25519.ExtendedPoint.fromHex(key32);
    if (point.isSmallOrder() || !point.isTorsionFree()) return false;
    // RFC 8032 encoding rules rather than ZIP-215; honest signatures pass both.
    return ed25519.verify(signature, loginChallengeDigest(nonce), key32, { zip215: false });
  } catch {
    return false;
  }
}

/**
 * The login verifying key shipped with this package, identical to
 * keys/login_vk.json. It is compiled into the module, so a bundler cannot
 * leave it out; this throws only if the build itself is broken.
 */
export function bundledLoginVerificationKey(): object {
  const key: unknown = LOGIN_VERIFICATION_KEY;
  if (typeof key !== "object" || key === null) throw new Error("bundled login_vk is missing from this build");
  return key;
}

type Groth16 = { verify(vk: object, publicSignals: string[], proof: object): Promise<boolean> };
let groth16Load: Promise<Groth16> | undefined;

/**
 * snarkjs is large, needs WebAssembly and touches browser or Node APIs as
 * it loads, so it is imported on the first proof check rather than with
 * this module. A failed import is retried on the next call.
 */
function loadGroth16(): Promise<Groth16> {
  groth16Load ??= import("snarkjs").then(
    (m) => m.groth16,
    (e: unknown) => {
      groth16Load = undefined;
      throw e;
    },
  );
  return groth16Load;
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

function verifierUnavailable(detail: string): VerifyLoginResult {
  return fail("server_configuration",
    `proof verifier unavailable on this runtime (server configuration): ${detail}. Run verifyLogin in a Node.js runtime`);
}

async function fetchRoots(
  base: string,
  fetchFn: typeof fetch,
  requests?: RequestOptions,
): Promise<{ registry: string[]; census: string[] }> {
  const get = async (tree: string): Promise<RootsResponse> => {
    const answer = await getJson(fetchFn, joinUrl(base, `/roots/${tree}`), requests);
    if (!answer.ok) throw new Error(`roots/${tree}: HTTP ${answer.status}`);
    return (answer.body ?? {}) as RootsResponse;
  };
  const [registry, census] = await Promise.all([get("registry"), get("census")]);
  return { registry: registry.roots, census: census.roots };
}
