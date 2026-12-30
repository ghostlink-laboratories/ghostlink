# Add "Continue with GhostLink" to a Next.js site

This guide takes you from a fresh clone to signing in to a Next.js site on a local validator. The site never handles anyone's identity: a separate identity app, on its own origin, opens in a popup, asks the user to approve, and sends the site a zero-knowledge login proof bound to the site's origin. The site's server checks the proof and gets a stable ID for the user, different at every site. Its signals show no wallet and nothing that points to the user's IDs elsewhere.

You will run four things:

| What | Where | Port |
| --- | --- | --- |
| Local validator and the reference services (indexer, relayer, solver, Actions) | Linux or WSL | 8899, 8787, 8788, 8789, 8790 |
| The identity app, [`examples/identity-app`](../../examples/identity-app) | any terminal | 3001 |
| The starter site, [`examples/nextjs-login`](../../examples/nextjs-login) | any terminal | 3000 |
| A browser | | |

Development networks only. The proving keys made below come from a single-party development setup; never use them with real funds. The protocol between the site and the identity app is described in [IDENTITY-HANDOFF.md](../IDENTITY-HANDOFF.md).

## 1. Clone and build

You need Node 22 or 24, pnpm 10.33.2, and for the local stack the Solana and Anchor toolchains and circom listed in [SETUP.md](../SETUP.md).

```sh
git clone https://github.com/ghostlink-laboratories/ghostlink.git
cd ghostlink
pnpm install --frozen-lockfile
pnpm -r build
```

`pnpm -r build` also builds both examples with `next build`, so a successful build means they compile.

## 2. Get proving files and build the programs

Download the development proving files into `circuits/build` (the identity app proves with these), then build the programs. On Windows, run the shell script in WSL.

```bash
node scripts/proving-artifacts.mjs fetch   # checked by SHA-256 against circuits/keys/proving-artifacts.json
bash scripts/build-programs.sh
```

To build the circuits and your own keys instead, follow [Fresh local proving setup](../SETUP.md#fresh-local-proving-setup) in a disposable branch.

The `.wasm` and `.zkey` files stay in `circuits/build`, which is not committed. The identity app serves them to the browser itself on a local validator (the route `/circuits/[name]`), so you never copy them anywhere.

## 3. Start the local stack

On Linux or in WSL, from the repository root:

```sh
GHOSTLINK_KEEP_RUNNING=1 bash scripts/localnet-e2e.sh
```

It starts a fresh validator, runs the end-to-end journey, and then leaves the validator and services running on 127.0.0.1: RPC 8899, indexer 8787, relayer 8788, solver 8789, Actions 8790. Wait for `Local demo stack running`. Stop it with Ctrl+C when you are done. (WSL forwards these loopback ports to Windows, so the apps below can run on either side.)

## 4. Start the identity app

In a second terminal:

```sh
cd examples/identity-app
cp example.env .env.local   # every value already points at the local stack; IDENTITY_DEV_WALLET=1 adds a test wallet
pnpm dev                    # http://localhost:3001
```

`.env.local` is never committed (the repository ignores `.env.*`). The example file documents every variable: the deployment manifest, the indexer, relayer and RPC, the proving artifact URLs and their SHA-256 pins, the app's display name, the fixed identity domain and the longest session it grants. A mistake is shown on the page in plain words, and nothing else runs until it is fixed.

Open http://localhost:3001 and set up an identity:

1. **Connect a wallet.** Any browser wallet that supports the Wallet Standard works, because the app only asks it to sign messages. Or choose **Development wallet**: a key kept in this browser's storage, offered on a local validator only.
2. **Get 2 test SOL** (local validator only). The relayer registers only wallets that hold a little SOL, and the starter can gate on SOL.
3. **Choose how to protect the identity**, before it exists. **Protect with a passkey** makes the identity need your wallet's signature *and* a passkey on this device, so a fake page that tricks you into signing once cannot take it. If you lose that passkey, the identity is gone for good: there is no reset. **Continue without a passkey** uses the wallet's signature alone. The choice is final once the identity is registered, because a wallet registers once. For this walkthrough, either is fine; a passkey needs a browser and device that support its PRF extension. Then the wallet signs a fixed sign-in message for `localhost:3001` twice; the identity is computed from that signature in this page and kept in memory only.
4. **Register this identity.** The wallet signs the registration message; the relayer pays and submits it.
5. Optional: **Take snapshot** of native SOL, if you turn on the token gate below. Snapshots are public.

A registration (or snapshot) can be proved within a minute after it confirms, once its root-history bucket ends.

Real users should do both ahead of time, as here, and not in the middle of a sign-in. Both are public and name the wallet, so a site could look up which wallets registered or took a snapshot while it was waiting for an answer.

## 5. Start the site

In a third terminal:

```sh
cd examples/nextjs-login
cp example.env .env.local
pnpm dev                    # http://localhost:3000
```

To make it members-only, uncomment the three `GATE_*` lines in `.env.local` (at least 1 SOL, in a snapshot from about the last day) and restart `pnpm dev`.

`GATE_MAX_AGE_SLOTS` is a trade-off. With a short window, members must take a new public snapshot before almost every visit, and the site could compare who took one each time. With a day (432,000 slots, the default here) or longer they rarely need to, but the balance can be that old: a member may have sold since. The least both sides accept is 9,000 slots, about half an hour.

## 6. Sign in

Open http://localhost:3000 and press **Continue with GhostLink**.

1. A popup opens on http://localhost:3001/handoff and shows **http://localhost:3000** as the site asking, what it will receive and for how long. That address comes from the browser, not from anything the site sent.
2. Connect the same wallet and unlock the identity in the popup (the popup is a new page, so the wallet signs again).
3. Press **Approve and sign in to localhost:3000**. The popup proves on your device, sends the proof to the site and is closed by it.
4. The site fetches a nonce, signs it with the session key the proof is bound to, and posts everything to its verification route. You land on **You are signed in** with your ID for this site.

Sign out and in again: the ID is the same. A site on any other origin gets a different ID for the same identity, and nothing in the two IDs shows that they belong together (the check in [Check it without a browser](#check-it-without-a-browser) signs in at a second origin to show it).

Things to try: **Decline** in the popup, or close it, and the site shows that you did not go ahead; block pop-ups for localhost:3000 and the button tells you to allow them. Connect a wallet that never registered: the popup tells you, and the site is not told. Whatever goes wrong in the popup, the site hears only that the sign-in was not completed, or that a service is not available.

That is all the popup sends. It does not hide what you then do in public. If you register that wallet, or take a snapshot, and approve the same request straight away, the site can look up which wallets did so in between. The popup says this next to both. Register or take the snapshot, and sign in at another time.

## How the site does it

Three small pieces, all in [`examples/nextjs-login`](../../examples/nextjs-login):

**The button** ([`components/sign-in.tsx`](../../examples/nextjs-login/components/sign-in.tsx)), a client component:

```tsx
"use client";
import { hexToBytes } from "@ghostlink/common";
import { ContinueWithGhostLink } from "@ghostlink/react";

declare const router: { push(path: string): void };                         // useRouter() from "next/navigation"
declare function post(path: string, body?: unknown): Promise<Record<string, string>>; // throws unless the server said yes

export const SignIn = () => (
  <ContinueWithGhostLink
    identityOrigin="http://localhost:3001"
    onSignIn={async (login) => {
      const { challengeId, nonce } = await post("/api/ghostlink/nonce");
      await post("/api/ghostlink/verify", { challengeId, ...await login.signChallenge(hexToBytes(nonce!)) });
      router.push("/signed-in");
    }}
  />
);
```

The button opens the popup inside the click (so pop-up blockers allow it), generates the session key in this page and keeps its private half here. `login` holds the proof, its public signals, the expiry and the session key; `signChallenge` signs the server's nonce with that key.

**The nonce route** ([`app/api/ghostlink/nonce/route.ts`](../../examples/nextjs-login/app/api/ghostlink/nonce/route.ts)) returns a random 32-byte nonce and an ID the server signed over it. Nothing is stored, so asking for nonces cannot fill the server up. A nonce expires after two minutes.

**The verification route** ([`app/api/ghostlink/verify/route.ts`](../../examples/nextjs-login/app/api/ghostlink/verify/route.ts), logic in [`lib/sign-in.ts`](../../examples/nextjs-login/lib/sign-in.ts)) runs on the Node.js runtime and, in order:

1. refuses requests whose `Origin` is not this site (login CSRF), and a body larger than a sign-in can be, before reading it;
2. decodes the body with `parseHandoffSignIn`;
3. opens the challenge ID: this server signed it, and it has not expired;
4. calls `verifyLoginChallenge` with the announced key, the nonce and the signature;
5. marks the nonce used, so it works once, whatever happens next;
6. reads the current slot from **its own RPC**;
7. calls `verifyLogin` with `expectedDomain` set to **its own origin** from configuration, roots from **its own indexer**, `expect.session` set to the same key and expiry (and the token gate, if configured);
8. creates a session whose cookie expires no later than the proof's session.

The cheap checks come first. They stop requests from other sites' pages, malformed and oversized bodies, expired nonces and repeats before those cost anything. They do not stop a determined caller: anyone can fetch a nonce and sign it with a key of their own, and such a request does reach the RPC, and may reach the indexer and the proof check. `Origin` does not help there, because only browsers are sure to send the true one. So put a rate limit per client in front of both routes; the starter has none of its own.

Nothing the browser says about the origin, the slot or the roots is trusted. The ID it stores is `verifyLogin`'s `appId`, shown in base58.

## Check it without a browser

With the stack from step 3 running:

```sh
pnpm --filter @ghostlink/example-nextjs-login e2e
```

registers a fresh wallet, runs the identity app's approval code and these route handlers against the validator with a real proof (the popup is simulated with two message-passing windows), checks that replays, another site's proof, a refusal and an unmet token gate fail, then has the site ask for a pocket, opens it through the site's own routes, and exercises the identity app's revoke and sweep on it. `pnpm --filter @ghostlink/example-nextjs-login test` runs the route tests offline with the repository's published fixture proof, and `pnpm --filter @ghostlink/example-identity-app test` checks the identity app's screens, what it sends to a site when a sign-in fails, and its settings.

## Next

The starter has one more page, off by default, that asks a signed-in user for a budget a bot can trade with: [give a bot a budget from your website](bot-budget.md).

## Before you go beyond a local validator

- Run your own identity app on a dedicated https origin, or use one you trust completely: it holds every user's identity. Keep its Content Security Policy and do not give it a `Cross-Origin-Opener-Policy` of `same-origin`.
- Set the identity app's `IDENTITY_DOMAIN` once and never change it: identities depend on it. The app requires it off a local validator.
- Use https for every service address. Both apps refuse `http://` except on this machine.
- Pin the proving artifacts (`LOGIN_WASM_SHA256`, `LOGIN_ZKEY_SHA256`) and use a deployment manifest ([DEPLOYMENTS.md](../DEPLOYMENTS.md)). Name the same manifest as `GHOSTLINK_DEPLOYMENT` in the site's settings: a verifying key that does not belong to it is then reported as your configuration fault, not as a bad proof.
- With more than one server process, share the starter's challenge key, its set of used nonces and its sessions between them. The set needs an atomic "add if absent".
- Limit requests per client at your proxy, on the nonce route and the verification route. Anyone can pass the cheap checks with a key of their own, and each request that does can cost an RPC read, an indexer read and a proof check.
- Set `SITE_ORIGIN` to the exact address users open, and keep `verifyLogin` on a Node.js runtime.
- Read [what the handoff does not protect against](../IDENTITY-HANDOFF.md#what-this-does-not-protect-against) and the [threat model](../THREAT-MODEL.md).
