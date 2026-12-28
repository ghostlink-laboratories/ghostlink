/**
 * Verify a real GhostLink zero-knowledge login proof, the way a website backend would.
 *
 * The proof was produced by the login circuit for a test identity and is committed at
 * circuits/keys/login_offchain_proof.json. It proves that its owner is registered and held at
 * least 100 tokens of a given mint in a census snapshot taken at or after its public min_slot.
 * The wallet address is not in it.
 *
 * Run it:  pnpm --filter @ghostlink/example-verify-login start
 */
import { createPrivateKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { holdingsClaim, loginChallengeDigest, verifyLogin, verifyLoginChallenge, type VerifyLoginErrorCode, type VerifyLoginParams } from "@ghostlink/verify";

const repo = new URL("../../../", import.meta.url);
const readJson = (path: string) => JSON.parse(readFileSync(new URL(path, repo), "utf8"));

const fixture = readJson("circuits/keys/login_offchain_proof.json");
const vectors = readJson("packages/common/fixtures/vectors.json");
const signals = vectors.circuits.login.public;

// Production code reads the recent roots from the on-chain tree accounts or a trusted indexer.
// Never take them from the client: a proof against a tree nobody recognises proves nothing.
const trustedRoots = async () => ({ registry: [signals.registry_root], census: [signals.census_root] });

// The census only grows, so an old snapshot (a past peak, a briefly borrowed balance) stays
// provable forever. The site decides how old a snapshot it accepts. A day or more is kinder to members:
// a snapshot is public, and one just before every sign-in makes them easier to recognise. Production code
// reads currentSlot from its own RPC; here the chain is pretended to be half an hour past the proof's bound.
const maxAgeSlots = 432_000n; // a day of Solana slots, or a little more
const currentSlot = BigInt(signals.min_slot) + 9_000n;
// The token gate: at least 100 tokens (6 decimals) of the fixture mint.
const holdsAtLeast = holdingsClaim(Buffer.from(vectors.census.mint, "hex"), 100_000_000n);
// The session key and expiry the browser announced. The proof is bound to both.
const session = { key32: new Uint8Array(Buffer.from(vectors.identity.sessionPubkey, "hex")), expirySlot: BigInt(vectors.identity.expirySlot), currentSlot };

const login: VerifyLoginParams = {
  proof: fixture.proof,
  publicSignals: fixture.publicSignals,
  expectedDomain: "https://app.example.com",
  roots: trustedRoots,
  expect: { holdsAtLeast, minSlot: currentSlot - maxAgeSlots, session },
};

const tampered = [...login.publicSignals];
tampered[3] = "1"; // app_id: try to log in as a different user

// `reject` is the code each bad login must fail with, so a case cannot pass by failing for
// some other reason. Servers branch on the code; the reason is for people.
const cases: { label: string; request: VerifyLoginParams; reject?: VerifyLoginErrorCode }[] = [
  { label: "valid proof for this site", request: login },
  {
    label: "replayed on another site",
    request: { ...login, expectedDomain: "https://evil.example.com" },
    reject: "wrong_domain",
  },
  {
    label: "site demands 200 tokens, proof shows 100",
    request: { ...login, expect: { ...login.expect, holdsAtLeast: { ...holdsAtLeast, threshold: 200_000_000n } } },
    reject: "threshold_too_low",
  },
  {
    label: "same proof two days later: snapshot too old",
    request: { ...login, expect: { ...login.expect, minSlot: currentSlot + 864_000n - maxAgeSlots, session: { ...session, currentSlot: currentSlot + 864_000n } } },
    reject: "snapshot_too_old",
  },
  {
    label: "someone else's session key",
    request: { ...login, expect: { ...login.expect, session: { ...session, key32: new Uint8Array(randomBytes(32)) } } },
    reject: "wrong_session",
  },
  {
    label: "built against an unknown tree",
    request: { ...login, roots: async () => ({ registry: ["42"], census: [signals.census_root] }) },
    reject: "unknown_root",
  },
  { label: "tampered public signal", request: { ...login, publicSignals: tampered }, reject: "invalid_proof" },
];

console.log("GhostLink login verification: a real Groth16 proof with no wallet address inside\n");
let failures = 0;
const report = (label: string, asExpected: boolean, outcome: string) => {
  if (!asExpected) failures++;
  console.log(`${asExpected ? "ok  " : "FAIL"}  ${label.padEnd(43)} ${outcome}`);
};
for (const { label, request, reject } of cases) {
  const result = await verifyLogin(request);
  report(label, reject === undefined ? result.ok : !result.ok && result.code === reject,
    result.ok ? `accepted, app user ID ${result.appId.slice(0, 6)}...${result.appId.slice(-4)}` : `rejected: ${result.reason}`);
}

// A proof can be copied, so on its own it is not a login. The server also sends a random nonce, once,
// and the session key the proof is bound to must sign it. The browser holds that key; here it is a test key.
const nonce = new Uint8Array(randomBytes(32));
const answer = (key: KeyObject) => verifyLoginChallenge({ key32: session.key32, nonce, signature: new Uint8Array(sign(null, loginChallengeDigest(nonce), key)) });
const seed = Buffer.from(vectors.identity.sessionSeed, "hex");
const sessionKey = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]) });
report("the browser signs the server's nonce", answer(sessionKey), "accepted: this is the login");
const copied = answer(generateKeyPairSync("ed25519").privateKey);
report("copied proof, nonce signed by another key", !copied, "rejected: the proof's session key did not sign it");
console.log(
  failures === 0
    ? "\nThe app user ID is stable for this site and unlinkable across sites. The proof is bound to its domain."
    : `\n${failures} case(s) did not behave as expected.`,
);
// snarkjs keeps its curve worker threads alive, so exit explicitly.
process.exit(failures === 0 ? 0 : 1);
