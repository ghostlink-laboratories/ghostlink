# Indexer recovery and operations

The hosted indexer rebuilds registry/census trees and derived Pocket history from **finalized** RPC transactions. It reads both on-chain tree accounts in one contextual request and saves that slot, both leaf counts and both current roots as the scan's authenticated anchor. It stages history in a scoped SQLite spool and applies it in chronological order through that slot. Newer transactions wait for the next scan. While a scan runs, reads keep answering from the last scan that matched the chain. Roots, paths, leaves, bindings and census snapshots are served only for leaves whose root-history bucket ended by that scan (see [Root-history buckets](#root-history-buckets)). The SDK must still verify served roots and current authorization against the chain; the indexer does not grant bot permission.

## Catch-up and consistency

Each tick admits a bounded number of signature pages and transactions. While a scan has work left, the next tick starts at once. The poll interval applies only when a scan is complete or a tick failed. Pagination progress survives restart, including pages collected before the first event is applied. A saved cursor must actually appear in the provider's history: a short page that omits it fails closed. A page holds at most 250 signatures. When the provider's answer is larger than the RPC pool accepts, the indexer asks for half as many at the same place, down to one, and for more again once pages arrive. Each page is judged by the size it was asked with. Repeated pages/signatures, descending-order violations, conflicting slots/status, malformed boundaries and contradictory same-slot ordering are refused. Transactions shared by several programs are processed once with the merged ordering constraints.

Providers sometimes list a transaction late, after newer ones. A registration or snapshot that is missing this way shows when the scan ends, because the trees do not match the chain. Pocket activity has no such check. So each scan reads the pocket program's list on past its cursor, down to 300 slots (about two minutes) before the end of the previous scan, and applies what it does not know. The signatures it applied in that range are saved with the state, so nothing is applied twice, and what newer transactions did to the same pocket stands. 300 slots is more than twice the 128 at which a node calls itself behind by default. A pocket transaction listed later than that is not found, and nothing reports it.

Scanning completes for every configured program before application starts. Within ascending slots, the indexer topologically orders constraints from the program lists; a tick can stop partway through that ordered work. Up to 256 transactions are taken off the spool at a time, or one whole slot if it holds more. The whole backlog is not loaded into a JavaScript Map.

Transactions are read several at once, up to `INDEXER_FETCH_CONCURRENCY`, and applied strictly in order, up to 16 at a time. If a read fails, the transactions before it are still applied and saved, and the loop waits for the poll interval.

Reads are spaced at least `INDEXER_PACE_MS` apart. If you leave it unset, that is 120 ms, and while the indexer has more to read than one tick can finish the time shrinks step by step to 40 ms. A value you set is a hard limit, also when it is 120: reads are never closer together than that. When the provider refuses or fails a read, for example with HTTP 429, the time between reads doubles, up to one second, and shrinks slowly back to your setting as reads succeed. The RPC pool also leaves a failing endpoint alone for half a second, then for up to eight. A provider with a rate limit is therefore asked less, not more. After a refusal the indexer also keeps to 120 ms for five minutes, even if it is behind.

Anyone can name a GhostLink program in a transaction that does nothing to it. Such a transaction changes no tree and raises no alert, but it is listed with the others and has to be read. Many of them put the indexer behind; it reads all of them and loses nothing, and the served trees get older until it has caught up. What helps is a provider of your own or a paid plan, with a lower `INDEXER_PACE_MS`.

Successful transaction reads must match the requested signature and saved slot. Failed transactions contribute no events. A transaction with no top-level instruction to one of the three programs contributes none either, whatever its log says: anyone can list a program among a transaction's accounts, and every GhostLink instruction refuses to be called from another program. For the rest, missing metadata or logs and inconsistent invocation framing stop progress; a log the runtime cut short is rebuilt (see [Unreadable transactions](#unreadable-transactions)). What a run of transactions changes is worked out and checked first, then saved in the same SQLite FULL transaction that takes them off the spool, and only then added to memory. An event that is refused or a write that fails changes neither. A process exit cannot durably dequeue a transaction without its derived records.

The hosted `/webhook` requires the configured shared secret and returns HTTP 202 as a polling hint. It does **not** apply webhook logs to checkpoint state. This prevents late webhook delivery from reordering Pocket state around the ordered poller. The lower-level in-process server still supports direct fixture/offline ingestion, which has no hosted ordering/readiness guarantee.

Before accepting a completed scan, both rebuilt tree counts and roots must exactly match the saved finalized anchor. A mismatch preserves the active scan and applied checkpoint, does not advance the completed-scan slot, and refuses readiness. The original anchor survives partial-scan restart; a later account read cannot replace it. Missing accounts, wrong owners/discriminators/layouts, invalid counts/cursors/field encodings and regressing RPC contexts are refused. This also catches a falsely empty history result when an on-chain tree is nonempty.

RPC pagination and account responses are still provider evidence. Matching roots verifies the reconstructed tree contents, not every Pocket event, historical binding field, provider honesty or complete business history. Fresh bootstrap needs an archival provider covering the deployment's complete history. Independent provider/business-history reconciliation remains a release gate. Do not reset cursors or delete state to conceal missing history.

## Pocket records

`GET /pockets/<app id hex>` returns what the indexer last saw of a pocket, `GET /activity/<pocket>` its newest events. A pocket's `pendingChange` is set from a proposal until the change is executed or cancelled:

- `changeId`: the change's number in this pocket, never used twice. A cancelled change that is proposed again has a new one.
- `executableAt`: unix seconds. The change cannot be executed before this time.
- `proposedSlot`: the change must also wait 216,000 slots from this slot. Show both waits, because an outage uses up the time but not the slots.

A `SweptHome` event carries `notSwept`, the token accounts separated by commas, if some of the accounts the sweep named still held the pocket's tokens when the transaction ended. The program skips a frozen account, for example, and moves the rest. The list comes from the token balances the provider returns with the transaction. Without them the event says nothing about skipped accounts, so its absence does not prove that everything was swept.

## Unreadable transactions

The Solana runtime keeps about 10 KB of log per transaction and then writes the line `Log truncated`. Events after that line are lost from the log. The indexer rebuilds them:

- A registration comes from the instruction's commitment and wallet, and from the on-chain binding account, which holds its leaf index and slot.
- A census snapshot comes from the balances the RPC records with the transaction. A snapshot transaction may hold nothing else that moves funds, so a token balance is the same before and after it. For native SOL the snapshot fees are replayed in order and must end at the recorded balances.
- Pocket activity comes from the instructions. A value only the log held is left out and the entry is marked `logTruncated`. An owner's sweep is always marked, because only its log says whether it wrote off a position in a frozen account.
- The id and the time of a proposed change are in no instruction. They come from the pocket account, and only while it still holds the change proposed in that slot. If the change has been cancelled, executed or replaced since, they are left out, even when the same change was proposed again.

Any event that survived in the log must agree with the same method. The next event's root and the finalized tree accounts still have to match, so a wrong rebuild cannot be served.

The census program keeps its own logs short. A snapshot's transaction holds nothing but compute-budget instructions and at most eight snapshots, which stay below the limit. Only a provider that keeps less log than usual can still cut one. Ask another provider then, because a token snapshot cannot always be rebuilt: a node records token balances only for a transaction that names a token program.

Some transactions cannot be read or rebuilt: the RPC returns no metadata, balances that do not add up, an instruction this version does not know, or a transaction version its client library cannot parse. The indexer then stops there. `poller.lastError` in `/health` and the log name the signature and the reason. Nothing after it is applied, and reads continue until the served trees are too old.

The same happens when the providers do not return a transaction at all, or not within 10 seconds each. One failed read says nothing about the transaction, so the indexer waits for three in a row. Then it first asks for a transaction that loaded before. If that one loads and the next read of the other one fails again, the indexer names the other one: `reading it failed 4 times in a row, although the RPC answers requests for others`. If neither loads, the provider is at fault and no transaction is named. `poller.lastError` is then `ingestion failed; preserving the durable checkpoint`, as it is when a list of signatures cannot be read. In both cases the indexer keeps trying and goes on by itself once the read succeeds.

To go on past a transaction that is named:

1. Try another provider. An archival node often has metadata a pruned one lost. A node of your own started with a larger `--log-messages-bytes-limit` returns the whole log for transactions it replays.
2. If the message says the instruction or version is unknown, check for a newer indexer first.
3. Otherwise take the transaction's complete log from a source you trust and put it in a JSON file: an object of signature to the list of every log line. An empty list says that you checked the transaction and it holds nothing to index.

   ```json
   { "<transaction signature>": ["Program <id> invoke [1]", "Program data: <base64>", "Program <id> success"] }
   ```

   Set `INDEXER_LOG_OVERRIDES_PATH` to that file and restart. Each use is logged. Remove it once the scan is complete.

A supplied log is trusted for its text, not for its effect on the trees. If it is wrong, the scan ends with `indexed trees do not match finalized scan anchor` and names up to 20 transactions that were rebuilt or supplied since the service started. Records already saved are not taken back: create a new state directory, correct the file and let the indexer rebuild from chain history. The trees do not check Pocket activity, so a wrong Pocket log is not noticed.

## Root-history buckets

The registry and census programs keep their last 128 roots one per 150-slot bucket (about a minute; [ADR 0005](adr/0005-census-spam-resistance.md)). Appends inside a bucket overwrite that bucket's ring entry, so only a bucket that has ended has a root that stays on chain, for at least 128 buckets (about 2.1 hours) however busy the tree is. The indexer records each leaf's slot from its event (`Registered.slot`, `SnapshotTaken.slot`). After a completed scan through slot S, every bucket that ends by S is complete; a later leaf of the same tree also shows that its earlier buckets have ended.

The read routes cover exactly the leaves of completed buckets:

- `/roots/:tree` lists one root per completed bucket, most recent last, within the ring's 128 entries. `nextIndex` counts the covered leaves and `completeBeforeSlot` is the first slot not yet covered.
- `/path/:tree/:leafIndex` proves against the newest completed root. `/leaves/:tree` stops at the same leaf, so a client-side rebuild ends on that root.
- `/registry/binding/:wallet` and `/census/latest` return entries of completed buckets only, so `/census/latest` can return an older snapshot while a newer one waits.
- A leaf the indexer holds but cannot serve yet answers HTTP 404 with `completesAfterSlot`, the last slot of its bucket. Retry once the indexer has scanned past it: about a minute after a registration or snapshot, plus finality.

The state stores every leaf with its slot and the binding or snapshot it stands for. Which leaves are served is worked out from the slots and the last completed scan.

## Configuration and migration

Use Node 22 and private paths outside version control:

| Variable | Meaning |
| --- | --- |
| `INDEXER_GENESIS_HASH` | Independently approved chain identity; must suit the deployment manifest |
| `GHOSTLINK_DEPLOYMENT` | Path to the [deployment manifest](DEPLOYMENTS.md) naming the cluster, genesis and program IDs. Unset means the built-in localnet deployment, which refuses public genesis hashes. Set it identically for `initialize.js` and the service; the state scope pins the programs |
| `RPC_ENDPOINTS_PATH` or `RPC_URL` | Approved transport providers; see [RPC operations](RPC-OPERATIONS.md) |
| `INDEXER_STATE_PATH` | Durable SQLite checkpoint and scan spool |
| `INDEXER_STATE_KEY_PATH` | Exactly 32 raw random bytes from the operator's secret system |
| `INDEXER_STATE_ID` | Independently pinned 64-character hexadecimal ID of this initialized database; required on every hosted start |
| `POLL_MS` | Poll interval, default 5,000 ms; accepted range 50–30,000 |
| `INDEXER_MAX_SNAPSHOT_AGE_MS` | How old the served trees may get before reads answer 503. Default 300,000 (five minutes); accepted range 30,000–1,800,000 |
| `INDEXER_FETCH_CONCURRENCY` | Transactions read from the provider at once, default 24, maximum 48. Each read is two requests, one of them the chain check of the [RPC pool](RPC-OPERATIONS.md) |
| `INDEXER_PAGES_PER_TICK` | Default 20, maximum 100. A page holds at most 250 signatures |
| `INDEXER_TRANSACTIONS_PER_TICK` | Default 1,000, maximum 10,000 |
| `INDEXER_TICK_BUDGET_MS` | Admission time budget, default 10,000 ms, maximum 30,000; already admitted RPC reads finish under the transport deadline |
| `INDEXER_PACE_MS` | Least time between two reads, however many run at once. Maximum 1,000. Unset, it is 120, and down to 40 while the indexer is behind and the provider refuses nothing. 120 allows about 8 reads a second, which is about 17 requests a second because the RPC pool checks the chain before each read; 40 allows about 25 reads and 50 requests. A value you set is never undercut. On a paid provider lower it: 20 allows about 50 reads a second, and 0 sets no limit. Raise it for a provider that allows less. Solana's [public endpoints](https://solana.com/docs/references/clusters) allow less than the default: when this was written, 40 requests of one kind in 10 seconds for everything you run on one address. Set this and `WATCHER_PACE_MS` to 600 or more there |
| `INDEXER_LOG_OVERRIDES_PATH` | Optional JSON file with complete logs for [unreadable transactions](#unreadable-transactions) |
| `TRUST_PROXY` | `1` tells clients apart by the last `X-Forwarded-For` entry. Set it only behind exactly one reverse proxy that you run; without it, everybody behind that proxy shares the limits of one client (64 connections) |
| `WEBHOOK_SECRET`, `PORT` | Optional authenticated polling hints; HTTP port defaults to 8787 |

Hosted startup opens an authenticated **existing** database and checks its encrypted instance ID against `INDEXER_STATE_ID` before acquiring ownership. Missing/empty/wrong-scope files, missing schema, identity, state head, records, progress floor or scan checkpoint are errors. It never creates replacement state. It also refuses legacy `PERSIST_PATH` and any `INGEST_COMMITMENT` other than `finalized`.

Provision an explicit new development rebuild separately, using an exclusive directory:

```sh
INDEXER_GENESIS_HASH=<approved-local-validator-genesis> \
  node services/indexer/dist/initialize.js /private/new-indexer
```

The initializer writes a fresh key, database, scope and final `deployment.json` completion manifest. It makes no network calls and starts no service. Store the manifest's `stateId` independently in operator configuration; do not derive it from whichever database happens to be mounted at startup. Existing directories are refused. Preserve partial output after an interrupted initialization for inspection. Known devnet/mainnet genesis hashes are refused while this candidate has no verified public deployment.

State of an earlier version is refused with a message that says so. It kept everything in one record that was rewritten for every transaction, and it did not keep the wallet, mint and amount of each older snapshot, which the new records need. There is no migration, because everything in the state can be rebuilt from public finalized history: run `initialize.js` for a new directory, point `INDEXER_STATE_PATH`, `INDEXER_STATE_KEY_PATH` and `INDEXER_STATE_ID` at it, let it catch up beside the old service, then switch clients. Keep the old directory until the new one is ready. A legacy in-progress scan without a tree anchor is refused by the hosted poller; do not invent an anchor from today's accounts. A JSON snapshot is not silently imported as a trusted production checkpoint. The existing V1 deployment is unchanged.

State is scoped to the genesis, ordered program IDs and commitment. Each leaf, pocket and activity entry is its own encrypted, authenticated record. A small encrypted head holds the tree sizes and roots, the record counts and the scan cursors. Every record is bound to its database, its kind and its position. At start the indexer reads all of them and refuses one that is missing, moved, altered, added, older than the head knows, or taken from another database, even one with the same key. Public signatures, slots and ordering indexes of the current scan are stored as SQLite metadata and removed when it completes; what the provider's list said about each transaction, its slot and whether it failed, is also sealed and checked before use; after that only the newest signature of each program is kept, as its cursor. An idle scan has an explicit null checkpoint, so deletion cannot masquerade as inactivity. Authenticated counts of pending transactions, program memberships, scanned signatures and ordering edges are updated atomically with spool changes and checked before admission, before each round of application and at completion. Missing rows stop progress instead of silently skipping history. Missing state can never be replaced by the poller's empty in-memory store.

Restrict the whole directory and its WAL files. Counts detect missing rows; they are not cryptographic authentication of the ordering indexes or proof of provider completeness. State saved by an earlier version is converted when it is opened. An unfinished scan then reads its lists again from the saved cursors; what it had already applied stays. The instance pin detects replacement databases, not an authentic older copy of the same database. Wrong scope/key and marked backup-restoration epochs are refused; manual rollback still requires independent history reconciliation. This does not hide on-chain transaction metadata or provide an independently verifiable history archive.

A fenced 90-second ownership lease permits one active worker. The entry point renews it every 15 seconds. Another worker is refused while it is valid; an expired worker cannot commit after takeover. Graceful shutdown releases it. After a crash, wait for lease expiry rather than deleting the database. Correct host time and local durable storage are prerequisites. Independent database copies do not coordinate ownership and are not a high-availability deployment.

One scan can hold 10,000,000 pending transactions, up to three times that many scanned program/signature memberships, and 65,536 transactions in one slot. The newest 5,000 activity entries are kept, over all pockets. Each transaction is limited to 2,048 log lines, 64 KiB of log text and 256 decoded events. Capacity exhaustion refuses further work; it never discards history. The derived state has no fixed size limit: the disk and the memory for both trees set it.

The cost of saving a transaction does not grow with the history. Measured on one development PC with `node services/indexer/bench/storage.mjs`, where every user has a registration, a census snapshot and a pocket:

| Users | State file | Saving one transaction | In runs of 16 |
| --- | --- | --- | --- |
| 1,000 | 1.7 MiB | 1.9 ms | 0.4 ms each |
| 10,000 | 10.6 MiB | 0.8 ms | 0.2 ms each |
| 100,000 | 89.5 MiB | 0.7 ms | 0.1 ms each |

`node services/indexer/bench/throughput.mjs` measures ingestion against a local provider that answers every request after 50 ms. On the same PC, with `INDEXER_PACE_MS=0` and otherwise default settings, it applied 75 registrations a second, and 181 transactions a second that only name a GhostLink program. The default pace allows about 8 transactions a second, or 30,000 an hour, and three times as many while the indexer is behind and the provider allows it. Hashing the tree takes about 7 ms per leaf, which limits one process to roughly 140 leaves a second whatever the provider does. These are single measurements, not a guarantee; repeat them on your own hardware and provider.

A restart reads the state back and hashes both trees again. On the same PC that took 4 seconds for 20,000 leaves and 18 seconds for 100,000 (`bench/storage.mjs` prints it as `restartSeconds`, with two leaves for each user). The indexer keeps its ownership of the state meanwhile, but it does not answer until it is done. For no interruption, run a second instance with its own state.

Retention of the scan history, backup, key rotation and rollback reconciliation remain release work.

Census growth is permissionless but not free. The census program accepts a snapshot of any account, including an arbitrary address taken as its own native-SOL holding, from anyone who pays the network fee plus the census snapshot fee (100,000 lamports by default, set by the census upgrade authority); the relayer's identity-free `/snapshot` route can pay both for them. Every such transaction adds a census leaf and usually a new latest-snapshot entry. Outsiders can therefore make the state, the memory it needs and the restart time grow, at that price per leaf. Monitor census leaf growth, disk space and restart time.

## Readiness and shutdown

Reads answer from the served snapshot: both trees as they stood when the last scan matched its finalized anchor and its roots were found in the chain's rings. A later scan never changes that snapshot until it has passed the same checks itself. After a reconciled scan, one contextual **confirmed** account read verifies that each tree's ring still holds the root to be served as the entry for its bucket. A root pushed out by 128 later buckets is unavailable. A different root for that bucket, a missing entry while older entries remain, and contradictory or regressing accounts fail closed. Confirmed availability does not replace finalized ingestion.

`/ready` returns 200 while there is a served snapshot younger than `INDEXER_MAX_SNAPSHOT_AGE_MS` and this worker still owns the pinned state with its required records. Its body and `/health` give the snapshot's `slot`, the time `at` which the chain was first seen at that slot, its `ageMs` and the `maximumAgeMs`. A provider that keeps answering with the same slot does not make the snapshot look recent. `/roots/:tree` and `/leaves/:tree` carry `completeBeforeSlot`, the first slot their answer does not cover. With the default 5-second poll a served root is normally a few seconds behind finality, plus the wait for its bucket to end.

`/health` stays 200 for diagnosis: `ok` is false while the last tick failed, whether or not reads continue, and `poller.lastError` says why. It is one of this service's own messages; provider text is never shown.

The hosted roots, paths, leaves, bindings, census, Pocket/activity and stats routes answer 503 only in these cases:

- no scan has been reconciled since the service started;
- the served snapshot is older than the limit, for example after a provider outage, or because a scan cannot finish;
- the chain's own ring contradicts the roots, or has pushed them out;
- ownership of the state was lost, required records are missing, or the service is draining.

A failed or slow scan alone does not withdraw anything. A scan that does not match the chain is never served; the snapshot before it is, until it is too old. Pocket, activity and stats answers are not part of the snapshot: they show each finalized transaction as soon as it is applied, and the trees do not vouch for them. Clients must still retry a 503 with backoff. The `poller` object of `/health` also has `rootReconciliationRequired`, `rootsUsable`, `rootsCheckedAt`, `catchingUp`, `pendingTransactions` and `appliedThroughSlot`; they are not a promise of future proof acceptance.

SIGTERM/SIGINT stops new webhooks and polling admission. Already admitted pages and transactions finish and are saved; the service waits up to 30 seconds before forced termination. The durable state remains authoritative after either exit.

Finality introduces delay. Turnover cannot push a served root out of the ring faster than 128 buckets (about 2.1 hours), but a root served near the end of that window can still leave the ring before a slow proof lands. Readiness is recent evidence, not a root reservation. Test sustained root-ring availability, owner onboarding latency and required ingestion throughput under representative traffic; do not remove finality or change the ring merely to make readiness green. Confirmed-fork rollback and production archival/provider guarantees are separate release requirements.

## Reproduction

```sh
pnpm --filter @ghostlink/indexer... build
pnpm --filter @ghostlink/indexer test
# Speed and storage, each under a minute:
node services/indexer/bench/throughput.mjs
node services/indexer/bench/storage.mjs
# Unix signal drill, also run by Linux CI:
node services/indexer/test/drain-drill.mjs
# Requires prepared disposable validator/program/circuit artifacts:
INDEXER_FINALIZED_DRILL=1 bash scripts/localnet-e2e.sh
```

Tests cover late, slow and never loading transactions, oversized pages, foreign transactions, cut logs and their rebuild, missing or inconsistent logs, supplied logs, repeated pages, bounded multi-tick history, parallel reads that answer out of order or fail, restart with the original anchor while the chain advances, same-slot cross-program ordering, a real child exit after checkpoint, actual SQLite rollback, missing, moved, altered, older and foreign records, ownership takeover/fencing, omitted/conflicting trees, malformed accounts, stale contexts, ring eviction, reads during a scan and an outage, HTTP refusal and hosted webhook hints. The rebuild of cut logs is tested against synthetic transactions, not yet against a real node. The Unix process drill holds a transaction read, sends SIGTERM, releases the response, then checks that restart retains the cursor without replay. The local validator rejects omitted history against actual finalized accounts, reconciles roots, and exercises the complete SDK/pocket flow. Live archival acceptance, production load/soak, alerts, coordinated migration and the [mainnet release gates](MAINNET-READINESS.md) remain open.

RPC semantics: [contextual account reads](https://solana.com/docs/rpc/http/getmultipleaccounts), [signature pagination](https://solana.com/docs/rpc/http/getsignaturesforaddress) and [transaction identity and metadata](https://solana.com/docs/rpc/http/gettransaction).
