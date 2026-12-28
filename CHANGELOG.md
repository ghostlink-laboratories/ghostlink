# Changelog

Notable changes to GhostLink. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions are 0.x: the protocol, account layouts and package APIs can still change between releases, and nothing here is for real funds.

## Unreleased

### Added

- **A development container** with the toolchain CI uses, so that the programs can be built from Windows and macOS. `scripts/install-solana-tools.sh` installs the same checked Agave release and platform tools on any Linux x86-64 machine.
- `scripts/deploy-programs.sh --priority-fee`. When a deployment stops halfway, the script now names the buffer account that holds the SOL, resumes from it on the next run, and prints the command that refunds it.
- `scripts/selfhost.sh run` runs one service in the foreground for systemd, and `rotate-logs` limits the size of the logs. The self-hosting guide has a systemd unit that restarts services and starts them at boot.
- What a deployment costs in SOL, and what running one costs, in the [deployment guide](docs/DEPLOYMENTS.md#what-it-costs).
- **The relayer keeps part of its budget for emergencies.** By default one tenth of the daily budget and 1,000 journal records can only be used by revoke, cancel and sweep, so new pockets can no longer use up what an owner needs. Set it with `RELAYER_OWNER_RESERVE_LAMPORTS`. `/ready` reports `ownerActionsOnly` when only those still fit. With the defaults, creating pockets now needs a payer balance of 0.25 SOL plus the cost, up from 0.05 SOL.
- Rent for home token accounts that sweeps create has its own daily limit, `RELAYER_SWEEP_RENT_BUDGET_LAMPORTS` (default 0.1 SOL).
- The solver settles and removes finished journal records after 24 hours, once they can no longer lead to a trade.
- The receipt reason `expired_without_landing`, the error code `duplicate_request` and the reconcile outcome `verified-expired` on the relayer.

### Changed

- **`mainnet-beta` is refused while the checkout holds development verifying keys.** `scripts/deployment.mjs` and the build and deploy scripts stop with a pointer to the [ceremony](docs/CEREMONY.md). Devnet and local deployments are not affected.
- The example self-hosting configuration sets `SOLVER_MAX_SPREAD_BPS=0`: the solver never gives more value than it receives. Existing configurations are not changed; check yours.
- Packages are published by a separate job that only sees the archives the build job recorded, and only from `main`. npm trusted publishing is supported ([releasing](RELEASING.md)).
- The dependency audit runs every day and on lockfile changes, apart from the pull request checks.
- **Sweeps** no longer pay to create a home account for an empty token account: such a source is refused, by name. The most token pairs in one sweep is 15, and a request that does not fit in one transaction is refused with the number that does.
- **The solver no longer pays more than the input is worth by default.** The default spread in the taker's favour is now 0, and prices older than 90 seconds are refused.
- Relayer packets that are proven never to have landed release their charge and reservation. Before, they stayed reserved for good.
- Only one unresolved request at a time may create a given pocket or registration, so repeats of one request under new IDs reserve money once.
- `/health` on the relayer and solver returns 503 when their journal was closed after a failed rollback.
- Rate limits count an IPv6 `/64` as one client.

### Fixed

- The relayer could save and charge a transaction without sending it when the confirmed chain lagged behind the processed one, which is normal on a public cluster.
- Very long base58 input could block a service for seconds.
- Clients that never finish a request body could make a service answer 503 to everyone.
- One very large account, or one false slot number from a provider, could make every RPC provider look faulty.
- Requests that would never land could use up another wallet's relayer quota.
- The relayer decrypted its whole journal on every probe and request.

### Security

- `scripts/selfhost.sh` no longer puts RPC URLs, webhook secrets or other settings on command lines, where other users of the machine could read them. If other people use your server, stop and start the services with this version and replace the RPC key and webhook secrets.
- **The watcher warns when a session is opened** on a pocket, so that an owner sees one they did not open.
- `INDEXER_LOG_OVERRIDES_PATH` and `WATCHER_LOG_OVERRIDES_PATH` take a file with the complete logs of transactions that no provider returns whole ([indexer](docs/INDEXER-OPERATIONS.md#unreadable-transactions), [watcher](docs/WATCHER-OPERATIONS.md#unreadable-transactions)).
- `INDEXER_MAX_SNAPSHOT_AGE_MS`, `INDEXER_FETCH_CONCURRENCY` and `WATCHER_FETCH_CONCURRENCY`.
- `WATCHER_PACE_MS`: the watcher now leaves 120 ms between reads by default, like the indexer.
- `IncrementalTree.fromLeaves` in `@ghostlink/common` builds a tree from all its leaves at once, with about one hash a leaf instead of 26.
- The indexer's `/ready` and `/health` say how old the served trees are. The watcher's say how many alerts are undelivered, since when, and how many were given up.
- Two short benchmarks for the indexer, `services/indexer/bench/throughput.mjs` and `storage.mjs`.

### Changed

- **Indexer state of an earlier version is not read any more.** Create a new state directory with `initialize.js`; the indexer rebuilds it from chain history ([state](docs/INDEXER-OPERATIONS.md#configuration-and-migration)). Leaves, pockets and activity are now separate encrypted records, so saving a transaction no longer rewrites everything, and the 64 MiB limit is gone.
- **The indexer keeps answering while it scans.** Reads return 503 only when no scan has matched the chain yet, when the last one that did is older than five minutes by default, or when the chain contradicts it.
- The indexer and the watcher read transactions in parallel and go on at once while there is history left to read. `INDEXER_PAGES_PER_TICK` now defaults to 20, `INDEXER_TRANSACTIONS_PER_TICK` and `WATCHER_TRANSACTIONS_PER_TICK` to 1,000 and `WATCHER_DELIVERIES_PER_TICK` to 256.
- `INDEXER_PACE_MS` still defaults to 120, but is now the least time between two reads however many run at once. That is about 17 requests a second. Lower it, and `WATCHER_PACE_MS`, on a paid provider. Both services slow down when a provider refuses requests, for example with HTTP 429.
- **The indexer restarts faster.** It hashes the trees level by level: 4 seconds for 20,000 leaves and 18 for 100,000 on a development PC, instead of over a minute and several minutes.
- The watcher's `/ready` returns 503 when an alert has waited five minutes. One refused alert no longer makes the whole watcher stop, so monitor this.

### Fixed

- **A cut transaction log no longer stops the indexer and the watcher for good.** They rebuild what is missing from the transaction and from chain accounts, and the rebuilt trees must still match the chain. Transactions that only mention a GhostLink program are skipped. When something cannot be rebuilt, the message names the transaction and the way out.
- An alert that the receiver refuses no longer holds back other alerts. It is retried with growing delays. When 10,000 alerts are waiting, the oldest one refused for at least 24 hours is written to the log in full and given up, so that it cannot stop the watcher for every pocket.
- The watcher sends a dropped timelock transaction again and replaces an expired one. It used to wait for a finalized answer at a slot that was only processed.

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
