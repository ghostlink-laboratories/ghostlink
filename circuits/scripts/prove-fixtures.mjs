/**
 * Proves the fixture inputs with the proving keys in circuits/build and
 * verifies every proof: the end-to-end check that circuit, keys and
 * fixtures agree. Writes the proofs and public signals to circuits/keys/ so
 * the Rust tests check the exact same proofs on the program side.
 *
 * Proofs are randomized, so proving the same inputs twice gives different
 * bytes. A committed proof that still verifies for the same public signals
 * is kept: a rerun changes only the fixtures whose bound values changed.
 */
import * as snarkjs from "snarkjs";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// The digests, policy bytes and context the fixtures bind come from the
// built package, as an application would compute them.
const common = await import("../../packages/common/dist/index.js");
// "dev" for the throwaway keys of scripts/build-circuits.sh, "final" for
// keys installed from a ceremony by scripts/ceremony/install.sh.
const ZKEY_SUFFIX = process.env.GHOSTLINK_ZKEY_SUFFIX ?? "dev";
if (!["dev", "final"].includes(ZKEY_SUFFIX)) throw new Error(`GHOSTLINK_ZKEY_SUFFIX must be dev or final, not ${ZKEY_SUFFIX}`);
const vectors = JSON.parse(readFileSync(join(root, "packages/common/fixtures/vectors.json"), "utf8"));
const keysDir = join(root, "circuits/keys");
mkdirSync(keysDir, { recursive: true });

const readFixture = (file) => (existsSync(join(keysDir, file)) ? JSON.parse(readFileSync(join(keysDir, file), "utf8")) : undefined);
const writeFixture = (file, value) => writeFileSync(join(keysDir, file), JSON.stringify(value, null, 2) + "\n");
const verifyingKeys = Object.fromEntries(["login", "owner"].map((name) => [name, readFixture(`${name}_vk.json`)]));

/** Proves and verifies `input`; returns `previous` when it is still a valid proof of the same signals. */
async function prove(what, circuit, input, previous) {
  const vk = verifyingKeys[circuit];
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(input,
    join(root, `circuits/build/${circuit}_js/${circuit}.wasm`), join(root, `circuits/build/${circuit}_${ZKEY_SUFFIX}.zkey`));
  if (!(await snarkjs.groth16.verify(vk, publicSignals, proof))) throw new Error(`${what}: proof did NOT verify`);
  const keep = previous?.proof && JSON.stringify(previous.publicSignals) === JSON.stringify(publicSignals)
    && (await snarkjs.groth16.verify(vk, previous.publicSignals, previous.proof));
  console.log(`${what}: proof verified (${keep ? "unchanged" : "new"})`);
  return { proof: keep ? previous.proof : proof, publicSignals };
}

/** The proof with its bytes as proofToBytes converts them, so the Rust verifier tests prove that converter correct. */
const withBytes = ({ proof, publicSignals }) => ({ proof, publicSignals,
  bytes: Object.fromEntries(Object.entries(common.proofToBytes(proof)).map(([k, v]) => [k, Buffer.from(v).toString("hex")])) });

const label = (name) => createHash("sha256").update(`ghostlink vector: ${name}`).digest();
const { login: loginFx, owner: ownerFx } = vectors.circuits;

for (const [name, fx] of [["login", loginFx], ["owner", ownerFx]]) {
  const file = `${name}_proof.json`;
  writeFixture(file, withBytes(await prove(name, name, { ...fx.public, ...fx.private }, readFixture(file))));
}

// ---- policies ------------------------------------------------------------
const fixturePolicy = common.conservativePolicy({
  oracleFeeds: vectors.policyWithFeeds.feeds.map((f) => ({
    mint: common.hexToBytes(f.mint), feedId: common.hexToBytes(f.feedId), decimals: f.decimals,
  })),
});
const speculativePolicy = { ...fixturePolicy, speculative: {
  dailyBuyCapUsdE6: 30_000_000n, maxCostExposureUsdE6: 20_000_000n, maxPositions: 2,
  baseMints: fixturePolicy.oracleFeeds.map((f) => f.mint),
} };
/** Shorter sessions, fresher prices, and SOL as the only output. */
const shorterPolicy = { ...fixturePolicy, sessionMaxSlots: 5_000n, maxPriceAgeSecs: 30, allowedOutMints: [label("sol mint")] };

// Independent Borsh encoders of the program's Change, cross-checked by the
// compiled-program tests.
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const homeChange = (home) => Buffer.concat([Buffer.from([0]), home]);
const policyChange = (p) => {
  if (p.speculative) throw new Error("no fixture proposes a speculative policy");
  return Buffer.concat([
    Buffer.from([1]), common.u64le(p.dailyCapUsdE6), common.u16le(p.maxSlippageBps), common.u64le(p.bigActionThresholdUsdE6),
    common.u64le(p.noOracleCapUsdE6), common.u64le(p.sessionMaxSlots), common.u16le(p.maxPriceAgeSecs),
    u32(p.allowedOutMints.length), ...p.allowedOutMints, u32(p.oracleFeeds.length),
    ...p.oracleFeeds.flatMap((f) => [f.mint, f.feedId, Buffer.from([f.decimals])]), Buffer.from([0]),
  ]);
};

// ---- owner proofs for the pocket's on-chain actions ----------------------
// Each binds the action's digest, reduced into the field, and an expiry on
// the cluster clock. The tests start at UNIX_T and stage changes there, so
// a proof is good for half an hour from then, or from a day later, when the
// change can be executed.
const UNIX_T = 1_800_000_000n;
const NOW = UNIX_T + 1_800n;
const NEXT_DAY = UNIX_T + 86_400n + 1_800n;
const pocket = bs58.decode(vectors.pdas.pocket.address);
const home = common.hexToBytes(vectors.identity.homeAddress);
const newHome = label("new home address");

const sweep = (to, validUntil) => ({ validUntil, digest: common.ownerSweepDigest(pocket, to, validUntil) });
const revoke = (epoch, validUntil) => ({ validUntil, digest: common.ownerRevokeDigest(pocket, epoch, validUntil) });
const propose = (change, count, validUntil) => ({ validUntil, digest: common.proposeChangeDigest(pocket, change, count, validUntil) });
const cancel = (change, id, validUntil) => ({ validUntil, digest: common.cancelChangeDigest(pocket, change, id, validUntil) });
const ownerAction = async (name, { validUntil, digest }, previous) => ({
  validUntil: validUntil.toString(),
  ...(await prove(`owner action ${name}`, "owner",
    { ...ownerFx.private, ...ownerFx.public, action_hash: common.hashToField(digest).toString() }, previous)),
});

const actionSpecs = {
  sweep: sweep(home, NOW),
  sweepNextDay: sweep(home, NEXT_DAY),
  sweepNewHome: sweep(newHome, NEXT_DAY),
  revoke: revoke(0n, NOW),
  revokeNextDay: revoke(0n, NEXT_DAY),
  revokeEpoch1: revoke(1n, NOW),
  proposeHome: propose(homeChange(newHome), 0n, NOW),
  cancel: cancel(homeChange(newHome), 0n, NOW),
  reproposeHome: propose(homeChange(newHome), 1n, NOW),
  cancelSecond: cancel(homeChange(newHome), 1n, NOW),
  proposeShorterPolicy: propose(policyChange(shorterPolicy), 0n, NOW),
  proposeOriginalPolicy: propose(policyChange(fixturePolicy), 1n, NEXT_DAY),
};
const previousActions = readFixture("owner_actions.json") ?? {};
const actions = { newHome: newHome.toString("hex") };
for (const [name, spec] of Object.entries(actionSpecs)) actions[name] = await ownerAction(name, spec, previousActions[name]);
writeFixture("owner_actions.json", actions);

// The owner of the speculative pocket returns to the conservative policy.
writeFixture("owner_speculative_policy_proof.json", await ownerAction("return to the conservative policy",
  propose(policyChange(fixturePolicy), 0n, NOW), readFixture("owner_speculative_policy_proof.json")));

// ---- login proofs for further sessions of the pocket ---------------------
// session_commitment = Poseidon(hi, lo, expiry) over the 32-byte session
// key, or SHA-256 of a 33-byte compressed P-256 one (state.rs, session_key32).
const expirySlot = BigInt(vectors.identity.expirySlot);
const sessionKey = common.hexToBytes(vectors.identity.sessionPubkey);
const login = (name, changes) => prove(`login ${name}`, "login", { ...loginFx.public, ...loginFx.private, ...changes },
  readFixture(`login_${name}_proof.json`));
const session = (key32, expiry) => ({ session_commitment: common.sessionCommitment(key32, expiry).toString() });
const authorized = (policy, kind, epoch, deployment) => ({
  authorization_context: common.pocketAuthorizationContext(policy, kind, deployment, epoch).toString(),
});

// A passkey session one slot longer than the Ed25519 fixture session: within
// one epoch the pocket wants every new session to expire after the last.
const p256Seed = label("p256 session seed");
const p256Pub = p256.getPublicKey(p256Seed, true); // compressed, 33 bytes
writeFixture("login_p256_proof.json", {
  seed: p256Seed.toString("hex"), compressedPubkey: Buffer.from(p256Pub).toString("hex"),
  ...(await login("p256", {
    ...session(createHash("sha256").update(p256Pub).digest(), expirySlot + 1n), ...authorized(fixturePolicy, 1),
  })),
});

// Real proofs for purpose/deployment refusal tests (not mutated fake proofs).
const otherDeployment = common.developmentSessionDeployment();
otherDeployment.pocketProgram = label("other pocket program");
writeFixture("login_offchain_proof.json", withBytes(await login("offchain", { authorization_context: "0" })));
writeFixture("login_other_deployment_proof.json", withBytes(await login("other_deployment",
  authorized(fixturePolicy, 0, undefined, otherDeployment))));

// The speculative pocket's first session, and its renewal once the first has run out.
writeFixture("login_speculative_proof.json", withBytes(await login("speculative", authorized(speculativePolicy, 0))));
writeFixture("login_speculative_renew_proof.json", await login("speculative_renew", {
  claim_holdings: "0", ...session(sessionKey, expirySlot + 216_000n), ...authorized(speculativePolicy, 0),
}));

// After one revoke the pocket's authorization epoch is 1. Owner software then
// authorizes a fresh session key for that epoch, here with a shorter session
// than the revoked one; earlier proofs stay dead.
const rotatedSeed = label("revoked pocket session seed");
const rotatedKey = ed25519.getPublicKey(rotatedSeed);
const afterRevokeExpiry = expirySlot - 10_000n;
writeFixture("login_after_revoke_proof.json", {
  seed: rotatedSeed.toString("hex"), sessionPubkey: Buffer.from(rotatedKey).toString("hex"),
  expirySlot: afterRevokeExpiry.toString(),
  ...(await login("after_revoke", {
    claim_holdings: "0", ...session(rotatedKey, afterRevokeExpiry), ...authorized(fixturePolicy, 0, 1n),
  })),
});

// Later sessions of the first key under the same policy. A staged change
// waits at least as many slots as this policy lets a session last, so a
// session that is live when a change is executed was renewed in between.
for (const [name, expiry] of [["renewal", expirySlot + 216_000n], ["second_renewal", expirySlot + 390_000n]]) {
  writeFixture(`login_${name}_proof.json`, {
    expirySlot: expiry.toString(),
    ...(await login(name, { claim_holdings: "0", ...session(sessionKey, expiry), ...authorized(fixturePolicy, 0) })),
  });
}

// The first session under the shorter policy: executing it raised the epoch to 1.
const shorterExpiry = 123_680_000n;
writeFixture("login_shorter_policy_proof.json", {
  expirySlot: shorterExpiry.toString(),
  ...(await login("shorter_policy", {
    claim_holdings: "0", ...session(sessionKey, shorterExpiry), ...authorized(shorterPolicy, 0, 1n),
  })),
});
process.exit(0);
