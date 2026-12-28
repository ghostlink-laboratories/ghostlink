# Durable relayer submissions

The V2 relayer saves each signed transaction and its fee/rent reservation in an encrypted SQLite journal **before** broadcast. Registration, census snapshots, session opening and owner actions use the same submission contract. This candidate is tested on disposable local validators. It refuses known public devnet/mainnet genesis hashes unless `GHOSTLINK_DEPLOYMENT` names a [deployment manifest](DEPLOYMENTS.md) for that cluster with its own program IDs; configuring storage does not approve a public deployment.

## Request and receipt contract

POST `/register`, `/snapshot`, `/open-session` or `/owner-action` with the existing request fields and a lowercase 32-byte hexadecimal `requestIdHex`. Save the complete request before sending. Reuse both ID and body on retries. The journal binds the ID to the route and canonical JSON body (including proof bytes), independent of object-key ordering. Reusing an ID with changed content returns HTTP 409.

`/snapshot` requires an explicit ID: a fresh observation needs a fresh ID, while a retry keeps its original ID. The other routes default a missing ID to the exact content digest for compatibility. Regenerating a proof or selecting a new ID creates a distinct operation and can reserve another fee.

Only one unresolved packet at a time may create a given pocket or registration, or carry out one kind of owner action (revoke, cancel, sweep or propose) on a given pocket. How the request is written or proved makes no difference. Another request for the same thing under a different ID returns 409 with the code `duplicate_request` and reserves nothing: continue the first one under its own ID, or retry later. The kinds do not hold each other up: a sweep in progress never delays a revoke or a cancel. A packet whose blockhash has expired no longer blocks new requests, even while its outcome cannot be proven. The same answer is given when the first packet has landed but the other request was prepared before that, because its simulation could not see the result. This is not semantic deduplication across new authorizations.

The program accepts one owner sweep proof again until it expires, so that a second request can bring home a second batch of token accounts. The relayer does not pay twice for the same accounts: a request that names only accounts an earlier one with the same proof already covered returns 409 with the code `already_served`. Make a new owner proof to sweep them again.

Responses include `requestIdHex`, `state`, and the local `signature` once prepared. Confirmed/finalized outcomes also include their on-chain `slot` and `confirmationStatus`. Sweep receipts preserve the original `tokenPairs`, including any auxiliary home accounts generated during preparation. A source the relayer left out, or passed on although it is frozen, has `skipped` with the reason instead of a `destination` ([owner recovery](OWNER-RECOVERY.md)). No signed packet, proof input, payer key or provider diagnostic is returned.

| State | POST status | Meaning |
| --- | --- | --- |
| `preparing` | 202 | Another handler holds the short preparation lease; no packet is committed yet |
| `pending` | 202 | Saved packet exists; confirmation is not established |
| `unknown` | 202 | RPC/storage evidence is unavailable or blockhash validity ended without a usable receipt |
| `confirmed`, `finalized` | 200 | The same saved signature has the stated successful chain commitment |
| `failed` | 502 | The saved signature has a confirmed/finalized execution error; no automatic replacement |

Before any reservation, the relayer simulates the complete transaction it is about to save (see [Funding and admission](#funding-and-admission)). A transaction that fails simulation, for example an invalid proof, an expired root or a used nonce, returns HTTP 422 with no receipt: nothing was reserved, saved or broadcast, and `GET /submissions/:requestIdHex` returns 404. Retrying the identical request repeats the simulation; fix the cause or prepare a new authorization instead. When simulation evidence itself is unavailable or stale, the attempt reserves nothing and returns 503; as with every 503, retry the identical request and do not assume that an earlier attempt with the same ID did not execute.

GET `/submissions/:requestIdHex` reconciles the saved operation and returns its receipt; 404 means that this journal has no such ID, including a settled record removed by [retention](#operator-configuration). A failed response or missing record is not proof that a different/older service never submitted it. Validate the reviewed on-chain account and permission state independently before enabling a bot. A `confirmed` result can still be reorganized; final settlement policy is the caller's responsibility.

A retry can rebroadcast only the original signed bytes while confirmation is unresolved and the saved blockhash remains within its last valid height. Once confirmed, disappearance of a receipt does not trigger a new transaction.
When a saved packet's blockhash has expired and no signature is found, the receipt stays `unknown` and its `reason` says how much is proven:

- `expired_without_landing`: the packet never landed and cannot land any more. The finalized chain has passed its last valid height, its blockhash is invalid at finalized commitment, the provider's history reaches back to before it was signed, and a signature lookup made after all of that found nothing. All four answers come from the same provider; the relayer tries each of its providers in turn. The relayer releases the charge and the reservation.
- `blockhash_expired_outcome_unavailable`: part of that evidence is missing, for example because no provider's history reaches back far enough. Everything stays reserved until it can be proven.

Neither case is ever resent, and the relayer never chooses a fresh blockhash. After `expired_without_landing`, prepare a new operation under a new ID: the SDK's `register` does that once by itself, and its other calls throw `RelayerOperationExpiredError` and leave it to the caller. Otherwise reconcile independent history and business state before authorizing one. On chain, a revoke, a proposal and a cancel each work once, and an owner sweep can only be repeated until its proof expires and only to the same home.

## Operator configuration

Use Node 22 with `node:sqlite`. Keep these paths and keys outside tracked source:

- `GHOSTLINK_RELAYER_KEYPAIR`: payer keypair JSON.
- `RELAYER_GENESIS_HASH`: independently approved chain identity; `RPC_ENDPOINTS_PATH` or `RPC_URL` supplies the approved providers.
- `GHOSTLINK_DEPLOYMENT`: path to the [deployment manifest](DEPLOYMENTS.md) naming the cluster, genesis and program IDs. Unset means the built-in localnet deployment, which refuses public genesis hashes. Use the same value for `initialize.js` and the service: the saved scope pins the programs, so state from one deployment never starts under another.
- `RELAYER_JOURNAL_PATH`: persistent journal on local durable storage.
- `RELAYER_JOURNAL_ID`: independently pinned 64-character lowercase hex instance ID from the approved deployment record. Do not discover or replace this pin automatically during startup.
- `RELAYER_JOURNAL_KEY_PATH`: file containing exactly 32 raw random bytes, managed through the operator's secret system.
- `RELAYER_DAILY_BUDGET_LAMPORTS`: conservative rolling 24-hour fee plus creation-rent ceiling, default 2 SOL. Complete message fees above 20,000 lamports are refused. Set an appropriate cap for the intended deployment; see [how the budget is split](#how-the-budget-is-split).
- `RELAYER_OWNER_RESERVE_LAMPORTS`: the part of the daily budget only revoke, cancel and sweep may use, default one tenth of the daily budget (0.2 SOL of 2 SOL). `0` turns the reserve off.
- `RELAYER_SWEEP_RENT_BUDGET_LAMPORTS`: the most a sweep may spend on rent for new home token accounts per rolling 24 hours, default half of the owner reserve (0.1 SOL). It must be smaller than the reserve. Without a reserve the default is half of the daily budget.
- `RELAYER_POCKET_SWEEP_RENT_LAMPORTS`: the most of that rent one pocket may use per rolling 24 hours, default a fifth of it (0.02 SOL, nine new home accounts). With a small budget the default is 8,200,000 lamports, enough for the four new accounts that fit in one sweep, or the whole sweep rent budget if that is less. It cannot be larger than the sweep rent budget.
- `RELAYER_POCKET_ACTIONS_PER_DAY`: how many owner actions of one kind the relayer pays for on one pocket per rolling 24 hours, default 20, allowed range 1–1,000. Each kind has its own count. A packet proven never to have landed does not count.
- `RELAYER_SNAPSHOTS_PER_DAY`: how many snapshots the relayer pays for per rolling 24 hours, default 2,000, allowed range 0–9,000.
- `RELAYER_MIN_BALANCE_LAMPORTS`: operating reserve, default 50,000,000 lamports (0.05 SOL); must be at least the maximum 20,000-lamport network fee. This is separate from permission to spend the daily budget.
- `RELAYER_MAX_IN_FLIGHT`: total paid/reconciliation handlers, default 8, allowed range 2–64. The last slots are kept for more urgent work (see [readiness, metrics and shutdown](#readiness-metrics-and-shutdown)), so with 8 at most 5 new general requests run at once; overload is refused without a waiting queue.
- `RELAYER_MAX_SNAPSHOT_FEE_LAMPORTS`: highest census snapshot fee the relayer pays, default 1,000,000 lamports (0.001 SOL). `/snapshot` reads the fee from the census config account, refuses with 503 above this limit, passes the fee it read as the instruction's maximum and reserves it in the daily budget with the network fee.
- `PORT`: public HTTP listener, default 8788.
- `OPERATIONS_PORT`: private metrics listener, default 18788, bound to `127.0.0.1`; must differ from `PORT`.
- `RELAYER_ALLOWED_ORIGINS`: optional comma-separated list of exact web origins whose **new** pockets this relayer pays to create, for example `https://app.example.com,https://beta.example.com`. Each entry is trimmed and hashed exactly as the SDK hashes `window.location.origin`: scheme, host and any non-default port, with no path or trailing slash (`https://app.example.com/` is a different origin and never matches). The relayer compares that hash with the request's public `domainHashHex` before paying pocket rent; session renewals on existing pockets are not restricted. Unset or empty accepts any origin, and `/health` reports `restrictedToPartners`.
- `TRUST_PROXY`: `1` makes the per-IP quota use the client address from `X-Forwarded-For`; any other value uses the TCP peer address. Enable it only behind exactly one reverse proxy that you control and that overwrites `X-Forwarded-For` with the address it received the connection from. The relayer uses the **rightmost** entry, the one your proxy wrote, so values a client prepends cannot choose its quota bucket. With several proxy hops, the rightmost entry is the previous hop and all clients share one bucket. Without this setting, every client behind a proxy shares the proxy's address.

The journal is authenticated against genesis, payer and all three program IDs. Hosted startup uses `RelayerJournal.openExisting`: it authenticates a read-only SQLite open, rechecks the actual writable handle, requires the existing operations table, then matches the encrypted instance ID to the independent pin. Missing/empty/unauthenticated files, missing schema/identity and a different journal are refused. No spending history or identity is initialized by hosted startup. SQLite FULL transactions atomically save packet and reservation, including all auxiliary signatures. Multiple handles to that same database coordinate preparation leases and spending. Use one hosted instance per journal/payer: independent databases do not share a budget, and admission/rate controls are process-local. This is not multi-host availability.

For a **new development deployment with a fresh payer**, initialize once before funding:

```sh
# RELAYER_GENESIS_HASH must already be independently approved.
node services/relayer/dist/initialize.js /private/new-relayer
```

The destination must not exist. This command generates a fresh payer keypair, fresh storage key, empty authenticated journal and random journal instance ID. It writes private `payer.json`, `storage-key`, `journal.sqlite`, `scope.json`, then `deployment.json` last; files are flushed and directories synced on Unix. It never loads or adopts an existing payer and refuses the currently unsupported public mainnet/devnet deployment identities. It neither funds nor starts the service. Set the paths above from the approved output, pin `deployment.json`'s `journalId`, configure caps/providers, and verify startup before funding through the authorized deployment process. Keep all generated material outside source control and distribute keys through the approved secret system. If initialization fails partway, inspect the partial directory; do not delete an existing deployment to make initialization pass.

Low-level `new RelayerJournal(...)` remains available for explicitly constructed disposable fixtures; hosted services must use `openExisting` with a separately pinned identity. Legacy journals without an instance marker can still be inspected, backed up, reconciled and rotated through maintenance, but cannot enter hosted paid work. An ID pin detects a different journal, not rollback of an authentic copy with the same ID. The existing restore quarantine and independent full-history/cutover requirements still apply; do not recreate or relabel state to bypass them.

Legacy `RELAYER_BUDGET_PATH` configuration is refused. Before replacing an older service, stop admission and reconcile its outstanding transactions and spend window; do not erase old state or reset a funded payer's budget to make startup pass. The maintenance workflow below supports encrypted snapshots, quarantined restore, retained-history inspection and atomic storage-key rotation. Hosted startup still refuses restored storage. Manual file rollback is not detected as a safe restore and must never be used to resume funded work.

Reservations stay charged for 24 hours after preparation, also while the outcome is uncertain. There are two exceptions. A transaction that is finalized as failed paid its network fee and no rent, so only the fee stays charged. The charge of a packet proven never to have landed ends with that proof. Clock correctness matters. The journal admits at most 10,000 retained operations, of which 1,000 are kept for revoke, cancel and sweep; capacity exhaustion refuses new operations with 503. Half of those 1,000 are for revoke and cancel alone: a sweep can be asked for again by anyone who holds a proof that is still valid, so sweeps must not be able to use up the records a revoke needs.

A journal written before these limits existed opens unchanged and needs no migration. Its records count in the shared totals as before. They do not count towards the limits per pocket or the snapshot total, and an older sweep counts as a revoke in the split of the 1,000, until they leave the 24-hour window. An owner action that is still unresolved from before the upgrade does not block a new one on the same pocket. The previous version can also open a journal written by this one; it ignores the new limits.

Retention: the background probe deletes up to 100 **settled** records per run, rechecking each inside a write transaction. A settled record is one of these: a finalized receipt whose slot the probe's payer balance read covers and whose charge has left the rolling 24-hour window, a packet proven never to have landed, 24 hours after it was charged, or an expired preparation claim that never saved a packet (nothing is broadcast before its packet is saved). Deleting them changes neither the 24-hour spend nor unresolved liquidity. Pending, confirmed and unproven `unknown` packets are never pruned; they stay reserved until reconciled. Restored or maintenance journals are never pruned. After pruning, `GET /submissions/:requestIdHex` returns 404 and a request that reuses that ID is treated as a new operation: it is simulated, reserved and charged again, and is refused by simulation when the original effect cannot repeat (for example, an already registered commitment, an expired owner proof or a cancelled change). Clients must keep their own receipt and use chain history for operations older than a day.

## How the budget is split

Creating a pocket is by far the most expensive thing the relayer pays for: 26,789,040 lamports of rent plus the network fee, about **0.027 SOL per new pocket**. New pockets, registrations, snapshots, renewals and policy proposals are *general* work. Revoke, cancel and sweep are *owner* work: they are what an owner needs in an emergency, and they normally cost only a network fee.

With the default 2 SOL budget:

| Part | Lamports per 24 hours | Records | Used by |
| --- | --- | --- | --- |
| General | 1,800,000,000 (about 67 new pockets) | 9,000 | Everything except owner work |
| Owner reserve | 200,000,000 | 1,000 | Revoke, cancel and sweep only |
| Snapshots, inside the general part | | 2,000 | Census snapshots |
| Revoke and cancel, inside the owner reserve | | 500 | Never available to sweeps |
| Sweep rent, inside the owner reserve | 100,000,000 (49 token accounts) | | New home token accounts a sweep creates |
| One pocket's share of the sweep rent | 20,000,000 (9 token accounts) | | The same, for one pocket |

Owner work may also use what general work has left. General work is refused while it would touch the unused part of the reserve, so new pockets can never use up what a revoke needs. The same rule applies to the payer's balance: with the defaults, general work needs `RELAYER_MIN_BALANCE_LAMPORTS` plus the unused reserve (0.05 + 0.2 SOL) plus its own cost. When only owner work still fits, `/ready` stays 200 with `ownerActionsOnly: true`, and general requests return 503 with the code `budget_exhausted`, `journal_full` or `reserve_unavailable`.

One pocket can use only a part of the reserve: 20 paid actions of each kind and its share of the sweep rent per 24 hours. The relayer answers 429 with the code `rate_limited` above that. Requests that the program would refuse, such as a wrong proof, count towards nothing, so nobody can use up another pocket's share without a valid proof.

These limits are per pocket, not per person. The relayer cannot tell whether two pockets belong to the same person, and `RELAYER_ALLOWED_ORIGINS` does not apply to owner actions on pockets that exist. Someone with many pockets can still:

- **Use up the day's sweep rent.** Five pockets that each use their full share are enough. After that no sweep can create a home account until some of that rent is a day old. The rent is not lost to the attacker: whoever controls a home address can close its empty token accounts and keep the SOL.
- **Fill the records.** At 20 actions of each kind, about 13 pockets can fill the 500 records kept for revoke and cancel. A revoke is refused only when the general records are full as well.
- **Spend network fees** from the reserve, one valid action at a time.

Pockets last, so they can be collected over many days. What bounds this is the budget itself and limits on requests in front of the relayer (see [known abuse limits](#known-abuse-limits)).

Someone who holds a sweep proof that is still valid can also ask for that sweep again. The funds can only go to the pocket's saved home, but each repeat that lands counts towards that pocket's 20 sweeps, so it can use up the sweeps this relayer pays for on that pocket that day. Revoke and cancel are not affected. The owner does not depend on this relayer: any wallet with some SOL can send the same owner action ([owner recovery](OWNER-RECOVERY.md)).

## Sweeps

- A sweep pays rent for a home token account (2,039,280 lamports) only when the source holds tokens.
- One source that cannot be swept does not stop the others. A source that is closed, is not a token account of the pocket, holds another mint than the request names, or is frozen gets the reason in `skipped`, and nothing is created or paid for it. An empty source is left out as `empty` when the home has no account for that mint; if a home account exists, or another source with tokens uses the same one, it is swept and closed.
- One transaction carries at most 15 token pairs, and fewer when the destinations differ: about 8 when each pair has its own existing home account, and about 4 when each needs a new one. The relayer measures the complete signed transaction. A request that does not fit is refused with 400 and the number that does, before anything is reserved. Sweep the rest separately.
- Rent for sweeps has its own daily limits, for everyone together and for each pocket (above). When one is used up, sweeps into existing home accounts still work.

## Funding and admission

Proofs, their expiry and registration signatures are only checked on chain, and a packet that fails after its reservation would stay charged with no transaction to settle it. So, after building and signing the complete transaction and **before** any reservation, the relayer simulates that exact message at `confirmed` commitment, with a context at least as recent as its blockhash and without blockhash replacement. As in the solver, the provider receives the message with zeroed signatures and `sigVerify: false`, so no broadcastable transaction leaves the process before its journal record exists; the payer and auxiliary signatures are verified locally. A simulation error releases the preparation claim and returns 422. Unavailable, stale or blockhash-substituted simulation evidence returns 503. Neither leaves a record or a reservation. A transaction that passes simulation can still fail on chain if state changes before it lands; that packet stays reserved and reconciled as before.

Before saving a new packet, the relayer obtains the payer's confirmed balance at least as recent as the packet context. In the same SQLite transaction that saves the packet, it requires:

```text
quoted fee + quoted creation rent + unresolved reservations + operating reserve <= payer balance
```

General work also adds the unused part of the owner reserve to the left side.

The existing daily spending cap is checked independently in that same transaction. Concurrent preparation handles cannot each spend the same available balance. Invalid/stale balance evidence or insufficient funds prevents packet commit and broadcast. Existing saved packets retain their original reservation and may reconcile or rebroadcast unchanged; no additional fee is reserved merely for a retry.

Liquidity reservations are conservative. A confirmed or uncertain transaction remains reserved even after 24 hours. Only a finalized receipt whose transaction slot is covered by the balance read releases its liquidity reservation; it does not refund the daily spending allowance, apart from the rent of a transaction that failed. Already deducted but not finalized transactions may therefore be counted twice temporarily. An expired packet releases its reservation only once it is proven never to have landed; without that proof it needs independent history reconciliation. External use of the same payer can still race a balance read; use a dedicated service payer and one journal.

## Readiness, metrics and shutdown

`GET /health` is diagnostic liveness, with a cached `spentLamports24h` (initially `null` before the first successful probe) and the configured limits. It is not a transaction ledger read or settlement certificate. It returns 503 with `ok: false` when the journal connection was closed after a failed rollback: that process cannot recover, so restart it. `GET /ready` returns 200 only when all cached checks pass; otherwise 503, with `Cache-Control: no-store`. Its `ownerActionsOnly` is true when only revoke, cancel and sweep are still paid for. It stays 200 while general work is refused for lack of a slot, as long as a revoke still gets one: a proxy that follows `/ready` must keep sending owner actions here. Public HTTP polls trigger no RPC calls or journal scans, and both routes are answered even when every other request slot is taken.

Every two seconds a bounded background probe checks approved genesis, confirmed payer balance, authenticated writable storage, retained-record capacity and remaining daily budget. The totals are kept in memory: they are rebuilt from every authenticated record when the journal opens, or when another process has written to it, and updated with each commit. A damaged record therefore stops startup. The probe also reconciles up to four unfinished packets in round-robin order so finalized outcomes can eventually release liquidity without client polling, and prunes up to 100 settled records as described above. Readiness does not prove provider history completeness, future disk space or affordability of the next quoted transaction.

Admission requires two advancing confirmed-context samples. Evidence expires after ten seconds; context must advance within fifteen seconds. Probes time out after seven seconds. A timed-out but still-running transport keeps its probe slot until settlement, and late success cannot restore readiness. Age/progress use monotonic elapsed time. Failed storage, wrong/stale/frozen chain, exhausted capacity/budget, insufficient reserve or drain close new admission. Actual fee, rent, balance, journal commit and permission checks remain mandatory per transaction.

The HTTP router bounds bodies, connections and active handlers. A body must arrive within 10 seconds, one client can have at most 8 unfinished bodies, and one address at most 64 connections. The connection limit is not applied with `TRUST_PROXY=1`, where every connection comes from the proxy: limit connections per client there. Clients are counted by IPv4 address or IPv6 `/64`. In the per-minute quotas, more than 250 clients of one IPv6 `/48` within the same minute share a single quota.

A few clients that open requests and never finish them cannot keep others out. When all 64 places for unfinished bodies are taken, a new one takes the place of the body that has been arriving longest from whoever holds the most, and that request gets 503 with `Retry-After: 1`. When all 512 connections are taken, the oldest one that waits for no answer is closed in the same way (not with `TRUST_PROXY=1`). An IPv6 `/48` counts as one holder here, because it contains 65,536 `/64`s. A client that already holds as many places as anyone else is refused instead. Someone with hundreds of separate addresses can still push out a client whose request takes long to arrive: use a proxy or a provider that filters such traffic for a public service.

The per-IP quota is charged on arrival. Registration checks the wallet's signature before any provider request. The per-wallet and per-holding quotas are charged only after the transaction has simulated cleanly, so nobody can use up someone else's quota with requests that would never land.
 Paid work has no waiting queue. Slow requests cannot take every handler slot. New general work leaves the last three free, status reads and retries of general work the last two, and sweeps the last one, which only revoke and cancel may use. With fewer than four slots these shares overlap, but the last slot is always kept for revoke and cancel. The relayer goes by the action the request names. A request that names a revoke with a wrong proof therefore holds a slot too, until the simulation refuses it; the per-IP quota bounds how often one address can do that. Retries and status reads remain available during dependency or funding refusal while capacity permits; unavailable chain/journal evidence can still return `unknown` or an error. A 503 never authorizes changing the request ID/body or assuming that earlier work did not execute. Controls are per-process, not distributed quotas.

The loopback-only `GET /metrics` exposes readiness checks, active/accepted/rejected/completed handler counts, cached fee/rent reservations, retained-record count and bounded provider-index status. Labels contain no request IDs, signatures, payer identities, endpoint URLs, credentials or key paths. `completed` means handler completion, not successful settlement; counters reset on restart. Collect aggregate HTTP statuses at the trusted proxy and configure actual alert delivery separately.

SIGTERM/SIGINT stops new HTTP admission and periodic probes, closes the public listener, and waits for admitted handlers (including disconnected clients) and the active probe before closing the journal/RPC transport. Healthy admitted preparation can finish during drain. The private metrics listener remains available during this wait. The deadline is 30 seconds; forced exit leaves committed packets for reconciliation. An unprepared claim can be retried with the original request after its lease expires.

## Encrypted backup and quarantined recovery

After building, use `node services/relayer/dist/maintenance.js`. This local operator tool loads the **storage encryption key only**, never the payer signing key. Keep its configuration, archives and reports outside the published checkout. `RELAYER_MAINTENANCE_SCOPE_PATH` names a private JSON file with the independently approved `genesisHash`, payer public address, and `pocket`, `registry`, `census` program addresses. The same scope must authenticate the source journal and archive. `RELAYER_JOURNAL_KEY_PATH` names the raw 32-byte storage key; `RELAYER_JOURNAL_PATH` must name an existing database for all commands except restore.

```sh
# Existing environment supplies the private scope, storage-key and journal paths.
node services/relayer/dist/maintenance.js backup /private/relayer-backup.enc
node services/relayer/dist/maintenance.js restore /private/relayer-backup.enc /private/restored-relayer

# Restore creates state.sqlite in a NEW directory; it never overwrites a database.
export RELAYER_JOURNAL_PATH=/private/restored-relayer/state.sqlite
node services/relayer/dist/maintenance.js inspect /private/inventory-001.json

# Uses the same approved RPC_ENDPOINTS_PATH or RPC_URL transport as the services.
node services/relayer/dist/maintenance.js reconcile /private/history-001.json

# Atomically re-encrypt this database with an already provisioned new storage key.
node services/relayer/dist/maintenance.js rotate /private/next-storage-key
```

Backups authenticate a consistent SQLite snapshot including committed WAL pages. They are bounded to 128 MiB and never overwrite an archive. A snapshot taken while serving requests can omit later committed packets. For planned maintenance, drain and stop the hosted service before taking the cutover snapshot or rotating its key. Existing old-key handles refuse subsequent access after rotation; reopen with the new key. Rotation does not rotate the payer key or re-encrypt existing archives. Retain each archive's protected key until its retention policy permits retirement.

Every restore gets a fresh authenticated recovery epoch, including a restore of a previous restore. `RelayerJournal.openForMaintenance` permits inventory, observation, backup and rotation; it forbids claim, preparation, release and submission. Hosted server construction also refuses this handle. There is no clear-restore or paid-resumption option. Default journal construction still rejects restored data, including after every saved packet is verified and after key rotation.

`inspect` returns at most 100 authenticated records without raw signed packets. `reconcile` reads at most 100 saved packets with at most four concurrent transaction-history requests. Both accept an optional request-ID cursor as a third argument after the report filename; use `nextCursor` with a new filename to continue. Reports use exclusive creation and private file permissions. Exit zero means a report was written, **not** that all history verified or that the relayer may resume. Inspect every entry and follow pagination.

Reconciliation checks genesis and a nonregressing finalized context, validates each saved signature/message, then independently retrieves its finalized transaction. Exact signed bytes, slot bounds, recorded finality and actual fee versus the reservation must agree before a finalized observation is recorded. A packet that expired without landing is reported as `verified-expired` on the same evidence the service requires, and its charge and reservation end. It does not broadcast or replace a transaction. Missing/pruned/failed-provider evidence remains `unresolved`; substitutions and contradictory finality are `conflict`. Unprepared claims remain `unprepared`. Finalized execution failures are retained as failures. Daily charges are preserved, apart from the rent of a finalized failure; finalized liquidity releases only under the existing covered-slot rule.

Every report states `historyCompleteness: "not-established"` and `paidResumptionAllowed: false`. An old snapshot can omit paid work even when every retained packet verifies. Recovery must still reconcile the full payer history, client request receipts, owner actions and business effects, preserve all unresolved spending, fence the prior writer, and approve a controlled cutover. These are remaining release gates. A 404, an empty page or an all-verified snapshot never authorizes resetting the journal or spending budget.

## Verified boundary and remaining work

Hosted-process startup regressions reproduce the former missing-path reset and now verify refusal of absent, empty, wrong-instance and damaged journals; a valid restart preserves the saved packet and charge. Real initializer processes generate a new payer/storage key/instance, refuse existing destinations and unsupported public chains, and start the service with the pinned output. Legacy identity-less journals stay available for maintenance only. The hosted RPC and local-validator restart/restore drills use explicitly initialized, pinned existing state.

The focused tests cover lost/substituted replies, same-packet retries, a real child exit immediately after durable commit, SQLite transaction rollback/lock refusal, concurrent funding reservations, covered-finality liquidity release, budget limits, wrong/stale/frozen chain evidence, hung/late probes, bounded reconciliation batches, reserved status capacity, cached HTTP health, private metrics and conservative expiry. They also show that repeated failing openings (invalid proofs) reserve nothing, leave no record and never reach the provider as signed transactions, that unavailable or stale simulation reserves nothing, and that retention removes only settled records while unresolved packets and restored journals are untouched. Real compiled service processes exercise HTTP failover, admission refusal and opaque diagnostics. The Unix shutdown drill disconnects a client during preparation, sends SIGTERM and verifies one confirmed packet and reservation after reopening the journal. The disposable-validator recovery drill loses an accepted withdrawal reply, reopens the journal, retains the generated home destination and original signature, and verifies actual recovered balances without a second reservation:

```sh
# Build the packages/programs/circuits as described in SETUP.md first.
RECOVERY_DESTINATION_DRILL=1 RELAYER_JOURNAL_DRILL=1 bash scripts/localnet-e2e.sh
node services/relayer/test/shutdown-drill.mjs # Linux/WSL
```

Additional file-backed tests cover old snapshots omitting later packets, quarantine through API/server entry points, wrong scope/key, repeated restore epochs, exact finalized history, missing/substituted/stale evidence, bounded pagination/concurrency, actual operator command processes and old-key fencing. The `RELAYER_RESTORE_DRILL=1` validator option runs the actual reconciliation CLI without a payer key, verifies retained paid packets against real finalized transactions, checks no payer debit, and preserves quarantine after rotation.

### Known abuse limits

Simulation stops requests that would fail, but not successful ones. `/snapshot` needs no identity: the census program records the SOL of any plain wallet (an address the system program owns, without data; an unused one counts), so `wallet = holding = <any such address>` succeeds, and the per-(wallet, holding) quota does not bound distinct pairs. Each such request costs one network fee, the census snapshot fee and one journal record, and appends a census leaf. A sustained stream from many client addresses can therefore use up the day's snapshots (`RELAYER_SNAPSHOTS_PER_DAY`), after which nobody gets one from this relayer until some of them are a day old. It cannot fill the journal: the default of 2,000 leaves 7,000 of the 9,000 general records to other work, and the 1,000 for owner work are out of its reach. It can use up a part of the general budget: with the default census fee each relayed snapshot costs about 105,000 lamports instead of 5,000, so 2,000 of them cost about 0.21 SOL. It cannot evict the census roots in-flight proofs depend on: the program keeps one root per 150-slot bucket ([ADR 0005](adr/0005-census-spam-resistance.md)). The same program call is open to anyone paying their own fee. A hosted deployment should put `/snapshot` behind authenticated or aggregate rate limiting at its proxy, or not expose it publicly. Registered identities can likewise request successful but useless pocket creations up to the general budget; `RELAYER_ALLOWED_ORIGINS` bounds those to partner origins. What many pockets can do to the owner reserve is described under [how the budget is split](#how-the-budget-is-split). A packet that passed simulation but never landed keeps its reservation until that is proven, which needs the finalized chain to pass its last valid height. If your provider's history is too short to prove it, the reservation stays until you reconcile with a provider whose history reaches back far enough; hold extra payer balance for such packets.

These checks do not establish production readiness. Remaining work includes a fully reconciled funded cutover (including operations absent from the snapshot), production secret distribution/retirement, scaling beyond the settled-record retention above, distributed or authenticated quotas for permissionless routes, installed private alerts, hosted-provider load/soak, aggregate budgets and the security/deployment gates in [mainnet readiness](MAINNET-READINESS.md).
