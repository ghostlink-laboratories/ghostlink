# Changelog

Notable changes to GhostLink. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions are 0.x: the protocol, account layouts and package APIs can still change between releases, and nothing here is for real funds.

## Unreleased

### Added

- An experiment: the login statement in Noir, proved with WHIR instead of Groth16, with tests against the shared values and timings. Nothing uses it yet. See [experiments/noir-login](experiments/noir-login/README.md).

### Security

- The documentation now warns that every proof relies on BN254, which the Ethereum Foundation [advises treating as insecure](https://blog.ethereum.org/en/2026/12/06/bn254-security-warning) since 6 December 2026. This affects every release so far. No code changed. The ceremony and mainnet are on hold until it is [replaced](https://github.com/ghostlink-laboratories/ghostlink/issues/11).

## 0.2.1 — 2026-12-31

A small release. The programs can be deployed on Solana again, and there is a public demo to try. The protocol, the accounts and the package APIs did not change, and a deployment of 0.2.0 keeps its program IDs. Still experimental: development proving keys, no external audit, not for real funds, and not on npm yet.

### Added

- A public demo of this version on devnet: [demo.ghostlink.software](https://demo.ghostlink.software) with the identity app at [id.ghostlink.software](https://id.ghostlink.software). The documentation names its program IDs and says [what it is for](docs/DEPLOYMENTS.md#the-public-devnet-demo). Try it with a spare wallet; do not build on it.

### Changed

- The project moved to [ghostlink-laboratories/ghostlink](https://github.com/ghostlink-laboratories/ghostlink) on GitHub. The history and the tags are the same; issues and pull requests did not move. Update your clone with `git remote set-url origin https://github.com/ghostlink-laboratories/ghostlink.git`.

### Security

- `ws`, which `@solana/web3.js` brings in, is updated to 7.5.16 and 8.23.4. Earlier versions let a malicious WebSocket peer stall the process ([GHSA-25qv-j4h4-x525](https://github.com/advisories/GHSA-25qv-j4h4-x525), [GHSA-8862-65x6-997w](https://github.com/advisories/GHSA-8862-65x6-997w)). If you installed the packages in your own project, update `ws` there too.

### Fixed

- The programs can be deployed again. In December 2026 Solana stopped accepting programs in sBPF versions before v3 on every cluster ([SIMD-0500](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0500-disable-deployment-of-sbpf-v0-v1-v2.md)), and 0.2.0 builds v0: its deploy fails with `Detected sbpf_version required by the executable which are not enabled`, after the program bytes were uploaded. The scripts now build v3, and need Agave 4.3 or later and platform tools v1.57. `deploy-programs.sh` refuses an older build before it sends anything. The program source did not change. If a deploy of 0.2.0 failed this way, close its buffer to get the SOL back ([deployments](docs/DEPLOYMENTS.md#4-deploy)).
- The services answer 400 to a request whose address cannot be read, such as `GET //`. They answered 500 and logged a failure.

## 0.2.0 — 2026-12-29

The second tagged release. A full review of the repository found flaws in the programs, the services and the SDK; this release fixes them, and it needs new program IDs. New is that a site can ask for a spending pocket in the sign-in window. Still experimental: development proving keys, no external audit, not for real funds, and not on npm yet.

### Protocol change: the `PocketV4` account

This changes the programs, the pocket account and the shared encodings together ([ADR 0009](docs/adr/0009-cluster-time-and-owner-actions.md)). **It needs new program IDs.** An upgrade in place would lock existing pockets, and `PocketV3` and older pockets are not migrated: their owners sweep them home with the programs and the SDK version that made them. There is no official deployment of it, and it is not independently audited.

What is different on chain:

- The pocket account is `PocketV4` with 3,721 bytes. The program does not read older pocket accounts.
- The 24-hour timelock and the daily caps are measured in seconds on Solana's clock. They used to count slots, which have become shorter. A staged change also needs 216,000 slots, so that an outage does not use up the time an owner has to cancel it.
- Each owner action has its own authorization, and owner proofs expire within an hour. Nothing done with a session key can make an owner's sweep, proposal or cancel fail.
- After a revoke the next session may have any length the policy allows. An executed policy change shortens a live session that is longer than the new limit, and sessions must be authorized again.
- The policy has a new required field, the oldest price a fill may use (10 to 300 seconds). The policy hash changes for every policy.
- One fill can no longer move the nonce window by more than 1,048,576 values.
- An intent must buy another token than it spends. `fill_begin` refuses the same mint twice with `OutMintNotAllowed`, and the SDK, the solver and the bot refuse it before that.
- A sweep no longer fails because one listed account was closed or replaced before it landed, or because the remaining lamports are too few to open an empty home account. It skips every source that is not a token account of the pocket, a mistyped one included, so check afterwards which accounts were swept.
- A census snapshot of native SOL needs a wallet that the system program owns and that holds no data, and a transaction holds at most eight snapshots.
- The registry and census trees can only be created by a top-level instruction, and the all-zero value is never accepted as a root.
- The programs no longer carry Anchor's own IDL instructions, with which anybody could create a program's IDL account and become its authority.

**If you use the packages**, edit this:

- Set `maxPriceAgeSecs` in every policy you write out in full. `conservativePolicy` uses 90. Store policy hashes again; old ones match nothing.
- `OwnerActionRequest`, `OwnerAuthorization`, `OwnerProofArgs` and the body of the relayer's `POST /owner-action` have a required `validUntil`: unix seconds on the cluster's clock, after which the proof is worthless. `proveOwnerAction` sets it 30 minutes ahead; `validForSecs` (60 to 3,540) changes that. `ownerActionNonce` is gone. Prove shortly before you submit, and do not keep proofs for later.
- `sweepDigest`, `revokeDigest`, `changeDigest` and `cancelDigest` in the SDK are replaced by `ownerSweepDigest`, `sessionSweepDigest`, `ownerRevokeDigest`, `sessionRevokeDigest`, `proposeChangeDigest` and `cancelChangeDigest`.
- A pocket's `pending` has `id`, `executableAt` (unix seconds), `proposedSlot` and `executableFromSlot`. `executableAfterSlot` is gone. Show both waits, and use `timelockPassed` in `@ghostlink/common` with `client.clusterClock()` to check them.
- Catch `SweepIncompleteError` around `submitOwnerAction`: the sweep is done, but had to leave a named account behind. A sweep of token accounts needs a client with a `chain` reader.
- The relayer's receipt marks a source it left out with `skipped` (`closed`, `not_pocket_account`, `other_mint`, `frozen` or `empty`) and no destination. This replaces `frozen: true`, so `destination` can now be missing. A repeated sweep can be answered with the code `already_served`.
- Count intent nonces up from the pocket's `nonce_base`. A random 64-bit nonce is refused.

**If you run the services**, edit this:

- Create new state with each service's `initialize.js` for the new deployment. State is bound to the program IDs, so the old files do not open under the new ones. Keep them and the old services until the old pockets are empty.
- Use the SDK and the relayer of the same version. The relayer refuses owner actions without `validUntil`.
- A new pocket locks 26,789,040 lamports instead of 26,594,160. The relayer reads the amount from the chain; only a budget you set to an exact number of pockets needs a change.
- The indexer's `GET /pockets/<app id>` returns `pendingChange` with `changeId`, `executableAt` and `proposedSlot` instead of `pendingChangeAfterSlot`. `ChangeProposed` activity has the same three values. A value that cannot be known because the transaction's log was cut is missing, so treat each as optional. A `SweptHome` entry can carry `notSwept`, the accounts that still held tokens afterwards ([indexer](docs/INDEXER-OPERATIONS.md)).
- The watcher's alert for a proposed change has a new subject and `changeId`, `executableAt` and `executableFromSlot` instead of `executableAfterSlot`. Change the receiver if it reads them. A change that is cancelled and proposed again raises a new alert.
- The watcher logs `{"event":"watcher_crank_given_up","pocket":...,"changeId":...}` once per start for a change it stopped trying to execute. Watch for it if you run the watcher with a payer.
- The solver quotes no price older than the pocket's policy allows, also when its own limit is longer. Expect more refusals for pockets with a strict policy while a sponsored price is late.
- Code built on `@ghostlink/service-kit`: `pendingChangeSlot` is replaced by `proposedChange`, `rollingWindowTotal` takes the cluster clock (`readClusterClock`) instead of a slot, `ROLLING_WINDOW_BUCKET_SLOTS` is `ROLLING_WINDOW_BUCKET_SECS`, and `ChangeProposed` has `changeId` and `executableAt`. Code built on `@ghostlink/solver`: `PriceReader.priceFor` takes the policy's price age, and `authorize` returns the policy with the slot.

**If you deploy the programs**, edit this:

- Generate new keypairs and a new manifest ([deployments](docs/DEPLOYMENTS.md#create-a-deployment)). Do not upgrade programs that already have pockets.
- Have 7 SOL ready instead of 8. The programs are about 160 KB smaller together than with the IDL instructions, so a deployment locks about 6.3 SOL.
- If you published an IDL with `anchor idl init`, that no longer works. Generate the file with `anchor idl build` and publish it yourself ([the IDL](docs/DEPLOYMENTS.md#the-idl)). A build with your own flags must not turn off default features.

Also fixed with it:

- The relayer refused a whole sweep when one of its sources was empty, closed or replaced. It now leaves that source out, never creates or pays for a destination for it, and sweeps the rest.
- The SDK reported a sweep as not done when one of its accounts was frozen. It now reads every named account back and names the ones that were not swept, with the reason (`SweepIncompleteError.notSwept`). The sweep of the rest counts as done.
- The relayer paid again for a sweep proof it had already served.
- The SDK takes the time from the cluster's clock account, never from the device.
- The identity app names both waits of a pending change, and says what a sweep left behind.
- The watcher used up its three attempts on a policy change while the pocket still had an open position, and then never executed it. It now waits, without paying, until the position is closed.
- Changes that always failed were tried first on every tick of the watcher and could hold up everybody else's. Pockets now take turns.
- When a proposal's log was cut and the pocket held a later proposal by then, the indexer and the watcher gave the first one the later one's time. They compare the change's id now, and report what they cannot know as missing.
- An owner's sweep rebuilt from a cut log is marked `logTruncated`, because only the log says whether a position was written off.

### Added

- **A site can ask for a pocket in the sign-in window.** `requestPocket` in `@ghostlink/sdk` and `<ApprovePocket>` in `@ghostlink/react` ask the user's identity app to let one key trade from a pocket under proposed rules. The user chooses the home address and may lower the daily limit. The site's server checks the answer with `parseHandoffPocket`, `pocketPolicyWithin` and `verifyLogin`, and opens the pocket through a relayer. The login messages are unchanged, and old and new sites and identity apps work together ([messages and checks](docs/IDENTITY-HANDOFF.md#asking-for-a-pocket), [guide](docs/guides/bot-budget.md), [ADR 0010](docs/adr/0010-pocket-approval-through-the-handoff.md)).
- `listenForHandoffRequest` takes `onPocketRequest`, `onPocketRefused` and `deployment`. Without `onPocketRequest` an identity app answers logins only, as before. New `HandoffError` code: `unsupported_request`.
- **The reference identity app can approve pockets**, with the rules in dollars, percent, hours and minutes. It needs its owner circuit for this. New settings: `HANDOFF_MAX_POCKET_SESSION_SLOTS` (default 216,000) and `IDENTITY_TOKENS`, a file with the tokens it knows by name.
- **The Next.js starter has an optional page "Give this site a budget"**, off unless `BUDGET_POLICY` is set. Its server makes the session key and keeps it encrypted. With it come `BUDGET_KEY_SECRET`, `BUDGET_KEY_DIR`, `BUDGET_SESSION_SLOTS` and, for the relayer that opens the pocket, `GHOSTLINK_RELAYER_URL`.
- **A development container** with the toolchain CI uses, so that the programs can be built from Windows and macOS. `scripts/install-solana-tools.sh` installs the same checked Agave release and platform tools on any Linux x86-64 machine.
- `scripts/deploy-programs.sh --priority-fee`. When a deployment stops halfway, the script now names the buffer account that holds the SOL, resumes from it on the next run, and prints the command that refunds it.
- `scripts/selfhost.sh run` runs one service in the foreground for systemd, and `rotate-logs` limits the size of the logs. The self-hosting guide has a systemd unit that restarts services and starts them at boot.
- What a deployment costs in SOL, and what running one costs, in the [deployment guide](docs/DEPLOYMENTS.md#what-it-costs).
- **The relayer keeps part of its budget for emergencies.** By default one tenth of the daily budget and 1,000 journal records can only be used by revoke, cancel and sweep, so new pockets can no longer use up what an owner needs. Set it with `RELAYER_OWNER_RESERVE_LAMPORTS`. `/ready` reports `ownerActionsOnly` when only those still fit. With the defaults, creating pockets now needs a payer balance of 0.25 SOL plus the cost, up from 0.05 SOL.
- Rent for home token accounts that sweeps create has its own daily limit, `RELAYER_SWEEP_RENT_BUDGET_LAMPORTS` (default 0.1 SOL).
- **One pocket can no longer use up what the relayer keeps for all owners.** Each pocket gets a fifth of the sweep rent per day (`RELAYER_POCKET_SWEEP_RENT_LAMPORTS`) and 20 paid owner actions of each kind (`RELAYER_POCKET_ACTIONS_PER_DAY`), so repeated sweeps never use up revoke or cancel. Half of the records kept for owner actions are for revoke and cancel alone. The relayer answers 429 with the code `rate_limited` above these limits. Existing journals open unchanged.
- Census snapshots have their own daily total on the relayer, `RELAYER_SNAPSHOTS_PER_DAY` (default 2,000).
- `SOLVER_MIN_MARGIN_BPS` (default 0) makes the solver keep part of the input's value on every trade. The solver guide explains [what a zero margin costs](docs/SOLVER-OPERATIONS.md#price-risk-and-the-margin).
- The solver settles and removes finished journal records after 24 hours, once they can no longer lead to a trade.
- The receipt reason `expired_without_landing`, the error code `duplicate_request` and the reconcile outcome `verified-expired` on the relayer.
- **The watcher warns when a session is opened** on a pocket, so that an owner sees one they did not open.
- **Signed watcher alerts.** With `NOTIFY_WEBHOOK_SECRET` the watcher signs every alert with HMAC-SHA256 and a timestamp, so the receiver can tell it is real ([watcher](docs/WATCHER-OPERATIONS.md)). By @moaedsamer.
- `INDEXER_LOG_OVERRIDES_PATH` and `WATCHER_LOG_OVERRIDES_PATH` take a file with the complete logs of transactions that no provider returns whole ([indexer](docs/INDEXER-OPERATIONS.md#unreadable-transactions), [watcher](docs/WATCHER-OPERATIONS.md#unreadable-transactions)).
- `INDEXER_MAX_SNAPSHOT_AGE_MS`, `INDEXER_FETCH_CONCURRENCY` and `WATCHER_FETCH_CONCURRENCY`.
- `WATCHER_PACE_MS`: the watcher now leaves 120 ms between reads by default, like the indexer.
- `IncrementalTree.fromLeaves` in `@ghostlink/common` builds a tree from all its leaves at once, with about one hash a leaf instead of 26.
- The indexer's `/ready` and `/health` say how old the served trees are. The watcher's say how many alerts are undelivered, since when, and how many were given up.
- Two short benchmarks for the indexer, `services/indexer/bench/throughput.mjs` and `storage.mjs`.
- **Slots and time.** `durationToSlots`, `slotsToDuration`, `slotsAgo` and `SLOT_MS_ESTIMATE` in `@ghostlink/common`, and `client.slotLengthMs()`, which measures the cluster's current slot length. Slots are now about 216 ms on mainnet and 240 ms on devnet, so texts that said "about an hour" for 9,000 slots now say about half an hour.
- **Time limits and retries.** Every request the packages make gives up after a while (`RequestTimeoutError`). The SDK and `verifyLogin` repeat reads after a 429 or 503 with growing random pauses inside a deadline. `requests` (`RequestOptions`) changes both, on the client and on `verifyLogin`. A proving-file download that sends nothing for 30 seconds is given up.
- `verifyLogin` accepts your deployment manifest (`deployment`) and says when the verifying key is not that deployment's. The Next.js starter takes both from `GHOSTLINK_DEPLOYMENT` and `LOGIN_VERIFYING_KEY`.
- `client.witness` accepts paths from `client.localWitness` (`registry`, `census`), so the indexer need not be asked for a particular wallet.
- `client.registeredCommitment(wallet)` reads which identity a wallet registered.
- `RelayerOperationExpiredError` in `@ghostlink/sdk`: the relayer proved that the operation never landed, so nothing changed on chain. `settle` throws it as soon as it knows, instead of waiting for the deadline and throwing `RelayerOperationPendingError`.
- `policyCanTrade` and `assertPolicyCanTrade`, `formatTokenAmount` and `mintDecimals` in `@ghostlink/common`.
- **The reference identity app offers a passkey as a second factor** before the wallet registers, with a plain warning about losing it. It cannot be added later.
- The identity app has tests for its screens, its settings and what it tells a site when a sign-in fails.
- The package check compiles the examples of every README and guide, React components included.

### Changed

- The packages use version 2 of `@noble/curves` and `@noble/hashes`, which need Node 20.19 or later. `engines` says so. If your own code passes keys or hashes between these libraries and GhostLink, nothing changes: both are plain byte arrays.
- The solver refuses a passkey signature with a high S value when it checks an intent. The chain refuses it too, so such a fill could never land.
- `WATCHER_PAGES_PER_TICK` defaults to 16 instead of 4, because a page now holds 250 signatures instead of 1,000.
- **`mainnet-beta` is refused while the checkout holds development verifying keys.** `scripts/deployment.mjs` and the build and deploy scripts stop with a pointer to the [ceremony](docs/CEREMONY.md). Devnet and local deployments are not affected.
- The example self-hosting configuration sets `SOLVER_MAX_SPREAD_BPS=0`: the solver never gives more value than it receives. Existing configurations are not changed; check yours.
- Packages are published by a separate job that only sees the archives the build job recorded, and only from `main`. npm trusted publishing is supported ([releasing](RELEASING.md)).
- The dependency audit runs every day and on lockfile changes, apart from the pull request checks.
- **Sweeps** no longer pay to create a home account for an empty token account: the relayer leaves such a source out and says so. The most token pairs in one sweep is 15, and a request that does not fit in one transaction is refused with the number that does.
- **The solver no longer pays more than the input is worth by default.** The default spread in the taker's favour is now 0, and prices older than 90 seconds are refused.
- Relayer packets that are proven never to have landed release their charge and reservation. Before, they stayed reserved for good.
- Only one unresolved request at a time may create a given pocket or registration, so repeats of one request under new IDs reserve money once.
- The relayer pays for one unresolved owner action per pocket and kind at a time, however the request is written or proved. Another one gets 409 `duplicate_request` until the first has landed or can no longer land.
- `/health` on the relayer and solver returns 503 when their journal was closed after a failed rollback.
- Rate limits count an IPv6 `/64` as one client. When more than 250 of them from one `/48` arrive within a minute, the others of that network share one quota, so that a single network cannot use up the limiter for everyone.
- The indexer honours `TRUST_PROXY=1`, like the relayer, solver and Actions. Without it, everybody behind your proxy counts as one client.
- **Indexer state of an earlier version is not read any more.** Create a new state directory with `initialize.js`; the indexer rebuilds it from chain history ([state](docs/INDEXER-OPERATIONS.md#configuration-and-migration)). Leaves, pockets and activity are now separate encrypted records, so saving a transaction no longer rewrites everything, and the 64 MiB limit is gone.
- **The indexer keeps answering while it scans.** Reads return 503 only when no scan has matched the chain yet, when the last one that did is older than five minutes by default, or when the chain contradicts it.
- The indexer and the watcher read transactions in parallel and go on at once while there is history left to read. `INDEXER_PAGES_PER_TICK` now defaults to 20, `INDEXER_TRANSACTIONS_PER_TICK` and `WATCHER_TRANSACTIONS_PER_TICK` to 1,000 and `WATCHER_DELIVERIES_PER_TICK` to 256.
- `INDEXER_PACE_MS` still defaults to 120, but is now the least time between two reads however many run at once. That is about 17 requests a second. Lower it, and `WATCHER_PACE_MS`, on a paid provider. Both services slow down when a provider refuses requests, for example with HTTP 429.
- When `INDEXER_PACE_MS` or `WATCHER_PACE_MS` is not set, that service now reads up to three times as fast while it is behind, about 50 requests a second, until the provider refuses a request. Set the variable, for example to 120, to keep the old limit.
- **The indexer restarts faster.** It hashes the trees level by level: 4 seconds for 20,000 leaves and 18 for 100,000 on a development PC, instead of over a minute and several minutes.
- The watcher's `/ready` returns 503 when an alert has waited five minutes. One refused alert no longer makes the whole watcher stop, so monitor this.

These changes need an edit in code that uses the packages:

- `conservativePolicy({ oracleFeeds, ...overrides })` needs price feeds. The policy it returned before could never trade, because the pocket program refuses a trade it cannot price. The SDK refuses to derive an authorization or a pocket for such a policy.
- `verifyLogin` requires `expect.session`. Pass `allowUnboundSession: true` only when what you check is not a sign-in.
- `request.fail(code)` in an identity app takes one of `not_completed`, `unavailable` or `request_refused`, and no message.
- A holdings claim through the handoff needs a `threshold` of at least 1 and a `maxAgeSlots` of at least 9,000 (`HANDOFF_MIN_CLAIM_AGE_SLOTS`). `requestLogin` and the identity app both refuse less.
- `client.pocketFor` needs the policy. `derivePocket` without one returns only the address (`PocketAddress`).
- `HandoffErrorCode` has one more member, `unsupported_request`, and `HandoffMessage` two more, `pocket-request` and `pocket-result`. A `switch` that TypeScript checks for completeness needs the new cases.
- Service addresses must use `https://`, except on this machine.
- `createBotAuthorizationServer(manager, ownerOrigin, options?)` takes `trustProxy`, `userRequestsPerMinute` and `failedRequestsPerMinute`.
- The identity app needs a fixed `IDENTITY_DOMAIN` off a local validator, and refuses to run without it.

Also changed:

- The READMEs and guides lead with signing in through an identity app. Proving with the identity in the page is described only for building an identity app.
- The examples, the guides and the Next.js starter's `GATE_MAX_AGE_SLOTS` now accept a snapshot up to about a day old (432,000 slots) instead of about half an hour, so members rarely need a new public snapshot for a visit. The balance can then be that old; set a shorter window if that matters more. The least the packages accept is still 9,000 slots, and a claim in a pocket opening can still reach back 9,000 slots at most.
- The identity app, the READMEs, the threat model and the guides say that registering or taking a snapshot in the middle of a sign-in can point the site to your wallet, and suggest doing both ahead of time. The identity app's home page offers the tokens that sites have asked you about.
- The Next.js guide says what the starter's first checks stop and what they do not, and recommends a rate limit per client in front of both sign-in routes.
- The server examples in the READMEs and the handoff document check the request's `Origin` header first, as the starter does. If you copied one, add the check.
- The documentation and the consent screens say that snapshots and pockets are public, what a balance check can give away in a small group, and that a home address should be fresh.
- `@ghostlink/verify` and `@ghostlink/prover-wasm` use snarkjs 0.8.1, which also checks that a proof's points are in the right subgroup. The packages no longer pull in `underscore`, so its three advisories are gone from `npm audit`.

### Fixed

- **The SDK asked a relayer for a transaction's status so often that it was refused.** It could send about 240 requests in a minute of waiting, while the reference relayer allows 30 per address, so a transaction that took longer than about 8 seconds could be reported as unconfirmed although it had landed. The checks now slow down by themselves. A `pollMs` you set is used as it is.
- `localWitness` hashes each tree node once instead of 26 times per leaf, so a private lookup in a large tree is about 25 times faster.
- The local stack that `GHOSTLINK_KEEP_RUNNING=1` leaves running stopped following the chain after a minute, because the local validator kept too little history. It now keeps about three hours.
- The relayer could save and charge a transaction without sending it when the confirmed chain lagged behind the processed one, which is normal on a public cluster.
- A relayed transaction that was finalized as failed stayed charged for rent it never paid. Only its network fee stays charged now.
- Slow general requests, status reads or sweeps could take every request slot of the relayer. The last slot is now kept for revoke and cancel. With the default `RELAYER_MAX_IN_FLIGHT=8`, at most 5 new general requests run at once (before: 7).
- Very long base58 input could block a service for seconds.
- Clients that never finish a request body could make a service answer 503 to everyone.
- `createBotAuthorizationServer` with `trustProxy` still counted unfinished bodies and connections per proxy, so a few slow clients behind it could keep everyone else out.
- A few clients that never finished their requests could keep everyone else out of a service. A new client now takes a place from whoever holds the most.
- One very large account, or one false slot number from a provider, could make every RPC provider look faulty.
- An RPC provider with a fast clock could shut out the honest ones for as long as its clock had been wrong. The pool now asks another provider from time to time, which limits this to one or two minutes.
- The relayer could take a packet that had landed for one that never did, when different providers answered the parts of the proof. One provider must now give all of it.
- Requests that would never land could use up another wallet's relayer quota.
- The relayer decrypted its whole journal on every probe and request.
- **A cut transaction log no longer stops the indexer and the watcher for good.** They rebuild what is missing from the transaction and from chain accounts, and the rebuilt trees must still match the chain. Transactions that only mention a GhostLink program are skipped. When something cannot be rebuilt, the message names the transaction and the way out.
- The indexer and the watcher know Anchor's built-in interface (IDL) instruction. It holds no GhostLink event. An instruction they do not know still stops them.
- The indexer and the watcher ask for 250 signatures at a time instead of 1,000, and for fewer when the provider's answer is too large. They used to repeat the same request.
- The indexer and the watcher give a provider 10 seconds to return a transaction, not 1.5, and 20 seconds in all. Other reads and other services keep their limits. When one transaction still fails several times in a row while others load, its signature is now in the error and the log, so that you can supply its log. An outage names no transaction.
- The watcher's `/health` and `/ready` also show `lastError`, `catchingUp`, `pendingTransactions` and `appliedThroughSlot`. A transaction it cannot read is named there, not only in the log.
- The indexer seals what a scan's list says about each transaction, like its other records. Saved state is converted at the first start; do not open it with an older version afterwards. An unfinished scan reads its lists again.
- The watcher finds a transaction that the provider lists late, behind the place it had reached, and sends its alert. It looks back 300 slots, about two minutes, on every scan. Before, such a transaction was never read and nothing said so. Saved state is converted at the first start; do not open it with an older version afterwards.
- The indexer does the same for pocket transactions. A missing registration or snapshot already showed as a tree that does not match the chain.
- A scan of the watcher can now have more than 1,000,000 transactions. It is processed in parts, the oldest first.
- An alert that the receiver refuses no longer holds back other alerts. It is retried with growing delays. When 10,000 alerts are waiting, the oldest one refused for at least 24 hours is written to the log in full and given up, so that it cannot stop the watcher for every pocket.
- The watcher sends a dropped timelock transaction again and replaces an expired one. It used to wait for a finalized answer at a slot that was only processed.
- A sign-in no longer fails because the indexer was checking its history for a moment.
- A registration that never landed could not be tried again for a day. `register` now sends it once more under a new request ID, and never while the first one could still land. The identity app says in plain words whether nothing was registered or the registration is still under way.
- `settle` keeps a sent operation after any later failure, so it can be continued instead of sent again.
- The freshness bound in the examples no longer goes below zero on a new validator (`slotsAgo`).
- The identity app could keep asking for a saved passkey that does not open the wallet's identity, so the right one could not be picked. It now forgets one that turns out wrong, and offers **Use another passkey**.
- Pressing **Approve** twice in the identity app made two proofs, and could show an error after the site had already signed the user in. It now proves once, and Approve and Decline rest until it is done.
- The identity app keeps "registered", "revoked" and "swept" messages on screen, and shows amounts in whole tokens when it knows the decimals.
- The React button closes the sign-in window when it leaves the page.
- An indexer address with a path or a trailing slash works.

### Security

- `scripts/selfhost.sh` no longer puts RPC URLs, webhook secrets or other settings on command lines, where other users of the machine could read them. If other people use your server, stop and start the services with this version and replace the RPC key and webhook secrets.
- **What a site learns from a failed sign-in** is one of three fixed codes with a fixed sentence. An error text, which can name the wallet, stays in the identity app. SDK error messages no longer contain request paths; the path is a separate field.
- With a chain reader, the SDK checks that the tree roots an indexer serves are the program's own, and believes a revoke or sweep only when the chain shows it (`UnknownRootError`, `OwnerActionUnconfirmedError`).
- `proveLogin` publishes no snapshot root when no balance was asked for, and refuses a prover's answer that differs from what was asked.
- `verifyLogin` checks everything it can before its first network call, the proof included. A request with a changed root now gets `invalid_proof` instead of `unknown_root` or `roots_unavailable`; answers for proofs that hold are the same.
- The bot's consent server counts requests per Telegram user after sign-in, so requests that never signed in cannot use up anyone's allowance.
- The Next.js starter signs its challenges instead of storing them, refuses oversized requests before reading them, and answers "busy" instead of failing when its stores are full.
- The identity app sends a full Content Security Policy with script nonces and a fixed list of hosts it may connect to.

## 0.1.0 — 2026-11-10

The first tagged release. The packages are not on npm yet; the release carries installable archives with checksums and the development proving files.

### Added

- **Run it yourself.** A deployment manifest describes one deployment (cluster, genesis, three program IDs, verifying-key digests). One command builds the programs for your own program IDs, a guarded script deploys them, and the SDK, bot and services follow the manifest ([deployments](docs/DEPLOYMENTS.md)). One script initializes, starts, checks and stops the five services ([self-hosting](docs/SELF-HOSTING.md)), and a tool shows, sets and withdraws the census snapshot fee.
- **Sign-in for any site.** A versioned popup handoff between a site and an identity app on another origin, a reference identity app, a Next.js starter and a guide ([identity handoff](docs/IDENTITY-HANDOFF.md), [guide](docs/guides/nextjs-login.md)). The site never holds the user's identity.
- **The whole journey in the SDK.** `register`, `snapshot`, `witness`, `proveOwnerAction` and `submitOwnerAction` (sweep, revoke, policy changes), a dependency-free chain reader, and typed errors with stable codes from the relayer and `verifyLogin`.
- **Front-end runtime support.** `createWorkerProver` proves in a Web Worker; `@ghostlink/react` is a client module; `@ghostlink/verify` loads without Node built-ins and compiles its verifying key in.
- **Proving files without circom.** `node scripts/proving-artifacts.mjs fetch` downloads the development proving files from this release and checks them by SHA-256.
- **Trusted-setup ceremony tooling** and a script that compares a deployed program with a local build ([ceremony](docs/CEREMONY.md)).
- Runnable examples, contributor guides, issue templates and a manual npm release workflow with provenance.

### Changed

- **Census and registry** keep one root per 150-slot bucket, charge a snapshot fee controlled by the deployment's operator, and refuse snapshots through CPI or beside other instructions ([ADR 0005](docs/adr/0005-census-spam-resistance.md)). Their account layouts changed.
- **Pocket** refuses speculative buys of freezable tokens and can write off a frozen position, pins oracle prices to Pyth's sponsored push feeds with tighter freshness and confidence, enforces daily caps over a rolling window, retires authorizations issued before a revoke, and measures wrapped SOL delivery in lamports ([ADR 0006](docs/adr/0006-pocket-hardening.md)). The PocketV3 layout changed.
- `verifyLogin` requires `expect.minSlot` for a holdings claim and returns a discriminated result with a `code`.
- `openSession` reads the claim from the proof and waits for confirmation.
- Public clusters are no longer refused outright: they need a deployment manifest with their own program IDs.

### Security

- **Development proving keys were forgeable.** The setup script skipped the phase-2 contribution, which left delta equal to gamma, so anyone could forge login and owner proofs from the verifying key alone. The setup now adds a random contribution and verifies it; the keys, fixtures and compiled-in verifying keys were regenerated; tests reject degenerate keys and the textbook forgery.
- A cancelled passkey prompt can no longer lead to a new passkey that replaces the one an identity depends on.
- The relayer simulates a request before reserving any fee or rent.
- Rate limits use the proxy-appended client address.

### Known limits

- No official public deployment of this code exists yet. The hosted devnet app runs an earlier version.
- The proving keys are single-party development keys. A public multi-party ceremony and an external audit are required before real funds.
- A production solver must push fresh Pyth prices itself to meet the 30-second oracle freshness bound.
