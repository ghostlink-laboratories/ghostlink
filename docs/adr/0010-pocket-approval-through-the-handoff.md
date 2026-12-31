# ADR 0010: Pocket approval through the identity handoff

Status: implemented development candidate, 2026-12-28. Deployed only for the [devnet demo](../DEPLOYMENTS.md#the-public-devnet-demo), not independently reviewed. Amends [ADR 0008](0008-identity-handoff.md) ("Login only"). Protocol version stays 1; the messages and checks are specified in [IDENTITY-HANDOFF.md](../IDENTITY-HANDOFF.md#asking-for-a-pocket). Programs and circuits are unchanged.

## Context

A site could sign a user in through a popup and never hold their identity. It could not ask for a pocket that way. A user who wanted to give a site's bot a budget had to go through an owner flow built for a registered application ([OWNER-CONSENT.md](../OWNER-CONSENT.md)), or the site had to hold the identity, which it must not.

The parts existed: the login circuit already binds a session key, a home, a policy, a deployment and an epoch, and the pocket program checks all of them. What was missing was a safe way for an untrusted site to propose, a trusted app to decide, and the site's server to check the result.

## Decision

**A second request in the same protocol.** `pocket-request` and `pocket-result` use the envelope, the origin rules, the one-request rule and the refusal and failure messages of a login. `ready` gains an optional list, `accepts`. An app without it answers logins only, and `requestPocket` then ends as `unsupported_request` before it sends anything. The login messages are unchanged, so old and new sites and apps work together.

**The site proposes, and only proposes.** The request holds a public key, a session length and a policy. It has no field for a home, a wallet, an origin or an existing pocket. The user enters the home, the browser gives the origin and the chain gives the pocket.

**The user can lower the daily limit and nothing else.** One number that is easy to understand, and lowering it can never give the site more. Any other change would need the site to agree to rules it did not propose.

**An existing pocket keeps its rules.** A renewal cannot change a policy or a home: those need an owner proof and a day's wait. So the app shows the rules on record and says when they differ from the proposal. The site takes them from the chain.

**The app reads the chain before and after proving.** Proving takes a while. If a revoke, a new pocket or a change of rules lands in between, what the user saw is no longer true, and nothing is sent.

**The app checks what the program does not.** The program takes a token's decimals and price feed from the policy. With a wrong value every dollar limit is wrong. The app compares the decimals with the token's account, and the feed with its own list for the tokens on it. Tokens it does not know are shown by address, as a risk.

**The most in one trade is a limit, and is shown as one.** For an Ed25519 session key the program refuses trades above `bigActionThresholdUsdE6`. A policy with zero there could never trade and is refused.

**The server holds the key and makes the decision.** A bot's key is made on the site's server, and the page passes on the public half. The server verifies the approval with its own key store, its own RPC and `verifyLogin`, opens the pocket through a relayer and reads the account back. No nonce is needed: only the key's holder gains anything from an approval, and a second copy opens nothing new.

**Failures stay as silent as for a login.** The three codes are the same. Whether a user has a pocket, and why an approval did not happen, is `not_completed`. `request_refused` depends on the request and the token accounts it names, never on the user.

**No pocket without a way out.** The reference app offers pockets only when its owner circuit is configured, so that the user can always end a session and get the money back in the same app.

## Alternatives considered

- **A new protocol version.** Every site and app would have to change for a feature many do not need. An optional field does the same without breaking anyone.
- **Let the site send the home address.** Simpler for the user, and the first thing a dishonest site would change. The pocket's safety rests on the home.
- **Let the user edit every rule.** A screen with ten numbers is not consent. A user who does not like the rules can decline.
- **Accept a narrower policy from the site for an existing pocket.** The program has no such thing: one pocket has one policy. It would look like a protection that is not there.
- **Make the session key in the page.** Good for a sign-in that lasts half an hour. A bot trades for hours while no page is open.
- **Have the identity app open the pocket.** It would need the site's relayer and would have to report the outcome. The site's server needs the relayer anyway and is the one that must know the result.
- **Tell the site why a request failed.** It would say whether this user has a pocket, or how much their session has left.

## Consequences

- A site can offer a budget with one button, one key store and one server check.
- The user's ID at the site and their home address become public together when a pocket opens. The screen says so and recommends a fresh address.
- The user must understand rules in dollars, percent and hours. The screen shows no other units, and marks what it cannot vouch for.
- A site can still lose the user's money inside the rules. That is said on the screen, in the guide and in the threat model.
- An identity app now depends on its chain connection for the truth about pockets. When the connection fails, it stops.
- A renewal must last longer than every earlier session that was not revoked. A site that asks for a shorter one is told only that the approval was not completed; the user reads why.
