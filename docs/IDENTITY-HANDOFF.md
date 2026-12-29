# Identity handoff

**Protocol version 1.** How a website offers "Continue with GhostLink" without ever holding the user's identity secret: it opens an identity app, on another origin, in a popup; the user approves there; the identity app answers with a login proof bound to the website's origin and to a session key the website generated. In the same window a website can [ask for a pocket](#asking-for-a-pocket): an account on chain, with spending rules, that the website's server can trade from. Reference code: `requestLogin`, `requestPocket`, `listenForHandoffRequest`, `parseHandoffSignIn` and `parseHandoffPocket` in [`packages/sdk/src/handoff.ts`](../packages/sdk/src/handoff.ts), the buttons in [`@ghostlink/react`](../packages/react/README.md), the [reference identity app](../examples/identity-app) and the [starter site](../examples/nextjs-login). Decision records: [ADR 0008](adr/0008-identity-handoff.md) and, for pockets, [ADR 0010](adr/0010-pocket-approval-through-the-handoff.md). Walkthroughs: [Next.js login guide](guides/nextjs-login.md), [give a bot a budget](guides/bot-budget.md).

Development networks only, like the rest of the repository. The protocol has not been independently reviewed.

## Why a separate origin

The identity secret is derived from a wallet signature over a fixed message that names one identity domain, and the registry accepts one registration per wallet. Every site using a deployment therefore shares one identity, and whoever holds its secret can compute the user's ID at every site, which is what the per-site IDs are meant to keep unlinkable. So the secret must live in one place that is not any of the sites: the identity app, on its own origin. The browser's same-origin policy keeps the sites out of it, and `postMessage` is the only channel between them.

## Roles

- **Site**: any web page that wants to sign users in. It never sees the secret, the wallet address or the Merkle witnesses.
- **Identity app**: a page on the deployment's identity origin (for example `https://id.example.com`) that derives the identity from the user's wallet, keeps it in memory, proves on the device and shows the consent screen. It is trusted completely by the user: see [what this does not protect against](#what-this-does-not-protect-against).
- **Backend**: the site's server. It issues single-use nonces and verifies with [`@ghostlink/verify`](../packages/verify/README.md) against its own RPC and indexer.

## Flow

1. In a click handler the site calls `requestLogin({ identityOrigin })`. Synchronously, before anything awaits, it generates an Ed25519 session key pair (or uses the one it is given) and opens `identityOrigin + "/handoff"` with `window.open`, in a popup named after a fresh random request ID.
2. The identity app loads. If `window.opener` is null it shows "nothing to approve" and stops. Otherwise it starts listening and posts `ready` to its opener.
3. The site receives `ready` from the window it opened, at `identityOrigin`, and posts its `login-request` to that window with `targetOrigin` set to `identityOrigin`.
4. The identity app accepts the first well-formed request whose `event.source` is its `window.opener`. The requesting origin is `event.origin`. It shows that origin, what the site will learn and for how long, and arms its Approve button after the request has been visible in a focused window for one second.
5. On approval it gathers the witness, reads the current slot, proves `login` for exactly `event.origin` with the site's public session key and an expiry of at most its own limit, checks its own proof against the request, and posts `login-result` to `window.opener` with `targetOrigin` set to the requesting origin. A refusal or a failure is posted the same way.
6. The site checks the answer (below) and closes the popup. It fetches a nonce from its backend, signs `loginChallengeDigest(nonce)` with the session key and sends the proof, the public signals, the session public key, the expiry and the signature. The backend runs `verifyLogin` (domain = its own origin, session = that key and expiry, roots from its indexer, current slot from its RPC) and `verifyLoginChallenge`, consuming the nonce once.

## Messages

Every message is a structured-clone object with `protocol: "ghostlink-handoff"`, `version: 1` and `type`. Numbers that can exceed 2^53 are decimal strings; byte strings are lowercase hex or base58 as stated.

| Type | Direction | Fields besides protocol, version, type | `targetOrigin` | Receiver acts on it only if |
| --- | --- | --- | --- | --- |
| `ready` | identity app → opener | `accepts?`: the requests this app answers, a list of `"login"` and `"pocket"`. Absent, it answers logins only | `"*"` (it says nothing about the user, and the opener already knows it opened the window) | `event.source` is the popup this request opened and `event.origin === identityOrigin`. Another `version` ends the request as `unsupported_version`; a pocket request ends as `unsupported_request` unless `accepts` names `"pocket"`. The request is sent up to 5 times (popup reloads), always the same one. |
| `login-request` | site → popup | `id`: 64 hex (32 random bytes). `request.sessionKeyHex`: 64 hex, an Ed25519 public key that is not small-order. `request.sessionSlots`: decimal, 1 to 216000. `request.claim?`: `{ mint: base58 32-byte address, threshold: decimal u64, at least 1, maxAgeSlots: decimal u64, at least 9000 }` | `identityOrigin` | `event.source === window.opener`; `event.origin` passes the origin rules and differs from the identity app's own; every field is well-formed; it is the first such request this page received. Anything else is ignored, except that a well-formed request whose claim is below those minimums is answered with `request_refused` and shown to the user as refused. |
| `login-result` | identity app → opener | `id`; `result.proof`: Groth16 proof JSON (`pi_a`, `pi_b`, `pi_c` decimal strings, `protocol: "groth16"`, `curve: "bn128"`); `result.publicSignals`: 12 canonical decimal field elements; `result.expirySlot`: decimal u64 | the requesting origin | `event.source` is the popup, `event.origin === identityOrigin`, `id` matches, the request was sent. Then the binding checks below: a correlated answer that fails them ends the request as `invalid_response`. |
| `login-refused` | identity app → opener | `id` | the requesting origin | as for `login-result`; ends the request as `refused` |
| `login-error` | identity app → opener | `id`; `code`: 1–40 of `[a-z_]`; the SDK sends only `not_completed`, `unavailable` or `request_refused`. `message`: at most 300 characters; the SDK sends one fixed sentence per code | the requesting origin | as for `login-result`; ends the request as `failed` with `identityCode` |

`login-refused` and `login-error` also answer a pocket request. Its own two messages are [below](#pocket-messages).

The site's binding checks on a result, before it reports success: `domain_hash` equals `domainHash(location.origin)`; `session_commitment` equals `Poseidon(sessionKey, expirySlot)` for the key this request sent; `home_hash` is the hash of the zero home (a login must not bind the wallet); `authorization_context` is 0 (a login, not a pocket authorization); and the holdings claim is present with the requested mint and at least the requested threshold when one was asked for, and absent otherwise. The identity app runs the same checks before it posts (`request.approve` throws instead of sending). The Groth16 proof itself is verified only by the backend, which has the verifying key and trusted roots.

The backend receives (`HandoffSignInBody`, decoded by `parseHandoffSignIn`):

| Field | Used for |
| --- | --- |
| `proof`, `publicSignals` | `verifyLogin({ proof, publicSignals, ... })` |
| `key32Hex`, `expirySlot` | `expect.session.key32` and `expirySlot`; `verifyLoginChallenge`'s `key32` |
| `signatureHex` | `verifyLoginChallenge`'s `signature`, over `loginChallengeDigest(nonce)` |

plus whatever the site adds, such as the `challengeId` naming its nonce.

## Outcomes on the site

`requestLogin` resolves with a `HandoffLogin`, and `requestPocket` with a `HandoffPocket`. Both reject with a `HandoffError` whose `code` is one of:

| Code | When |
| --- | --- |
| `popup_blocked` | `window.open` returned null. Call `requestLogin` directly in a click handler. |
| `closed` | The popup was closed before an answer arrived (checked every 400 ms, with a 300 ms grace for an answer already in flight). |
| `refused` | The user declined. |
| `failed` | The identity app did not complete the login. `identityCode` is one of the [three codes below](#what-a-site-learns-from-a-failure); `message` is its fixed sentence. |
| `timeout` | No answer within `timeoutMs` (default five minutes). The popup is closed. |
| `aborted` | The caller's `AbortSignal` fired. The popup is closed. |
| `unsupported_version` | The identity app announced another protocol version. |
| `unsupported_request` | The identity app answers logins only, and you asked for a pocket. Nothing was sent to it. |
| `invalid_response` | A correlated answer was not what was asked: a login for this origin, this key and this claim, or a pocket that passes [the site's checks](#what-the-site-checks). |
| `invalid_request` | The options were refused before anything was opened, for example a claim with `threshold` 0 or `maxAgeSlots` below 9,000, or pocket rules that could never trade. |

After any outcome the listener is removed, so duplicate and late messages are never processed.

### What a site learns from a failure

The user reads the real reason in the identity app. The site gets one of three codes, each with one fixed sentence (`HANDOFF_FAILURE_TEXT`):

| `identityCode` | Sentence | Covers |
| --- | --- | --- |
| `not_completed` | "The sign-in was not completed. The sign-in window told you why." | Everything about the user: no registration, a snapshot that is missing or too low, a wrong wallet, an unexpected error. The site cannot tell them apart. |
| `unavailable` | "The sign-in service is not available right now. Please try again later." | A service that did not answer. It says nothing about the user. |
| `request_refused` | "The sign-in service does not accept this request: a token gate needs a threshold above zero and a snapshot age of at least 9000 slots." | The request itself, before anyone was asked. |

`request.fail(code)` takes one of these codes and nothing else, so an error text, which can contain the wallet's address or a service address, has no way to the site. The reference app sends a code only when the user gives up, and says on screen what the site was told.

A pocket request gets the same three codes, with sentences of its own (`HANDOFF_POCKET_FAILURE_TEXT`). `not_completed` covers everything about the user, and that includes whether they have a pocket already. `request_refused` covers the proposal: rules that are malformed, outside the program's limits or could never trade, a token whose decimals or price feed are wrong, or a session longer than the app allows. It is the same answer for every user.

## What a balance check tells the site

With a `claim`, the site learns that the user held at least the threshold in a snapshot no older than the window it asked for. It does not receive the wallet, the balance or which snapshot. But snapshots are public: who took one, of which token, how much and when. The user is hidden only among the wallets that took a recent enough snapshot above the threshold, not among everyone registered. If that is a handful of wallets, the site may be able to tell which one it is.

Two rules on both sides stop a request from making that crowd arbitrarily small or meaningless: `threshold` is at least 1, and `maxAgeSlots` is at least `HANDOFF_MIN_CLAIM_AGE_SLOTS`, 9,000 slots or about half an hour. They do not make a small crowd large.

Time narrows the crowd too. Registering and taking a snapshot are public events that name the wallet. If the user does either between the site's request and the answer, the site can look up which wallets did so in those minutes. And if members need a new snapshot for nearly every visit, the site can compare who took one each time, and may recognise a member that way. So:

- **Sites: ask for a day (432,000 slots) or longer.** The login proof and `verifyLogin` accept any window. Members then need fewer new snapshots, and there are fewer to compare. The trade-off is that the balance can be that old: the member may have sold since, or borrowed it for the snapshot. Do not use one sign-in to allow anything that cannot be undone. Opening a pocket with a claim is different: the program accepts a window of at most 9,000 slots.
- **Users: register and take snapshots ahead of time,** not in the middle of a sign-in.
- **Identity apps: say so** on the consent screen of a balance check and wherever the user can register or take a snapshot. The reference app does, and its home page suggests the tokens sites have asked about.

This makes matching harder. It does not make it impossible: a snapshot is still public, and a small crowd is still small. The site also chooses the token. If few people take snapshots of it, the crowd is small whenever they take them.

For every request with a claim, the consent screen must say in plain words that a small crowd may give the user away, and show the amount in whole tokens when the mint's decimals are known.

## Asking for a pocket

A pocket is an account on chain that belongs to one user at one site. It holds what the user puts in. A session key can trade from it within rules the program enforces, and money leaves only to the user's home address. A site that runs a bot asks for one like this:

1. The site's server makes an Ed25519 key pair for the user who is signed in. It keeps the private half and gives the page the public half.
2. In a click handler the page calls `requestPocket({ identityOrigin, deployment, sessionKey, sessionSlots, policy })`. The window opens as for a login.
3. The identity app looks up, through its own chain connection, whether this user already has a pocket at this origin. If not, the user enters a home address and sees the proposed rules, and may lower the daily limit. If so, the pocket's own home and rules apply, and the proposal is not used.
4. On approval it proves for exactly `event.origin`, with the site's public key, the home, the rules, the deployment and the pocket's current epoch. It reads the chain again after proving, and sends nothing if the pocket changed meanwhile.
5. The page checks the answer and posts `pocket.toBody()` to its server. Nothing is on chain yet.
6. The server verifies the approval, opens the pocket through a relayer, and reads the account back. The [guide](guides/bot-budget.md) has the code.

### Pocket messages

| Type | Direction | Fields besides protocol, version, type | `targetOrigin` | Receiver acts on it only if |
| --- | --- | --- | --- | --- |
| `pocket-request` | site → popup | `id`: 64 hex. `request.sessionKeyHex`: as for a login. `request.sessionSlots`: decimal, 1 to the policy's `sessionMaxSlots`. `request.policy`: the proposed rules as a `PolicyDto`, with no unknown field | `identityOrigin` | as for `login-request`. One page answers one request of either kind. A request with a valid `id` whose key, length or rules are not acceptable is answered with `request_refused` and shown to the user as refused. An app that offers no pockets ignores it |
| `pocket-result` | identity app → opener | `id`; `result`: `proof`, `publicSignals` and `expirySlot` as for a login, `home` (base58), `policy` (`PolicyDto`), `authorizationEpoch` (decimal), `created` (boolean) | the requesting origin | as for `login-result`, then the checks below |

A pocket request has no field for an origin, a home address, a wallet or an existing pocket. The browser, the user and the chain supply those. A site that sends one anyway has no effect: the field is ignored, and inside the rules it makes the request malformed.

### What the site checks

`requestPocket` accepts an answer only if all of this holds, and ends as `invalid_response` otherwise. The identity app runs the same checks before it posts.

- `domain_hash` is this origin, and `session_commitment` is the key this request sent with the expiry in the answer.
- `home_hash` is the home in the answer. The home is not empty, not the session key and not the pocket itself.
- `authorization_context` is exactly the rules in the answer, an Ed25519 session, this deployment and the epoch in the answer.
- For a new pocket (`created`), the epoch is 0 and the rules are the proposed ones, or the same with a lower daily limit. For an existing pocket the rules are its own. They can differ from the proposal, and can be wider: show the user what `pocket.policy` says, not what you proposed.
- The proof makes no holdings claim.
- With `currentSlot`, the session has not expired and is no longer than asked. Without it the page cannot tell. The server always must.

The page's checks catch mistakes early. They are not the decision, because the page cannot verify the proof and the browser can be told anything. The server decides:

- It takes the session key from its own store, not from what was posted, and compares `verifyLogin`'s `appId` with the user who is signed in.
- If the pocket exists, it takes `home`, `policy` and `authorizationEpoch` from the chain. If not, it takes them from the approval, checks the rules with `pocketPolicyWithin(proposed, approved)` and uses epoch 0.
- It calls `verifyLogin` with `expect.session` (including `maxSessionSlots`), `expect.home`, `expect.pocket` and its `deployment`. See [`@ghostlink/verify`](../packages/verify/README.md#verify-a-pocket-approval).
- After the relayer answers, it reads the pocket from the chain and compares the session key and expiry. The relayer's word is not the result.

There is no nonce to sign. The approval is for a key only the server holds, so a copy of it is of no use to anyone else.

### Rules for the identity app

The site is not trusted with any of this. An identity app that offers pockets must:

- show the exact origin, and arm Approve the same way as for a login;
- read the pocket, its home, rules and epoch from a chain connection of its own, before and after proving, and treat a failed read as a reason to stop, never as "no pocket";
- ask the user for the home of a new pocket. Recommend a fresh address, and say that the home and the user's ID at this site become public together. Refuse the pocket itself, the session key, a program and an address that is not a wallet when it can be told. Warn when it is the wallet the identity was registered with;
- let the user lower the daily limit and never raise it;
- refuse a session longer than its own limit;
- compare the decimals in the rules with the token's own account. The program takes them from the rules, so a wrong number makes every dollar limit wrong. Refuse a Token-2022 mint, which no pocket can hold. For tokens the app knows, compare the price feed as well. Name a token by its symbol only from the app's own list, and show the address of every other;
- show, in dollars, percent, hours and minutes: the daily limit, the most in one trade, the tokens, the worst price, how old a price may be, how long the session lasts, and what the site can and cannot do. Show every limit that is signed, for every set of rules, and round a time up, never down;
- say that an approval for a new pocket cannot be taken back until the site has opened the pocket. Until then there is nothing on chain to end. The approval runs out by itself, and a second one does not replace the first;
- mark tokens it does not know and tokens without a price as separate risks, with their own totals;
- say that trades inside the rules can lose money.

The reference app does all of this ([`lib/pocket.ts`](../examples/identity-app/lib/pocket.ts), [`components/handoff-pocket.tsx`](../examples/identity-app/components/handoff-pocket.tsx)). It offers pockets only when its owner circuit is configured, because without it nobody could end a session or get money back there.

### What a site learns from an approval

The user's ID at this site, which a sign-in already gives; the home address; the pocket's address, rules and epoch; and whether it was new. Everything except "it was new" becomes public when the pocket opens. The site does not learn the wallet, unless the user chooses it as home.

## What a pocket tells everyone

If the user opens a pocket at the site, its on-chain record shows the user's ID at that site next to the home address its funds return to. Anyone can read it, the site included, and pockets with the same home can be grouped. The consent screen says so, and recommends a home address used for nothing else.

## Origin rules

- An acceptable origin is exactly what browsers serialize as `location.origin` and `MessageEvent.origin`: `https://host[:port]`, or `http://` on `localhost`, `*.localhost`, `127.0.0.1` or `[::1]` for development (`handoffOrigin`). Opaque origins (`"null"`), paths, trailing slashes, credentials and other schemes are refused.
- The identity app takes the requesting origin **only** from `event.origin` of a message whose `event.source` is its `window.opener`. No field in the request names an origin, and extra fields are ignored. A message from another window, a frame inside the opener, or a different origin is ignored.
- It proves for exactly that origin (`client.forOrigin(event.origin)`), shows exactly that origin, and posts every answer with `targetOrigin` set to exactly that origin, never `"*"`. If the opener has navigated to another origin meanwhile, the browser drops the answer.
- The site posts its request only to the window it opened, with `targetOrigin` set to `identityOrigin`, and accepts messages only from that window at that origin.
- The identity origin must differ from the site's: `requestLogin` refuses to run on the identity origin, and the identity app ignores requests from its own origin.

## Where the session key lives, and why

The site generates the Ed25519 session key pair in its own page (`softwareSession()`), sends only the 32-byte public key, and keeps the private key in memory. The proof binds that key and the expiry (`session_commitment`). The site signs its backend's nonce itself, after the handoff.

For a pocket the key usually belongs to a bot, so the site's **server** makes the pair and the page passes on the public half. A private key that can trade for hours has no place in a page.

- The private key never crosses an origin, so nothing secret travels through `postMessage` in either direction.
- The identity app never sees the backend's nonce. It cannot be used as a signing oracle for a site, and a stolen `login-result` is useless without the site's key: the backend requires a fresh signature by the bound key.
- The alternative, an identity-app key, would require either sending a private key across origins or having the identity app sign each site's nonce, which adds a message type and lets any page that can open the identity app request signatures over chosen data.
- Passkey (P-256) session keys are not offered through the handoff, because `verifyLoginChallenge` checks Ed25519 only.

## Deployment requirements

Identity app:

- Serve it on a dedicated origin that hosts nothing else, over https.
- Send `Content-Security-Policy` with `frame-ancestors 'none'`, and `X-Frame-Options: DENY`, on every response (the reference app does). The consent screen must never render inside another page.
- Do not send `Cross-Origin-Opener-Policy: same-origin` or `same-origin-allow-popups`; the reference app sends `unsafe-none`. Either of the others severs `window.opener`: the app could not learn who is asking, and the site would see the window as closed at once.
- Pin the proving artifacts (`LOGIN_*_SHA256`).
- Send a full Content Security Policy, so that injected markup can neither run code nor send the identity anywhere. The reference app does, for every request (`proxy.ts`): scripts only with that response's nonce, `connect-src` limited to the configured indexer, relayer, RPC and artifact hosts, `worker-src 'self' blob:` for the prover, and nothing else.
- Set `IDENTITY_DOMAIN` once and keep it. The wallet signs a text naming that host, so another host derives another identity, and a wallet registers only once. The reference app refuses to run without it on a public cluster.
- Offer a passkey before the user registers, and say what losing it means: it becomes part of the identity for good, and it belongs to the host the app is served from. It cannot be added to an identity that is already registered.
- Use https for every service address. The SDK and the reference app accept `http://` on this machine only.

Site:

- `Cross-Origin-Opener-Policy: same-origin-allow-popups` is compatible; `same-origin` is not (every sign-in ends as `closed`).
- Verify on a Node.js server runtime with your own RPC and indexer, consume each nonce exactly once, and check the `Origin` header of the sign-in POST against your own origin (login CSRF: see below).

## Popup blockers and fallbacks

`requestLogin` opens the popup before its first `await`, so browsers treat it as part of the click. A site must call it directly from the click handler, not after fetching something; fetch the nonce after the handoff (the session key signs it then). `<ContinueWithGhostLink identityOrigin=…>` does this.

If the popup is blocked, the call rejects with `popup_blocked` and the button shows "The browser blocked the sign-in window. Allow pop-ups for this site and try again." **No other fallback is supported**: there is no redirect flow, because carrying a proof back through a URL needs registered return addresses, leaks the proof into history and logs, and is a different protocol. Mobile browsers that open the popup as a new tab keep `window.opener` and work the same way; in-app browsers that drop the opener show the identity app's "nothing to approve" page, and the site eventually reports `closed` or `timeout`.

## Example

The site, in a click handler:

```ts
import { requestLogin, HandoffError } from "@ghostlink/sdk";
import { hexToBytes } from "@ghostlink/common";

/** Posts to your server. A refusal throws, so nobody looks signed in when the server said no. */
async function post(path: string, body: unknown): Promise<Record<string, string>> {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`sign-in refused (${response.status})`);
  return response.json();
}

async function continueWithGhostLink(): Promise<void> {
  try {
    // Opens the popup synchronously; resolves once the user approves.
    const login = await requestLogin({ identityOrigin: "https://id.example.com" });
    const { challengeId, nonce } = await post("/api/nonce", {});
    await post("/api/verify", { challengeId, ...await login.signChallenge(hexToBytes(nonce!)) });
  } catch (error) {
    if (error instanceof HandoffError && error.code === "popup_blocked") { /* ask the user to allow pop-ups */ }
    throw error;
  }
}
```

Its backend:

```ts
import { parseHandoffSignIn } from "@ghostlink/sdk";
import { verifyLogin, verifyLoginChallenge } from "@ghostlink/verify";

// Your single-use nonce store (get and delete atomically) and your own RPC's current slot.
declare const nonces: { take(challengeId: string): Promise<Uint8Array | undefined> };
declare function currentSlotFromYourRpc(): Promise<bigint>;

const siteOrigin = "https://app.example.com"; // this site's own origin, from configuration

/** `origin` is the request's `Origin` header. */
async function verifyHandoffSignIn(origin: string | null, json: { challengeId: string }): Promise<string | null> {
  if (origin !== siteOrigin) return null; // login CSRF: see "What this does not protect against"
  const nonce = await nonces.take(json.challengeId);
  const signIn = parseHandoffSignIn(json);
  if (!nonce || !signIn) return null;
  const currentSlot = await currentSlotFromYourRpc();
  const result = await verifyLogin({
    proof: signIn.proof,
    publicSignals: signIn.publicSignals,
    expectedDomain: siteOrigin,
    roots: "http://127.0.0.1:8787",           // your indexer
    expect: { session: { key32: signIn.key32, expirySlot: signIn.expirySlot, currentSlot } },
  });
  if (!result.ok) return null;
  return verifyLoginChallenge({ key32: signIn.key32, nonce, signature: signIn.signature }) ? result.appId : null;
}
```

The identity app's handoff page (the reference app adds the consent screen around this):

```ts
import { GhostLink, listenForHandoffRequest, type DerivedIdentity, type HandoffLoginRequest } from "@ghostlink/sdk";

declare const identityClient: GhostLink;        // GhostLink.init({ ..., chain, prover }) on the identity origin
declare const unlockedIdentity: DerivedIdentity; // deriveIdentity(...) after the user connected their wallet
declare const walletKey: Uint8Array;
declare function showConsent(origin: string, request: HandoffLoginRequest): Promise<boolean>;
declare function showProblem(error: unknown): Promise<void>; // the user reads the reason here; resolves when they give up

listenForHandoffRequest({
  async onRequest(request) {
    // request.origin is MessageEvent.origin of a message from window.opener: show it, prove for it.
    if (!await showConsent(request.origin, request)) return request.refuse();
    try {
      const witness = await identityClient.witness({ identity: unlockedIdentity, wallet: walletKey, mint: request.claim?.mint });
      const currentSlot = await identityClient.currentSlot();
      const authorization = await identityClient.forOrigin(request.origin).authorizeLogin({
        identity: unlockedIdentity, witness, claim: request.claim, currentSlot,
        session: request.session, expirySlot: currentSlot + (request.sessionSlots < 9_000n ? request.sessionSlots : 9_000n),
      });
      request.approve({ proof: authorization.proof, expirySlot: authorization.expirySlot }); // posts to request.origin only
    } catch (error) {
      await showProblem(error);
      request.fail("not_completed"); // one fixed sentence; the error itself stays in this window
    }
  },
});
```

## Security argument

The claims, and why each holds given the browser's guarantees (`MessageEvent.origin` and `source` are set by the browser; `postMessage` with a specific `targetOrigin` is delivered only to a window currently at that origin; the same-origin policy isolates the identity origin's memory and storage):

1. **A page cannot obtain a proof for another site's origin.** The identity app proves only for `event.origin` of an accepted request, which the browser sets to the sending page's real origin; no request field is consulted. A page at `evil.example` that opens the identity app gets a consent screen and, at most, a proof bound to `domainHash("https://evil.example")`, which every other site's `verifyLogin` refuses (`wrong_domain`).
2. **A third party cannot inject a request or read an answer.** Requests count only from `window.opener`, so another tab, a frame or a window that found the popup's name cannot inject one; the popup's name contains 64 random bits and only the opener holds its reference. Answers go to the opener with `targetOrigin` = the requesting origin, so if the opener navigated elsewhere the answer is dropped. The site accepts answers only from the popup object it opened at `identityOrigin`, matching its random request ID, so another window cannot forge a refusal or a result.
3. **Nothing secret leaves the identity origin.** On success the only data sent to the site is a Groth16 proof, its 12 public signals (which never include the wallet address: the home is the zero home and the identity commitment is not a signal) and an expiry slot; for a pocket also the home address, the rules and the epoch, all of which the pocket's account publishes. On failure it is one of three codes with its fixed sentence. The SDK test suite and the local end-to-end check search every message the site receives for the secret, the commitment and the wallet address.
4. **A captured answer is not a login.** The proof binds the site's session public key and expiry. The backend accepts it only together with a fresh signature by that key over a nonce it issued and consumes once. The private key never leaves the site's page.
5. **Consent cannot be clicked through blindly.** The identity app refuses to be framed (`frame-ancestors 'none'`, `X-Frame-Options: DENY`), and its Approve button arms only after the request has been visible for a second in a focused window, so a page that opens the popup under the user's pointer cannot turn a click meant for itself into an approval.
6. **Replays and duplicates are inert.** The identity app accepts one request per page load, a login or a pocket, and answers it once, so one click approves one thing. The site removes its listener after the first outcome; the backend consumes nonces atomically. A pocket approval sent twice opens the same session of the same key: the program accepts a new session only if it lasts longer than every earlier one, and a revoke raises the epoch, which ends every approval made before it.
7. **A site cannot get wider rules than the user saw.** The screen, the proof and the answer use the same policy object, the proof binds its hash, and the program rebuilds that hash from the rules it stores. For an existing pocket the rules come from the chain, and a site cannot change them: that needs an owner proof and a day's wait.
8. **A site cannot choose where the money goes.** Its request has no field for a home. The home is what the user typed or what the chain records, and the proof binds it.

## What this does not protect against

- **A malicious or compromised identity app.** It holds the secret: it can sign the user in anywhere, link every site's ID and show any consent text. Users trust the identity origin's operator and its hosting completely. Pinned proving artifacts protect the witness generator, not the app's own code.
- **A lookalike identity app.** A site can open a page on another origin that looks like the identity app and ask the wallet to sign the identity message, phishing the secret. The popup's address bar, and wallets that display the Sign-In-With-Solana domain, are the defences; wallet warnings vary and are not a hard block, and a device-held second factor ([factor.ts](../packages/sdk/src/factor.ts)) makes a phished signature alone insufficient. The opener can also navigate the popup it opened to such a page mid-flow; the same defences apply.
- **A small crowd.** A balance check hides the user only among wallets with a recent public snapshot above the threshold: see [what a balance check tells the site](#what-a-balance-check-tells-the-site).
- **Timing and repeat visits.** A registration or snapshot made during a sign-in is public and names the wallet, and a site can compare who took a snapshot before each visit: see the same section. This also holds for a first sign-in without a balance check, if the user registers in the middle of it.
- **Losses inside the rules.** The rules limit how much a site can trade, in which tokens and how far below the market price. They do not make the trades good. Bad trades can add up, day after day, and a token without a price can become worth nothing. Treat everything in the pocket as at risk until the session ends.
- **A stolen server key.** Whoever has the site's session key can trade as the site can, and no more. It cannot withdraw to another address. The user ends it with a revoke.
- **Rules that name a wrong price feed.** The program uses the feed the rules name. The reference app refuses another feed for the tokens on its own list, and marks every other token as one it does not know. It cannot tell whether an unknown token's feed is right.
- **A pocket's public record.** It joins the user's ID at a site to a home address: see [what a pocket tells everyone](#what-a-pocket-tells-everyone).
- **A compromised site.** Script running on the site (for example through XSS) can run the handoff and sign the user in to that site, and only that site. Proofs for other sites remain unobtainable. It can also ask for a pocket, and the user still has to approve it.
- **Login CSRF.** Anyone with an identity can obtain a valid proof for a site and try to sign a victim's browser in to the attacker's account. The starter checks the `Origin` header of its nonce and verify routes and uses `SameSite=Lax` cookies; every site should.
- **Clickjacking of the site's own button** is the site's concern; the starter refuses framing too.
- **Correlation by the infrastructure.** The identity app's server sees page loads, and the request for `/handoff` usually carries the site's origin in `Referer` (the site's referrer policy decides; `window.open` cannot drop it without also dropping the opener). The indexer learns the wallet and mint when the witness is fetched (`client.witness`; passing it paths from `localWitness` avoids that). The relayer sees registrations and snapshots. None of them see which site a proof was for unless they also see the request.
- **Session length.** The identity app caps the session (`HANDOFF_MAX_SESSION_SLOTS`, default 9000 slots, about half an hour), and the backend caps it again (`maxSessionSlots`); the site's own cookie should not outlive it (the starter's does not).

## Versioning

Every message carries `version`. Version 1 sites and identity apps accept exactly version 1: a site ends a request whose `ready` names another version as `unsupported_version`, and an identity app ignores requests of another version (the site then times out). New kinds of request do not need a new version: an app lists what it answers in `ready.accepts`. A site and an app that only know logins ignore the field, so any mix of old and new works for logins, and a site that asks an old app for a pocket gets `unsupported_request`. A later version that keeps the envelope can be introduced by identity apps announcing it while still accepting version-1 requests; a change to the meaning of a version-1 field needs a new version.
