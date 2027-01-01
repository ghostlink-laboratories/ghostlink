# @ghostlink/verify

> [!WARNING]
> This package checks Groth16 proofs over BN254, a curve that is [no longer considered safe](https://blog.ethereum.org/en/2026/12/06/bn254-security-warning). Do not let a login it accepts guard anything of value. [The plan to replace it](https://github.com/ghostlink-laboratories/ghostlink/issues/11).

Server-side verification of GhostLink login proofs. A backend checks that a zero-knowledge proof is valid, was made for **its** domain, makes the claims it asked for, and was built against tree roots it trusts. No transaction and no wallet address are involved.

```ts
import { slotsAgo } from "@ghostlink/common";
import { holdingsClaim, verifyLogin, verifyLoginChallenge } from "@ghostlink/verify";

// What your server already has: the decoded sign-in request, its single-use nonce store, and your own RPC.
declare const body: { challengeId: string; proof: object; publicSignals: string[]; key32: Uint8Array; expirySlot: bigint; signature: Uint8Array };
declare const challenges: { take(id: string): Promise<Uint8Array | undefined> };
declare const rpc: { getSlot(commitment: "confirmed"): Promise<number> };
declare const gatedMint: string; // the token mint you gate on, as a base58 address

// The 32-byte nonce you issued for this login attempt. Take it atomically (get and delete),
// so it can be used once, and refuse it after a short expiry.
const nonce = await challenges.take(body.challengeId);
const currentSlot = BigInt(await rpc.getSlot("confirmed")); // your own RPC, never the client
const { key32, expirySlot, signature } = body;

const result = await verifyLogin({
  proof: body.proof,                  // the SDK's LoginProof.snarkjsProof
  publicSignals: body.publicSignals,  // 12 decimal strings, in circuit order
  expectedDomain: "https://app.example.com",
  roots: "http://127.0.0.1:8787",     // your indexer's URL, or a function reading the on-chain root rings
  expect: {
    // optional token gate: at least 100 tokens (6 decimals) of the mint...
    holdsAtLeast: holdingsClaim(gatedMint, 100_000_000n),
    minSlot: slotsAgo(currentSlot, 433_000n), // ...in a snapshot from about the last day
    session: { key32, expirySlot, currentSlot }, // required: bind the proof to one session key
  },
});

if (!result.ok) {
  console.warn(`login refused: ${result.code}`, result.reason); // branch on the code, log the reason
} else if (nonce && verifyLoginChallenge({ key32, nonce, signature })) {
  // Replay control passed: the proof's session key signed your nonce.
  // result.appId is the user's stable, app-scoped ID: the same user always gets the same ID
  // on your site, and a different, unlinkable ID on every other site.
}
```

`key32`, `expirySlot` and `signature` come from the browser's sign-in request. After `requestLogin` or `<ContinueWithGhostLink>`, `parseHandoffSignIn` from `@ghostlink/sdk` decodes them; the [SDK guide](../sdk/README.md#add-sign-in-to-your-site) shows both sides. (The SDK's `ghostlink:signIn` wallet feature returns them as `session` and `challengeSignature`; `signInOutputToDto` encodes them.)

Try it with a real proof: [`examples/verify-login`](../../examples/verify-login/src/index.ts).

## What it checks

1. The public signals are well-formed field elements in the login circuit's order (`LOGIN_SIGNALS`).
2. The proof is bound to `expectedDomain`. A proof made for another site fails.
3. The session: the proof is bound to the session key and expiry the browser announced (`expect.session`), and the session has not expired. Optional claims: holdings of a mint at or above a threshold (which requires a minimum snapshot slot), and the user's announced home address.
4. Purpose: a website login proof cannot authorize a pocket, and a pocket authorization must match the exact policy, session kind, deployment and pocket revocation epoch (`authorizationEpoch`, default zero) you pass in `expect.pocket`.
5. The Groth16 proof verifies against the login verifying key bundled with the package (`keys/login_vk.json`, compiled into the code).
6. The registry root (and census root, for holdings claims) is one your root source recognises. An indexer lists one root per completed 150-slot bucket, the roots the programs keep for at least 128 buckets.

`verifyLogin` never throws on malformed input. It returns `{ ok: false, code, reason }`. It asks your indexer only once everything else has passed, the proof included. So a request with a changed root gets `invalid_proof`; `unknown_root` means a proof that holds, for a root your source does not know. Checking a proof takes some processor time, so limit how often one client can call your sign-in route.

## The root source

`roots` is your indexer's address (`https://`, or `http://` on this machine; a path and a trailing slash are fine) or your own function returning `{ registry, census }`. With an address, `verifyLogin` gives each answer 10 seconds and asks again after a 429 or 503 for up to 10 seconds, with growing random pauses, because an indexer answers 503 while it checks its history. Then it returns `roots_unavailable`. Change that with `requests: { timeoutMs, retryForMs, retryDelayMs }`; when a person is waiting, a few seconds is enough.

## Verify a pocket approval

A site can ask for a pocket: an account on chain, with spending rules, that the site's server may trade from ([how](../../docs/guides/bot-budget.md)). `verifyLogin` checks that approval too, with three more expectations. `parseHandoffPocket` and `pocketPolicyWithin` come from `@ghostlink/sdk`:

```ts
import { sessionDeployment, type DeploymentManifest, type Policy } from "@ghostlink/common";
import { pocketPolicyWithin, type PocketState, type parseHandoffPocket } from "@ghostlink/sdk";
import { verifyLogin } from "@ghostlink/verify";

/** True when the user with this ID approved this pocket for the key your server made for them. */
export async function approvedPocket(p: {
  approval: NonNullable<ReturnType<typeof parseHandoffPocket>>; // what the page posted
  signedIn: bigint;          // the ID your own session has for this user
  key32: Uint8Array;         // the public key from YOUR key store, never the posted one
  state: PocketState | null; // the user's pocket at your site: client.pocketState(...) through your own RPC
  currentSlot: bigint;       // from your own RPC
  proposed: Policy;          // the rules your site proposes
  deployment: DeploymentManifest;
}): Promise<boolean> {
  // An existing pocket's home, rules and epoch come from the chain; a new one's must be within your proposal.
  if (!p.state && !pocketPolicyWithin(p.proposed, p.approval.policy)) return false;
  const { home, policy } = p.state ?? p.approval;
  const result = await verifyLogin({
    proof: p.approval.proof,
    publicSignals: p.approval.publicSignals,
    expectedDomain: "https://app.example.com",
    roots: "https://indexer.example.com",
    deployment: p.deployment,
    expect: {
      session: { key32: p.key32, expirySlot: p.approval.expirySlot, currentSlot: p.currentSlot, maxSessionSlots: 216_000n },
      home,
      pocket: { policy, sessionKind: 0, deployment: sessionDeployment(p.deployment), authorizationEpoch: p.state?.authorizationEpoch ?? 0n },
    },
  });
  return result.ok && BigInt(result.appId) === p.signedIn;
}
```

What each part is for:

- `expect.session` ties the approval to your key and limits its length. `maxSessionSlots` defaults to 216,000; set it to what you asked for.
- `expect.home` is checked only when you pass it. Always pass it.
- `expect.pocket` ties the approval to the exact rules, an Ed25519 key (`sessionKind: 0`), one deployment and one epoch. Without `deployment`, here or in the manifest, the built-in development programs are assumed; without `authorizationEpoch`, zero.
- `verifyLogin` does not mind a holdings claim you did not ask for. `parseHandoffPocket` refuses an approval that has one.

There is no nonce to check. Only your server can use the approval, because only it holds the key.

## Refusal codes

A refusal carries a stable `code` beside the human-readable `reason`. Branch on the code; the reason text may be reworded.

| Code | Meaning |
| --- | --- |
| `malformed_input` | The parameters are not the expected shape (for example, decoded request data). |
| `malformed_signals` | The public signals are not 12 canonical field elements. |
| `wrong_domain` | The proof was made for another site. |
| `claim_missing` | You asked for a holdings claim (or a snapshot bound), the proof makes none. |
| `wrong_mint` | The claim is for another mint. |
| `threshold_too_low` | The proved threshold is below yours. |
| `snapshot_too_old` | The proof's snapshot bound is older than `expect.minSlot`. |
| `wrong_session` | The proof is bound to another session key or expiry. |
| `session_expired` | The session's expiry slot has passed. |
| `session_too_long` | The session expires further ahead than `maxSessionSlots`. |
| `wrong_home` | The proof is bound to another home address. |
| `wrong_authorization` | A login used as a pocket authorization or the reverse, or another policy, deployment or revocation epoch. |
| `unknown_root` | The proof holds, but its registry or census root is not one your root source knows. |
| `malformed_proof` | The proof object cannot be parsed. |
| `invalid_proof` | The Groth16 proof does not verify. |
| `invalid_expectation` | `expect.session` is missing, your `expectedDomain` or `expect` values are malformed, or a token gate lacks `minSlot`: a server bug. |
| `server_configuration` | No root source or one without https, no usable verifying key, a key that is not your deployment's, or a runtime that cannot verify (see Deploying). |
| `roots_unavailable` | The root source failed or answered in an unexpected shape; retry. |

## One claim shape

`expect.holdsAtLeast` takes a `HoldingsClaim` (`{ mint, threshold }`, from `@ghostlink/common`), the same shape the SDK proves. `holdingsClaim(mint, threshold)` builds and checks one from a base58 address or 32 bytes. The older `{ mintHi, mintLo, threshold }` form (decimal halves of the mint, from `claimMintFields(mint)`) is still accepted.

## Token gates need a freshness bound

`expect.holdsAtLeast` must come with `expect.minSlot`, the oldest census snapshot slot you accept; otherwise `verifyLogin` returns `{ ok: false }` with a reason saying so. The census tree only grows and the prover chooses the proof's `min_slot`, so without a bound a snapshot of a past peak, or of a briefly borrowed balance, would pass forever.

The census refuses a snapshot made through another program or next to any instruction other than compute-budget and snapshot instructions, so a loan taken and repaid in the snapshot's own transaction cannot inflate it. A balance borrowed in an earlier transaction and returned in a later one still records: a snapshot shows what a wallet held at one slot, not what it owns. Set thresholds that make renting the balance unprofitable, and do not gate anything irreversible on a single snapshot. A short window limits how long one borrowed balance passes, but then members take a new public snapshot for almost every visit and are easier to recognise. For signing in, about a day is usually the better trade ([why](../../docs/IDENTITY-HANDOFF.md#what-a-balance-check-tells-the-site)).

Use `slotsAgo(currentSlot, window)` from `@ghostlink/common`, with `currentSlot` from your own RPC. (A plain subtraction goes below zero on a new local validator, which `verifyLogin` refuses.) The SDK proves with `min_slot` set to its own current slot minus the claim's `maxAgeSlots`, read before proving, so make your window a little wider than the `maxAgeSlots` your clients use. With `maxAgeSlots: 432_000n` (a day or a little more), a window of `433_000n` leaves about three minutes for proving and transport. `minSlot: 0n` accepts snapshots of any age; use it only where that is a deliberate choice.

## Replay protection: `verifyLoginChallenge`

A proof and its session details are public, so a copied proof is not a login. For each attempt:

1. Issue a random 32-byte nonce and store it with a short expiry.
2. The client signs `loginChallengeDigest(nonce)` with its session key. The SDK's `ghostlink:signIn` feature does this and returns the proof, the session and the signature together.
3. Take the nonce atomically so it cannot be used twice, call `verifyLogin` with `expect.session`, then call `verifyLoginChallenge({ key32, nonce, signature })` with the same `key32`.

`verifyLogin` refuses to run without `expect.session` (`invalid_expectation`), because its answer would name a user without tying them to anyone present. If you check something that is not a sign-in, such as a proof someone published on purpose, say so with `allowUnboundSession: true`.

`verifyLoginChallenge` returns `true` only for a valid 64-byte Ed25519 signature by that 32-byte key over the domain-separated digest. It returns `false` (never throws) for wrong sizes, a different nonce, small-order keys and malformed input. It cannot know whether a nonce was used before: consuming it is your job.

It supports **Ed25519 session keys only**: the SDK's software sessions, which `client.prove` uses by default. A passkey (P-256) session's `key32` is a hash of its public key, and its signature is a WebAuthn assertion, so `verifyLoginChallenge` returns `false` for it. Verify those with a WebAuthn library: check that the 33-byte public key hashes (SHA-256) to `key32`, and expect the challenge `loginChallengeDigest(nonce)`.

## Deploying

**Module format.** The package is ESM only: `"type": "module"` and an `exports` map with `types`, `import` and `default` conditions. Use `import`, or `await import("@ghostlink/verify")` from CommonJS. TypeScript finds the types with `moduleResolution` set to `NodeNext` or `Bundler`. The legacy `node` (node10) mode does not read `exports`.

**The verifying key is part of the code.** `keys/login_vk.json` is compiled into the module. It loads with the code in Node, through bundlers and in serverless builds, so there is no file to copy. `bundledLoginVerificationKey()` returns it. The JSON file is still exported as `@ghostlink/verify/keys/login_vk.json` for tools that want it. Pass `verificationKey` only when you verify against a different circuit build on purpose. If the key is not an object, every login fails with `login verifying key unavailable (server configuration)` instead of a proof error.

**Your own deployment.** Pass your [deployment manifest](../../docs/DEPLOYMENTS.md) as `deployment`. `verifyLogin` then compares the verifying key it uses with the digest in the manifest and answers `server_configuration`, saying which key does not match, instead of refusing every user with `invalid_proof`. It is also the default deployment for `expect.pocket`.

**Run `verifyLogin` in a Node.js runtime.** Loading the package needs no Node.js built-in. The proof check runs snarkjs, which is loaded the first time it is needed and compiles its curve arithmetic to WebAssembly at run time. Some runtimes do not allow that:

- the [Next.js (and Vercel) Edge Runtime](https://nextjs.org/docs/app/api-reference/edge) disables `WebAssembly.compile` and `WebAssembly.instantiate` from a buffer;
- [Cloudflare Workers](https://developers.cloudflare.com/workers/runtime-apis/webassembly/) instantiate only pre-compiled WebAssembly modules.

On those runtimes `verifyLogin` returns `{ ok: false }` with a reason starting `proof verifier unavailable on this runtime (server configuration)`, never a proof error. `verifyLoginChallenge`, `loginChallengeDigest` and `LOGIN_SIGNALS` work there too. In Next.js, verify logins in a route handler or server action on the default Node.js runtime, not in `proxy` (middleware) or in a route with `runtime = "edge"`. Next.js also scans edge bundles for `WebAssembly.compile` and may refuse to build one that imports this package, even if `verifyLogin` is never called there.

The repository's packaging check imports the installed package as an edge runtime would see it (browser and worker export conditions, no Node.js built-ins, WebAssembly compilation refused) and expects exactly this behaviour. It has not been run on Vercel or Cloudflare themselves.

## Licensing of snarkjs

This package is Apache-2.0. It depends on [snarkjs](https://github.com/iden3/snarkjs) and its libraries, such as ffjavascript, which are GPL-3.0. Checking proofs on your own server runs snarkjs there; it does not hand snarkjs to anyone, and GPL-3.0's source-sharing conditions are about distributing ("conveying") the code. If you bundle this package into something you give to others, such as a browser bundle or a desktop app, that bundle contains snarkjs. See [LICENSING.md](../../LICENSING.md). This is a plain-language summary, not legal advice.

## Security notes

- **A proof is not a password.** Without a verified challenge, anyone holding a copy of the proof can present it until its session expires or its roots age out.
- **What a balance check gives away.** You learn that the user held at least the threshold as of a recent snapshot. Snapshots are public, so if few wallets qualify the user may be recognisable. Do not promise more than that.
- **Roots must come from a source you trust**: your own indexer or the on-chain tree accounts, never the client. `allowUnverifiedRoots` exists for tests only.
- **Fetch `currentSlot` yourself.** Never take slot numbers from the client.
- The bundled key matches the development circuits in this repository. Proofs from a different circuit build need their own verifying key.

Development networks only. See the repository [README](../../README.md) and [threat model](../../docs/THREAT-MODEL.md).
