# Owner recovery destinations

The PocketV4 localnet candidate returns funds only to the saved on-chain recovery home. It is not independently audited. An owner proof remains usable after losing or revoking a bot session, and nothing a session key does can make one useless ([ADR 0009](adr/0009-cluster-time-and-owner-actions.md)). Existing deployed V1 programs are separate.

## What an owner proof covers

Every owner proof names one pocket, one action and a time, `valid_until`. The pocket accepts it from one hour before that time until that time, on Solana's clock, and refuses it otherwise (`OwnerProofExpired`).

| Action | The proof also names | Can be sent |
| --- | --- | --- |
| Sweep home | the recovery home | any number of times until it expires, for any of the pocket's token accounts |
| Revoke the session | the current `authorization_epoch` | once; prove again if another revoke or an executed policy change raised the epoch first |
| Propose a home or policy change | the change and the pocket's `change_count` | once |
| Cancel a change | the change and its `id` | once |

- **Treat a sweep proof as public once sent.** Anyone may send it again before it expires. That can only move more of the pocket's funds to the same home.
- **A sweep signed by the session key is weaker.** It is good for one sweep, and whoever sees it can use it up with fewer accounts. The funds still only go home, and the session can sign again. For recovery use an owner proof.
- **Take the time from the chain.** Read the clock account instead of trusting the device's own clock, and leave some minutes for proving and submission.
- **If the identity secret may be stolen**, check that the home on chain is still yours, cancel any change you did not propose, and sweep everything home. A revoke stops the current session, but whoever has the secret can open another one, and can keep your next revoke from landing, again and again. They cannot do that to a cancel or a sweep. The secret cannot be replaced: stop using that pocket afterwards.

## With the SDK

`@ghostlink/sdk` does the reading, proving and submitting: revoke first, then recover each batch of token accounts. The client is the one from the [SDK guide](../packages/sdk/README.md#the-whole-journey), with a `chain` reader and an owner-circuit prover, opened at the origin whose pocket you recover.

```ts
import { SweepIncompleteError, associatedTokenAddress, type DerivedIdentity, type GhostLink, type SweepSource } from "@ghostlink/sdk";

declare const client: GhostLink;            // GhostLink.init({ ..., chain, prover }) as in the SDK guide
declare const identity: DerivedIdentity;    // deriveIdentity with the registering wallet
declare const walletPublicKey: Uint8Array;  // that wallet
declare const pocketAddress: Uint8Array;    // client.pocketFor(...).address, or derivePocket(appId, home).address
declare const mints: Uint8Array[];          // the tokens the pocket holds

const witness = await client.witness({ identity, wallet: walletPublicKey });
// 1. Stop the session: no bot can trade, and no authorization made before this can open a session again.
await client.submitOwnerAction(await client.proveOwnerAction({ identity, witness, action: "revoke" }));
// 2. Recover, at most two token accounts per request. A sweep proof expires; a fresh one per batch never runs out halfway.
const left: SweepSource[] = [];
for (let i = 0; i < mints.length; i += 2) {
  const sweep = await client.proveOwnerAction({ identity, witness, action: "sweep" });
  try {
    await client.submitOwnerAction(sweep, {
      tokenPairs: mints.slice(i, i + 2).map(mint => ({ source: associatedTokenAddress(pocketAddress, mint), mint })),
    });
  } catch (error) {
    // The rest of the batch went home. Carry on, and tell the user what is left and why.
    if (!(error instanceof SweepIncompleteError)) throw error;
    left.push(...error.notSwept); // [{ source, state: "frozen", mint, amount }, ...]
  }
}
const after = await client.pocketState(pocketAddress); // after.home is unchanged
```

`proveOwnerAction` reads what the proof must name (the table above) and the time through the client's `chain` reader, and proves on the device. `submitOwnerAction` sends the relayer request described below without `destination`, so the relayer selects or creates clean home-owned accounts, waits for confirmation, and reads every named account back. It returns only when all of them were swept; otherwise it throws `SweepIncompleteError` with each account and its reason. SOL too little to open a home account that holds none is reported there too, as `lamportsKept`. A wallet that pays its own fees uses `ownerActionInstructions(sweep, { payer, tokenPairs })` instead; it needs explicit destinations that meet the same rules, and has to compare `client.sweepSources(...)` from before and after with `unsweptSources`. Home and policy changes use `action: "propose"` with `change: { home }` or `change: { policy }`, and `action: "cancel"`; the reference relayer submits home changes only, so send a policy change with `ownerActionInstructions`. A staged change can be executed once 24 hours have passed on Solana's clock and 216,000 slots since the proposal, with `executeChangeInstructions`, which anyone may send. `pocketState(...).pending` has both as `executableAt` and `executableFromSlot`. The slots take 12 hours at 200 ms each, so they matter only after an outage or on a slow chain. A new policy also shortens a live session that is longer than it allows, and sessions must be authorized again under it.

## Token accounts

A wallet's associated token address is a convention, not proof of current ownership. Classic SPL `SetAuthority` can change the account owner. A home token account may also be frozen or carry an external delegate/close authority. Hard-coding its associated address can prevent withdrawal or expose returned assets to old permissions.

For `POST /owner-action` with `action: "sweep"`, send the confirmed `home` and token pairs containing `source` and optional `mint`. **Omit `destination` to request automatic home recovery.** The relayer reads confirmed Pocket/source/destination accounts with a monotonic slot floor, checks the source owner/mint and exact recovery home, leaves out what cannot be swept, then:

1. Reuses the home's associated account when it is initialized, unfrozen, has no delegate, and has no close authority outside the home.
2. Creates the associated account if absent, including a prefunded empty system account.
3. Otherwise creates a fresh auxiliary classic SPL account owned by the same home. Creation, initialization and the proof-authorized sweep are atomic in one transaction. The new address's temporary creation signer is not the token owner or close authority. The home can control the account without that signer.

Sources of the same mint share one automatically selected destination in a batch. A provided `destination` is never silently replaced: it must satisfy the same authority checks, or be the missing canonical account that can be created. Token-2022 remains unsupported.

**One account that cannot be swept does not hold up the others.** The relayer leaves it out, says why in the response, and neither creates nor pays for a destination for it:

| `skipped` | The source |
| --- | --- |
| `closed` | does not exist: it was swept and closed earlier, or its address is mistyped |
| `not_pocket_account` | is not a classic token account of this pocket, for example because somebody replaced it |
| `other_mint` | holds another mint than the request names |
| `frozen` | is frozen by its mint's freeze authority |
| `empty` | holds nothing, so nobody pays rent to sweep zero |

The program does the same when the sweep runs. It skips a source that is not a token account of the pocket, or that holds another mint than its destination. So a batch still lands when an account changes after the relayer read it. **A skipped source causes no error on chain, not even a mistyped one.** After every sweep, read the source accounts and check which ones were not swept. The SDK does that.

A frozen source (its mint's freeze authority locked it) cannot move or close. The relayer still passes it to the program, which skips it. Its tokens stay in the pocket-owned account and a later sweep returns them if the account is ever thawed. With an owner proof the sweep also writes off a speculative position held in a frozen account (`PositionWrittenOff` event), which releases its recorded cost and lets a pending policy change execute; a session-signed sweep leaves the position recorded. Speculative buys refuse mints that have a freeze authority, so this path only covers positions frozen by means the buy check cannot rule out ([ADR 0006](adr/0006-pocket-hardening.md)).

The program independently enforces the destination's owner, no delegate and no external close authority, and never moves funds into an account of another mint. The relayer cannot bypass those checks. Sources with an external close authority can still return their complete balance; their empty account/rent may remain. The relayer charges actual quoted transaction fees plus required account rent within its spend budget. A failure before submission does not spend that rent.

Use batches of up to two source accounts: two fresh destinations plus the proof and signatures have been tested within Solana's packet limit. The endpoint accepts at most 15 pairs and refuses a request that does not fit in one transaction, naming the number that does: about eight with separate home accounts that exist, about four when each must be created. No lookup table is required for the tested two-account batch.

The reference relayer pays for at most 20 sweeps and about nine new home token accounts per pocket in 24 hours, and answers 429 with the code `rate_limited` after that. Its operator can change both limits. Sweeps into home accounts that already exist need no rent. To go on without waiting, create the missing home accounts yourself, or send the sweep from any wallet that has some SOL with `ownerActionInstructions`. Revoke and cancel have their own counts and still work.

## Confirmation and retries

A successful response includes `signature` and `tokenPairs`, one entry per source: `{source,destination,mint}` for one that was swept, `{source,skipped,mint?}` for one that was not. These are public addresses, not authorization. Verify the unchanged home, complete source withdrawal and destination ownership/balances on the confirmed chain. Native SOL above Pocket rent is returned as part of the same sweep.

After a lost response, check that same action's outcome. With the SDK, call `submitOwnerAction` again with the same authorization: its request ID is the request's digest, so the relayer reconciles the original operation instead of sending another. Query home-owned token accounts to find an auxiliary destination if needed; it may differ from the canonical associated address. Do not automatically produce another owner proof because an HTTP response was lost. Sending a sweep again is safe for the funds: accounts that are already closed are skipped, and everything else goes to the same home. It still costs a transaction, and possibly another destination account, so check the first outcome before sending again. The relayer does not pay twice for the same thing: when every source was already returned under a proof with the same home and expiry, it answers 409 `already_served`. The same proof with other accounts is served.

## Reproduction

Build the current programs and services, then run the disposable-validator harness:

```sh
RECOVERY_DESTINATION_DRILL=1 bash scripts/localnet-e2e.sh
```

The drill performs real SPL owner, delegate and close-authority changes. It reproduces refusal of a reassigned canonical destination, recovers two same-mint sources into one clean home-owned account, returns the original receipt when the request is repeated, and atomically recovers two more mints while avoiding their external destination authorities. Compiled-program regressions separately reject unsafe destinations and leave the source balances unchanged on failure. The ordinary run, without the variable, also sweeps two tokens of which one is frozen by its issuer: one comes home, and the SDK names the other. It shows as well that an owner proof is refused once its time has passed. These are local-validator tests, not public-network deployment or independent security review.

Reference: [SPL Token processor authority and account rules](https://github.com/solana-program/token/blob/main/program/src/processor.rs).
