# Give a bot a budget from your website

This guide lets a website's bot trade for a user with money the user set aside, within rules the user approved. The website asks for it in the same window that signs the user in. Read the [Next.js login guide](nextjs-login.md) first: this one starts where it ends, with a signed-in user.

**Development networks only.** Nothing here has been audited, and the maintainers run only a [devnet demo](../DEPLOYMENTS.md#the-public-devnet-demo), which is not for building on. Trades inside the rules can still lose money, and this guide does not include a bot.

## The words used here

| Word | Meaning |
| --- | --- |
| **Pocket** | An account on chain that belongs to one user at one site. It holds the budget. A program, not the site, decides what may leave it. |
| **Policy** | The pocket's rules: the most it may trade in 24 hours and in one trade, which tokens, how far below the market price, and how long a session may last. |
| **Session** | The time in which one key may trade from the pocket. When it ends, the key can do nothing. |
| **Session key** | The key that signs trades. Your server makes it and keeps the private half. |
| **Home** | The one address money can be withdrawn to. The user chooses it. |
| **Epoch** | A number the pocket raises when its owner ends a session. Every approval names one, so older approvals stop working. |
| **Revoke, sweep** | What the user does in their identity app: end the session, and send everything home. |

## What happens

1. Your server makes a session key for the signed-in user and gives the page its public half.
2. The page shows a button. A click opens the user's identity app, which shows your site's address and the rules in dollars, percent and hours. The user enters a home address, may lower the daily limit, and approves or declines.
3. The page gets the approval and posts it to your server. Nothing is on chain yet.
4. Your server checks the approval, opens the pocket through a relayer and reads it back from the chain.
5. The user moves money into the pocket. Your bot signs trades with the session key.

Your site never holds the user's identity. It cannot choose the home address, and it cannot get wider rules than the user saw.

## Try it with the starter

The [starter site](../../examples/nextjs-login) has a page for this, off by default. With the four things from the login guide running, add to `examples/nextjs-login/.env.local`:

```sh
BUDGET_POLICY=./budget.example.json      # the rules this site proposes
BUDGET_KEY_SECRET=                       # paste the output of: openssl rand -hex 32
BUDGET_KEY_DIR=./.budget-keys            # ignored by git; in production a private directory outside the site
GHOSTLINK_RELAYER_URL=http://127.0.0.1:8788
```

`budget.example.json` names SOL and USDC by their mainnet addresses. The identity app compares the decimals of every token with the chain, so on a local validator, where that USDC does not exist, it refuses the example. Put mints that exist on your validator in the file, each with a price feed, and at least two of them. A pocket cannot trade a token without a price unless the policy has a `speculative` part.

The identity app needs its owner circuit (`OWNER_WASM_URL` and `OWNER_ZKEY_URL`, set in its `example.env`). Without it the user could not end a session there, so it offers no pockets and the button says so. It also grants at most `HANDOFF_MAX_POCKET_SESSION_SLOTS`, 216,000 slots or about half a day by default.

Restart both, sign in, and open **Give this site a budget**.

The starter opens the pocket and stops there: it has no bot. Your bot gets its signer from `new BudgetKeys(dir, secret).signer(appId, key32)` in [`lib/budget-keys.ts`](../../examples/nextjs-login/lib/budget-keys.ts) and signs trades as in [`examples/bot-session`](../../examples/bot-session/src/index.ts).

## The button

Make the key before you show the button. The window must open inside the click, so nothing may be fetched after it.

```tsx
"use client";
import { ApprovePocket } from "@ghostlink/react";
import { LOCALNET_DEPLOYMENT, type Policy } from "@ghostlink/common";

declare const policy: Policy;                                          // the same rules your server proposes
declare function post(path: string, body: unknown): Promise<unknown>;   // throws unless the server said yes

/** `sessionKey` is the public half of a key your server made for this user. */
export const Budget = ({ sessionKey, onOpened }: { sessionKey: Uint8Array; onOpened: () => void }) => (
  <ApprovePocket
    identityOrigin="http://localhost:3001"
    deployment={LOCALNET_DEPLOYMENT}
    sessionKey={sessionKey}
    sessionSlots={216_000n}
    policy={policy}
    onApproved={async (pocket) => {
      await post("/api/budget/open", pocket.toBody());
      onOpened();
    }}
  />
);
```

If the user already has a pocket at your site, its own rules apply and yours are not used. `pocket.policy` has the rules that were approved. Show those.

## The server

Four things, in this order.

**Make the key.** One per approval, for the user who is signed in. Store the private half encrypted, with the user's ID and a short life while it waits. The page gets the public half only.

**Check the approval.** Take nothing from the page on trust:

```ts
import { pk, pocketPda, sessionDeployment, type Policy } from "@ghostlink/common";
import { parseHandoffPocket, pocketPolicyWithin, type GhostLink } from "@ghostlink/sdk";
import { verifyLogin } from "@ghostlink/verify";

// GhostLink.init({ cluster, deployment, indexer, relayer, chain: jsonRpcChainReader(yourRpc), origin: siteOrigin })
declare const client: GhostLink;
declare const siteOrigin: string, indexer: string, proposed: Policy;
/** Your key store: the public half you made for this user, or undefined. */
declare const keys: { find(appId: bigint, key32: Uint8Array): Promise<Uint8Array | undefined> };

/** `signedIn` is the ID your own session has for this user, from `verifyLogin` at sign-in. */
export async function openBudget(signedIn: bigint, body: unknown): Promise<boolean> {
  const approval = parseHandoffPocket(body);
  const key32 = approval && await keys.find(signedIn, approval.key32);
  if (!approval || !key32) return false; // malformed, or a key you did not make for this user

  const { address } = pocketPda(signedIn, pk(client.deployment.pocketProgram));
  const state = await client.pocketState(address), currentSlot = await client.currentSlot();
  // A pocket that exists has its home, rules and epoch on chain. A new one must have the rules you proposed, or a lower daily limit.
  if (!state && !pocketPolicyWithin(proposed, approval.policy)) return false;
  const { home, policy } = state ?? approval, authorizationEpoch = state?.authorizationEpoch ?? 0n;

  const result = await verifyLogin({
    proof: approval.proof,
    publicSignals: approval.publicSignals,
    expectedDomain: siteOrigin,
    roots: indexer,
    deployment: client.deployment,
    expect: {
      session: { key32, expirySlot: approval.expirySlot, currentSlot, maxSessionSlots: 216_000n },
      home,
      pocket: { policy, sessionKind: 0, deployment: sessionDeployment(client.deployment), authorizationEpoch },
    },
  });
  // The user who approved must be the user who is signed in.
  if (!result.ok || BigInt(result.appId) !== signedIn) return false;

  // Open it. The relayer pays; asking again after a lost answer finds the same transaction.
  const authorization = { ...approval.authorization, authorizationEpoch };
  await client.openSession(authorization, client.pocketFor(authorization, home, policy));

  // The chain has the last word.
  const opened = await client.pocketState(address);
  return opened?.sessionExpirySlot === approval.expirySlot && key32.every((byte, i) => opened.sessionKey[i] === byte);
}
```

**Open it.** `client.openSession` sends the approval to your relayer's `POST /open-session` and waits for the confirmation. The relayer pays for the account. To create new pockets it must accept your site's origin: ask its operator, or run [your own](../RELAYER-OPERATIONS.md). When the call ends without an answer (`RelayerOperationPendingError`), keep the key and send the same approval again. Do not make a new key: the first opening may still land.

**Read it back.** Tell the user it worked only when the account on chain has your key and the approved expiry. An RPC node can be a moment behind, so ask a few times. The starter's [`lib/budget.ts`](../../examples/nextjs-login/lib/budget.ts) does this and covers each kind of failure.

Also check the `Origin` header of these requests, limit the size of the body, and put a rate limit in front of them, as for signing in.

## Putting money in

Opening a pocket moves no money. The user sends tokens to it. `client.funding(pocket)` gives a link, a QR code's text and the plain address to send to. If your page builds the deposit with an Actions service, check it with `prepareFundingTransaction` before the wallet signs ([SDK guide](../../packages/sdk/README.md#validate-a-deposit-before-wallet-signing)). Plain SOL in a pocket comes back with a sweep, but it cannot be traded unless it is wrapped.

Say near the deposit that the user should move in no more than they are ready to lose. The rules limit how fast a bad bot loses money, not whether it does.

## Stopping

- **The session ends by itself.** After it, your key can do nothing. To go on, ask again with a new key. A new session must end later than every earlier one that was not revoked.
- **You can forget the key.** Delete it, and your server cannot trade again. The session stays open on chain until it ends, but nobody can use it. The starter has a button for this.
- **The user does not need you to stop.** In their identity app they look up your site's address, press **Revoke session**, and **Sweep funds home**. Point them there, so that they can leave even when your site is down.

If you think the key was stolen, forgetting it is not enough, because the thief has a copy. Tell the user to revoke.

## What your site learns

The user's ID at your site, their home address, the pocket's address and its rules. All of it is public once the pocket opens, side by side, and pockets with the same home can be grouped. The identity app recommends a home address used for nothing else. If the user declines or cannot finish, you learn only that.

## What this does not protect against

- **Bad trades.** A pocket limits a bot. It does not make it good, or honest.
- **Your own server.** Whoever takes the key and the encryption key can trade within the rules until the session ends or the user revokes it. They cannot withdraw to another address.
- **A malicious identity app.** The user trusts it with everything.
- **A wrong price feed for a token the identity app does not know.** It warns about such tokens, but it cannot check their feed.

The full list is in [identity handoff](../IDENTITY-HANDOFF.md#what-this-does-not-protect-against), and the reasons for the design in [ADR 0010](../adr/0010-pocket-approval-through-the-handoff.md).
