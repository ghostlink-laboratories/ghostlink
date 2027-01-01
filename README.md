<h1 align="center">GhostLink</h1>

<p align="center"><strong>Prove what an app needs. Give it only the spending authority you approve.</strong></p>

<p align="center">Private sign-in for token holders, and spending accounts with rules you set, for Solana apps and bots.<br>No wallet address in the login proof. No private key handed to the bot.</p>

<p align="center">
  <a href="https://github.com/ghostlink-laboratories/ghostlink/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/ghostlink-laboratories/ghostlink/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue.svg"></a>
  <img alt="Solana · Anchor 0.32" src="https://img.shields.io/badge/Solana-Anchor%200.32-9945FF.svg">
  <img alt="Groth16 · circom" src="https://img.shields.io/badge/ZK-Groth16%20%C2%B7%20circom-111111.svg">
  <img alt="Status: experimental" src="https://img.shields.io/badge/status-experimental%20%C2%B7%20local%20validator-orange.svg">
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#words-you-will-meet">Concepts</a> ·
  <a href="#packages">Packages</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="https://demo.ghostlink.software">Devnet demo</a> ·
  <a href="https://ghostlink.software">Website</a> ·
  <a href="CONTRIBUTING.md">Contribute</a> ·
  <a href="https://github.com/ghostlink-laboratories/ghostlink/discussions">Discussions</a> ·
  <a href="https://x.com/Ghostlink_labs">X</a> ·
  <a href="https://t.me/ghostlink_labs">Telegram</a>
</p>

---

GhostLink lets people sign in to a site by proving something about their Solana wallet, such as "I hold at least 100 of this token", without sending the site their wallet address. It can also give an app or a bot a separate on-chain account with a spending limit, so nobody has to hand over a wallet key.

## What you can build with it today

**1. Private sign-in for token holders.** Your site shows a "Continue with GhostLink" button. The user approves in a separate window, their device makes a zero-knowledge proof, and your server checks it. Your server learns a user ID that is the same on every visit and different on every other site. It can also learn that the user holds enough of a token, without receiving the wallet address or the exact balance. [Build it](#add-private-sign-in-to-a-site).

**2. App pockets with spending rules.** A pocket is an on-chain account for one user at one app. The owner sets a daily limit, a slippage limit, the tokens allowed and how long a session lasts. A bot signs trades with a temporary key: it cannot withdraw, raise its own limits or change where the money returns. Money leaves only through a trade inside those rules, or back to the owner's home address. The owner can stop the bot at any time. [Build it](#give-a-bot-a-budget-not-your-keys).

> [!WARNING]
> **Experimental. Not for real funds.**
>
> - **The curve under our proofs is no longer considered safe.** Every proof here uses BN254, and the Ethereum Foundation [said on 6 December 2026](https://blog.ethereum.org/en/2026/12/06/bn254-security-warning) to treat it as insecure. If it breaks, anyone could forge a proof and sign in as someone else, or act as a pocket's owner. We are replacing it: [the plan, and where you can help](https://github.com/ghostlink-laboratories/ghostlink/issues/11).
> - **No external security audit** has been done of the circuits, the programs or the SDK.
> - **Development proving keys.** They come from a single-party setup, so whoever ran it could forge proofs.
> - **Local and test networks only.** The code on `main` runs on a local validator out of the box. We run one [public demo on devnet](docs/DEPLOYMENTS.md#the-public-devnet-demo) for trying the sign-in with a test wallet. It is not a service to build on, and there is no mainnet deployment. You can [create your own](docs/DEPLOYMENTS.md) with your own program keys; the SDK and the services refuse public clusters without such a deployment manifest.
>
> See [project status](#project-status) for what is tested and what is missing.

## Quickstart

Check a real zero-knowledge login proof. It takes a few minutes, nearly all of it installing and building. You need Node 22.16 or newer (or Node 24) and pnpm 10; `corepack enable` installs the pinned version. On Windows, if `corepack enable` fails with `EPERM`, run it once in an administrator terminal, or install pnpm with `npm install -g pnpm@10.33.2`.

```bash
git clone https://github.com/ghostlink-laboratories/ghostlink.git
cd ghostlink
corepack enable
pnpm install --frozen-lockfile
pnpm -r build
pnpm --filter @ghostlink/example-verify-login start
```

```text
GhostLink login verification: a real Groth16 proof with no wallet address inside

ok    valid proof for this site                   accepted, app user ID 128256...5697
ok    replayed on another site                    rejected: proof bound to a different domain
ok    site demands 200 tokens, proof shows 100    rejected: threshold below requirement
ok    same proof two days later: snapshot too old rejected: snapshot window too old
ok    someone else's session key                  rejected: proof bound to a different session key or expiry
ok    built against an unknown tree               rejected: unknown registry root
ok    tampered public signal                      rejected: proof failed verification
ok    the browser signs the server's nonce        accepted: this is the login
ok    copied proof, nonce signed by another key   rejected: the proof's session key did not sign it
```

Next:

- **Click through a sign-in in your browser.** The [Next.js guide](docs/guides/nextjs-login.md) runs a site, an identity app and a local validator from a fresh clone.
- **See a bot sign a trade it cannot change.** `pnpm --filter @ghostlink/example-bot-session start` runs the [bot example](examples/bot-session/src/index.ts) offline.
- **Run the whole system on a local validator** (Linux or WSL with the Solana toolchain, see [setup](docs/SETUP.md)). Proving needs circuit files that are too large for Git, so download the development ones, which match the committed verifying keys:

  ```bash
  node scripts/proving-artifacts.mjs fetch   # development proving files from the v0.1.0 release, checked by SHA-256
  bash scripts/build-programs.sh
  bash scripts/localnet-e2e.sh               # register → snapshot → consent → prove → open → fund → trade → recover
  ```

  To build the circuits and your own development keys instead (needs circom), see [fresh local proving setup](docs/SETUP.md#fresh-local-proving-setup).

## Words you will meet

| Word | What it means |
| --- | --- |
| **Identity** | A secret made on the user's device from two wallet signatures over a fixed text, and a passkey if the user chose one. A wallet registers one identity, once, for good. Only the user's **identity app** ever holds it. |
| **Identity app** | The page where the user approves sign-ins, on its own web address. Sites open it in a small window. One [reference app](examples/identity-app) is included. |
| **Home** | The address a pocket's money goes back to. It is public, like everything in a pocket's record. |
| **Pocket** | An on-chain account for one user at one app, with spending rules. |
| **Session** | A temporary key and its end time. A login is tied to a session key in the browser. A bot trades with a session key until it expires or the owner revokes it. |
| **Census** | A public on-chain list of balance snapshots: this wallet held this much of this token at this moment. A user takes a snapshot before proving a balance. |
| **Witness** | The private input that shows an identity or a snapshot is on the public list, for the user's device to prove with. It is never sent to a site. |

## Add private sign-in to a site

These are the two halves of a sign-in. The package check compiles every example in this file. [`examples/nextjs-login`](examples/nextjs-login) is the complete site, and [`@ghostlink/react`](packages/react/README.md) has the button ready-made. Before a user can sign in, they register once in the identity app, and take a snapshot there if you ask for a balance.

**In the browser,** inside a click handler. Your page never holds the user's identity.

```ts
import { requestLogin } from "@ghostlink/sdk";
import { hexToBytes } from "@ghostlink/common";

const gate = { mint: "So11111111111111111111111111111111111111112", threshold: 1_000_000_000n, maxAgeSlots: 432_000n }; // at least 1 SOL, a day or so ago at most

async function post(path: string, body: unknown): Promise<Record<string, string>> {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`sign-in refused (${response.status})`);
  return response.json();
}

async function continueWithGhostLink(): Promise<void> {
  // Opens the identity app at once, so pop-up blockers allow it, and resolves when the user approves.
  const login = await requestLogin({ identityOrigin: "https://id.example.com", claim: gate });
  const { challengeId, nonce } = await post("/api/nonce", {});
  await post("/api/verify", { challengeId, ...await login.signChallenge(hexToBytes(nonce!)) });
}
```

**On your server.** The proof says "registered, and held at least 1 SOL in a recent snapshot".

```ts
import { slotsAgo } from "@ghostlink/common";
import { parseHandoffSignIn } from "@ghostlink/sdk";
import { holdingsClaim, verifyLogin, verifyLoginChallenge } from "@ghostlink/verify";

declare const nonces: { take(challengeId: string): Promise<Uint8Array | undefined> }; // single use: get and delete in one step
declare function currentSlotFromYourRpc(): Promise<bigint>;                            // never from the browser

const site = "https://app.example.com";                                                // your page's origin, from your configuration

/** `origin` is the request's `Origin` header. */
async function signIn(origin: string | null, body: { challengeId: string }): Promise<string | null> {
  if (origin !== site) return null;                    // sent by another site's page
  const nonce = await nonces.take(body.challengeId), request = parseHandoffSignIn(body);
  if (!nonce || !request) return null;
  const { key32, expirySlot, signature } = request, currentSlot = await currentSlotFromYourRpc();
  const result = await verifyLogin({
    proof: request.proof, publicSignals: request.publicSignals,
    expectedDomain: site,
    roots: "http://127.0.0.1:8787",                    // your indexer or the on-chain root rings; never the browser
    expect: {
      session: { key32, expirySlot, currentSlot },     // ties the proof to the browser's session key
      holdsAtLeast: holdingsClaim(gate.mint, gate.threshold),
      minSlot: slotsAgo(currentSlot, 433_000n),        // how old a snapshot you accept: a little wider than maxAgeSlots
    },
  });
  if (!result.ok) return null;                         // result.code says why: "wrong_domain", "snapshot_too_old", ...
  // A copied proof is not a login: the proof's session key must also have signed your nonce.
  return verifyLoginChallenge({ key32, nonce, signature }) ? result.appId : null;
}
```

`result.appId` is the user's ID at your site. Nothing in it points to the wallet or to the user's IDs elsewhere.

Check `Origin` on the nonce route too. Anyone can get a valid proof for their own identity, so without this check another site could sign your visitor in to somebody else's account without the visitor noticing.

### What this does not hide

- **A balance check narrows things down.** Snapshots are public. The site learns that you hold at least a certain amount as of a recent snapshot, so your crowd is the wallets that took a recent snapshot of that token above that amount. If they are few, you may be recognisable. That is why both sides refuse a threshold of zero and a window shorter than 9,000 slots, about half an hour.
- **Timing can point to your wallet.** Registering and taking a snapshot are public and name your wallet. If you do either in the middle of a sign-in, the site can look up which wallets did so between its request and your answer. If you need a new snapshot for every visit, it can also compare who took one each time. Register and take snapshots ahead of time, not when you sign in.
- **How sites can help.** Ask for a snapshot from the last day (432,000 slots) or longer, as the examples do, so that members rarely need a new one. The price is that the balance can be that old: a member may have sold since. This makes matching harder. It does not make it impossible.
- **Opening a pocket is public.** The pocket's on-chain record shows your ID at that site next to the home address. Anyone, the site included, can then connect the two, and can group pockets that share a home. Use a fresh home address that you use for nothing else.
- **The identity app is trusted completely.** It holds the identity. Run your own, or use one you trust.

The [threat model](docs/THREAT-MODEL.md) and [identity handoff](docs/IDENTITY-HANDOFF.md#what-this-does-not-protect-against) have the full list.

## Give a bot a budget, not your keys

The owner approves in an app they trust, which holds the identity; the bot only ever has its own session key.

```ts
import { sessionPublicKey, signIntent, softwareSession, SESSION_KIND_ED25519, type DerivedIdentity, type GhostLink } from "@ghostlink/sdk";
import { conservativePolicy } from "@ghostlink/common";

declare const client: GhostLink, identity: DerivedIdentity;     // set up as in the SDK guide, in the owner's own app
declare const witness: Awaited<ReturnType<GhostLink["witness"]>>;
declare const home: Uint8Array;                                 // a fresh address of the owner's: it becomes public
declare const usdcMint: Uint8Array, solMint: Uint8Array;
declare const usdcFeedId: Uint8Array, solFeedId: Uint8Array;    // 32-byte Pyth feed IDs of the two tokens

// Bot: create a session key and share only its public half.
const bot = softwareSession();
const request = sessionPublicKey(SESSION_KIND_ED25519, bot.key32);

// Owner: review the bot, the rules, the home address and the end time, then approve.
const policy = conservativePolicy({
  dailyCapUsdE6: 50_000_000n,                                   // at most $50 a day
  // The pocket values every trade with these prices. A policy without at least two priced tokens can never trade, so it is refused.
  oracleFeeds: [{ mint: usdcMint, feedId: usdcFeedId, decimals: 6 }, { mint: solMint, feedId: solFeedId, decimals: 9 }],
});
const authorization = await client.authorizeSession({ identity, witness, session: request, policy, home,
  expirySlot: (await client.currentSlot()) + 50_000n });
const pocket = client.pocketFor(authorization, home, policy);
await client.openSession(authorization, pocket);                // the relayer pays; waits for confirmation

// Bot: sign exact trades. The Pocket program checks the signature, the rules and what was delivered.
const signed = await signIntent(pocket, bot, { nonce: 1n, inMint: usdcMint, inMax: 25_000_000n, outMint: solMint,
  outMin: 160_000_000n, deadlineSlot: (await client.currentSlot()) + 500n });
```

Take each feed ID from [Pyth's list of sponsored feeds](https://docs.pyth.network/pro/sponsored-feeds): the program reads prices only from those accounts.

To stop the bot and get the money back, the owner needs only the identity. It works after the bot's key is lost or stolen:

```ts
import { associatedTokenAddress } from "@ghostlink/sdk";

await client.submitOwnerAction(await client.proveOwnerAction({ identity, witness, action: "revoke" }));  // stops the bot
const sweep = await client.proveOwnerAction({ identity, witness, action: "sweep" });                     // everything goes home
// Throws SweepIncompleteError, naming the accounts, if one of them could not be swept.
await client.submitOwnerAction(sweep, { tokenPairs: [{ source: associatedTokenAddress(pocket.address, usdcMint), mint: usdcMint }] });
```

The [SDK guide](packages/sdk/README.md) covers each step, the errors and the options, and [`services/e2e/src/run.ts`](services/e2e/src/run.ts) makes the same calls against a local validator. [`@ghostlink/bot`](packages/bot/README.md) adds Telegram authentication, encrypted key storage, durable nonces and order recovery. Read the [integration guide](docs/INTEGRATIONS.md) for what your side must still do, and [owner recovery](docs/OWNER-RECOVERY.md) for policy changes and lost replies.

## How it works

Proofs are Groth16 over BN254, a curve we are [replacing](https://github.com/ghostlink-laboratories/ghostlink/issues/11). The user's device makes them. A site's server checks a login off-chain; the Solana programs check pocket actions on-chain.

```mermaid
sequenceDiagram
    autonumber
    participant Bot as Bot or app
    participant Owner as Owner's device
    participant Relayer
    participant Pocket as Pocket program
    participant Solver
    Bot->>Owner: session public key and requested policy
    Note over Owner: The wallet signs a fixed message, so the secret is derived on the device.<br/>A Groth16 proof binds identity, policy, session key, expiry and deployment.
    Owner->>Relayer: proof and public inputs
    Relayer->>Pocket: open_session_v2 verifies the proof on-chain
    Owner->>Pocket: deposit test funds
    Bot->>Solver: intent signed by the session key
    Solver->>Pocket: fill_begin, route, fill_end in one transaction
    Note over Pocket: Checks signature, nonce, deadline, policy, oracle price<br/>and delivered output. Any failure reverts the whole trade.
    Owner->>Pocket: revoke, sweep home or timelocked policy change at any time
```

| Layer | What it is |
| --- | --- |
| [Registry program](programs/registry/) | Appends each wallet's identity commitment to a depth-26 Poseidon Merkle tree, once. No admin, no updates. |
| [Census program](programs/census/) | Permissionless token-balance snapshots in a second tree, so holdings can be proved without naming the wallet. |
| [Pocket program](programs/pocket/) | Per-app accounts that verify login and owner proofs, enforce the policy and settle intents atomically. Withdrawals only ever go home. |
| [Verifier crate](programs/verifier/) | Groth16 verification over Solana's alt_bn128 syscalls, Poseidon, Merkle frontier and root ring. Linked into the programs. |
| [Circuits](circuits/) | `login` (membership, app-scoped ID, optional holdings claim, session and policy binding) and `owner` (ownership plus an exact action). |
| [Services](services/) | Reference indexer, relayer, solver, Solana Actions endpoint and watcher, with durable state and crash recovery. |

The TypeScript encoders, Rust programs and circom circuits share one set of [test vectors](packages/common/fixtures/vectors.json), so any byte-level drift between them fails CI.

## Packages

| Package | What it gives you |
| --- | --- |
| [`@ghostlink/sdk`](packages/sdk/) | Identity derivation, proofs, session keys, pockets, intents, funding checks and a durable relayer client |
| [`@ghostlink/verify`](packages/verify/) | Server-side login proof verification with domain, claim, freshness, session, root and challenge-signature checks |
| [`@ghostlink/prover-wasm`](packages/prover-wasm/) | In-browser Groth16 prover with pinned artifact hashes, run in a Web Worker or on the calling thread |
| [`@ghostlink/react`](packages/react/) | An unstyled `ContinueWithGhostLink` button for sites, and a provider and hook for identity apps |
| [`@ghostlink/bot`](packages/bot/) | Node.js bot backend: Telegram authentication, owner consent, encrypted session keys and durable orders |
| [`@ghostlink/common`](packages/common/) | Canonical encodings, Poseidon hashes, Merkle trees, PDAs and the cross-language vectors |
| [`@ghostlink/service-kit`](services/shared/) | Instruction builders, account and event decoders and RPC failover, used by the bot backend and the services |

The packages are not on npm yet. Build installable archives with checksums from source:

```bash
pnpm pack:sdk        # writes artifacts/sdk/*.tgz and SHA256SUMS
pnpm test:package    # installs the archives into a clean project and checks them
```

## Project status

| Piece | State |
| --- | --- |
| Programs, circuits, SDK and services (V2 protocol) | Built and tested. CI runs more than 590 automated tests: TypeScript, Rust, LiteSVM program flows, circuits, runnable examples and installed-package checks |
| Full journey on a local validator | Passing: register, snapshot, consent, prove, open, fund, trade and recover |
| [Sign-in demo](https://demo.ghostlink.software) | Live on devnet, running this version (V2) with its own [identity app](https://id.ghostlink.software). Use a spare wallet. [What it is and is not](docs/DEPLOYMENTS.md#the-public-devnet-demo) |
| [Earlier V1 app](https://app.ghostlink.software) | Live on devnet with test tokens, running the earlier V1 deployment. [Walkthrough](docs/WALKTHROUGH.md) |
| Self-hosted deployments | Supported: generate keys, build, deploy and configure from one [deployment manifest](docs/DEPLOYMENTS.md), then run the five services with one [script](docs/SELF-HOSTING.md). Tested on a local validator with fresh program IDs |
| Sign-in for any site | A reference [identity app](examples/identity-app) and a [popup handoff](docs/IDENTITY-HANDOFF.md): a site adds a button and never holds the user's identity. [Next.js guide](docs/guides/nextjs-login.md) |
| A budget for a site's bot | A site can ask for a pocket in the same window, and its server opens it ([guide](docs/guides/bot-budget.md)). New. The whole journey has run against a local validator, never on a public chain |
| Releases | [v0.2.1](https://github.com/ghostlink-laboratories/ghostlink/releases/tag/v0.2.1): package archives. The development proving files are the ones of [v0.1.0](https://github.com/ghostlink-laboratories/ghostlink/releases/tag/v0.1.0). [Changelog](CHANGELOG.md). Not on npm yet |
| Mainnet | Not yet |

**On the way to mainnet:**

- [x] Policy-bound V2 authorization: each proof commits to the exact policy, session kind and deployment
- [x] Bot backend with Telegram authentication, encrypted keys and crash-safe order recovery
- [x] Experimental single-hop Jupiter/Raydium route, tested on a local fork
- [x] Spam-resistant root history and snapshot fees ([ADR 0005](docs/adr/0005-census-spam-resistance.md)); pinned oracle prices, rolling daily caps, revoke epochs and frozen-token recovery ([ADR 0006](docs/adr/0006-pocket-hardening.md))
- [x] Trusted-setup [ceremony tooling](docs/CEREMONY.md), rehearsed end to end
- [ ] npm releases with provenance ([release process](RELEASING.md))
- [ ] Replace BN254 in every proof ([the plan](https://github.com/ghostlink-laboratories/ghostlink/issues/11)). Until then there will be no trusted-setup ceremony and no mainnet
- [ ] External security audit of the circuits, programs and SDK
- [ ] Token-2022 support, more routes, copy-trading and DCA triggers
- [ ] Python, Rust and Go clients ([help wanted](https://github.com/ghostlink-laboratories/ghostlink/labels/help%20wanted))
- [ ] Capped mainnet pilot

The full checklist, with the evidence each gate needs, is in [mainnet readiness](docs/MAINNET-READINESS.md).

## Documentation

| Start here | |
| --- | --- |
| [Next.js guide](docs/guides/nextjs-login.md) | Add private sign-in to a site, from a fresh clone |
| [Give a bot a budget](docs/guides/bot-budget.md) | Ask a signed-in user for a pocket your server can trade from |
| [Setup](docs/SETUP.md) | Toolchain, building, testing and the local stack |
| [Examples](examples/) | Four runnable programs, two of them offline |

| Build with it | |
| --- | --- |
| [SDK guide](packages/sdk/README.md) · [verify](packages/verify/README.md) · [React](packages/react/README.md) · [bot backend](packages/bot/README.md) | The packages, with examples that are compiled in the package check |
| [Identity handoff](docs/IDENTITY-HANDOFF.md) | The protocol between a site and an identity app, and its limits |
| [Integration guide](docs/INTEGRATIONS.md) | What GhostLink guarantees, and what your integration must do |
| [Owner consent](docs/OWNER-CONSENT.md) · [owner recovery](docs/OWNER-RECOVERY.md) | Approving bots, revoking them and getting funds back |
| [Transaction recovery](docs/TRANSACTION-RECOVERY.md) | Handling timeouts and uncertain submissions safely |

| Understand and run it | |
| --- | --- |
| [Threat model](docs/THREAT-MODEL.md) | Trust boundaries, assumptions and known limits |
| [Design decisions](docs/adr/) | Why the protocol works the way it does |
| [Deployments](docs/DEPLOYMENTS.md) | Running GhostLink under your own program IDs, on a local validator, devnet or mainnet |
| [Self-hosting](docs/SELF-HOSTING.md) | Running the five services for your deployment, from a fresh clone |
| Operations | [Indexer](docs/INDEXER-OPERATIONS.md) · [relayer](docs/RELAYER-OPERATIONS.md) · [solver](docs/SOLVER-OPERATIONS.md) · [Actions](docs/ACTIONS-OPERATIONS.md) · [watcher](docs/WATCHER-OPERATIONS.md) · [RPC](docs/RPC-OPERATIONS.md) · [backup and restore](docs/BACKUP-RESTORE.md) |

## Contributing

GhostLink is early, and contributions shape it. Good places to start: the [examples](examples/), issues labelled [`good first issue`](https://github.com/ghostlink-laboratories/ghostlink/labels/good%20first%20issue), tests for authorization and recovery paths, and integrations such as language clients or DEX adapters. Read [CONTRIBUTING.md](CONTRIBUTING.md) to get set up, and follow the [code of conduct](CODE_OF_CONDUCT.md).

If GhostLink is useful to you, a star helps other developers find it.

## Security

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md), never in a public issue. Open source makes the code inspectable. It is not an audit.

## License

The protocol, circuits, SDKs, services and docs are [Apache-2.0](LICENSE). Some dependencies are not: snarkjs and circomlib are GPL-3.0. The GhostLink name and logo are covered by the [brand policy](BRAND_POLICY.md), the four documentation screenshots have [their own terms](docs/media/screenshots/LICENSE.md), and the hosted application's source is not part of this repository. [LICENSING.md](LICENSING.md) explains the boundaries.
