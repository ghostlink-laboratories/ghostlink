/**
 * Server configuration from environment variables (example.env lists them).
 * Read on every request, so tests and one build can use different values.
 */
import { readFileSync } from "node:fs";
import { SOL_DECIMALS, assertSecureUrl, formatTokenAmount, parseDeployment, type DeploymentManifest } from "@ghostlink/common";
import { HANDOFF_MIN_CLAIM_AGE_SLOTS, handoffOrigin } from "@ghostlink/sdk";

export interface Gate {
  /** Base58 mint address; So11111111111111111111111111111111111111112 is native SOL. */
  mint: string;
  threshold: bigint;
  /** How old a snapshot the button asks the identity app to prove. */
  maxAgeSlots: bigint;
  /** How old a snapshot this server accepts: a little wider than maxAgeSlots, for proving and transport. */
  windowSlots: bigint;
}

export interface SiteConfig {
  /** This site's own origin, exactly as browsers report it. Proofs must be bound to it. */
  siteOrigin: string;
  /** The identity app's origin, where the sign-in popup opens. */
  identityOrigin: string;
  /** Roots come from here (your indexer), never from the browser. */
  indexer: string;
  /** The current slot comes from here (your RPC), never from the browser. */
  rpc: string;
  /** Session length the button asks for, and the longest this server accepts. */
  sessionSlots: bigint;
  maxSessionSlots: bigint;
  gate: Gate | null;
  /** The deployment you sign users in to: a mismatch with the verifying key is then reported as such. Unset on a local validator. */
  deployment?: DeploymentManifest;
  /** The login verifying key of that deployment, when it does not use the key bundled with @ghostlink/verify. */
  verificationKey?: object;
}

const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;

function slots(name: string, fallback: string): bigint {
  const value = env(name) ?? fallback;
  if (!/^[1-9][0-9]{0,8}$/.test(value)) throw new Error(`${name} must be a positive whole number of slots`);
  return BigInt(value);
}

/** https, or http on this machine: over plain http anyone on the way could answer instead of your service. */
function service(name: string, fallback: string): string {
  const value = env(name) ?? fallback;
  assertSecureUrl(value, name);
  return value;
}

function origin(name: string, fallback: string): string {
  const value = env(name) ?? fallback;
  const exact = handoffOrigin(value);
  if (!exact) throw new Error(`${name} must be an exact origin such as https://app.example.com (no path or trailing slash)`);
  return exact;
}

function jsonFile(name: string): object | undefined {
  const path = env(name);
  if (!path) return undefined;
  try { return JSON.parse(readFileSync(/*turbopackIgnore: true*/ path, "utf8")) as object; }
  catch (error) { throw new Error(`${name} (${path}) cannot be read: ${(error as Error).message}`); }
}

export function siteConfig(): SiteConfig {
  const siteOrigin = origin("SITE_ORIGIN", "http://localhost:3000");
  const identityOrigin = origin("IDENTITY_ORIGIN", "http://localhost:3001");
  if (siteOrigin === identityOrigin) throw new Error("IDENTITY_ORIGIN must differ from SITE_ORIGIN");
  const sessionSlots = slots("LOGIN_SESSION_SLOTS", "9000");
  let gate: Gate | null = null;
  const mint = env("GATE_MINT");
  if (mint) {
    const threshold = env("GATE_THRESHOLD") ?? "1";
    if (!/^[1-9][0-9]{0,19}$/.test(threshold)) throw new Error("GATE_THRESHOLD must be a whole number of base units, 1 or more");
    // A day or a little more, so that members rarely need a new public snapshot just before they sign in.
    const maxAgeSlots = slots("GATE_MAX_AGE_SLOTS", "432000");
    // The identity app refuses these too: a narrow window or an empty claim tells you who is asking, not whether they hold enough.
    if (maxAgeSlots < HANDOFF_MIN_CLAIM_AGE_SLOTS) throw new Error(`GATE_MAX_AGE_SLOTS must be at least ${HANDOFF_MIN_CLAIM_AGE_SLOTS}`);
    gate = { mint, threshold: BigInt(threshold), maxAgeSlots, windowSlots: maxAgeSlots + 1_000n };
  }
  const manifest = jsonFile("GHOSTLINK_DEPLOYMENT"), verificationKey = jsonFile("LOGIN_VERIFYING_KEY");
  return {
    ...(manifest ? { deployment: parseDeployment(manifest) } : {}),
    ...(verificationKey ? { verificationKey } : {}),
    siteOrigin,
    identityOrigin,
    indexer: service("GHOSTLINK_INDEXER_URL", "http://127.0.0.1:8787"),
    rpc: service("GHOSTLINK_RPC_URL", "http://127.0.0.1:8899"),
    sessionSlots,
    maxSessionSlots: sessionSlots,
    gate,
  };
}

const NATIVE_MINT = "So11111111111111111111111111111111111111112";

/** The gate's amount for people: whole SOL, or base units with the mint, whose decimals this site does not look up. */
export function gateAmount(gate: { mint: string; threshold: bigint | string }): string {
  const threshold = BigInt(gate.threshold);
  return gate.mint === NATIVE_MINT ? `${formatTokenAmount(threshold, SOL_DECIMALS)} SOL` : `${threshold} base units of ${gate.mint}`;
}

/** What the browser needs to render the button: public values only. */
export function buttonConfig(config: SiteConfig) {
  return {
    identityOrigin: config.identityOrigin,
    sessionSlots: config.sessionSlots.toString(),
    gate: config.gate && { mint: config.gate.mint, threshold: config.gate.threshold.toString(), maxAgeSlots: config.gate.maxAgeSlots.toString() },
  };
}
export type ButtonConfig = ReturnType<typeof buttonConfig>;
