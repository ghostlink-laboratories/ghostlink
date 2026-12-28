# ADR 0009: Cluster time, independent owner actions and price age

Status: implemented development candidate, 2026-12-28. Not deployed and not independently audited. Amends [ADR 0002](0002-open-source-review.md) (freshness of owner actions), [ADR 0003](0003-session-authorization-v2.md) and [ADR 0004](0004-bounded-speculative-trading.md) (sessions and policy changes), [ADR 0005](0005-census-spam-resistance.md) (durations, native snapshots) and [ADR 0006](0006-pocket-hardening.md) (daily windows, revocation, price freshness).

## Context

A review of the pocket, registry and census programs found rules that did not hold as documented.

1. **A day was counted in slots.** The change timelock and the daily caps used 216,000 slots, which is 24 hours at 400 ms a slot. Solana has since cut its target slot time to 200 ms (SIMD-0525), so the same count passes in about half a day.
2. **All owner actions shared one counter.** Every owner proof bound `owner_action_nonce`, and every sweep, revoke, proposal, cancel and executed change moved it, a sweep signed by the session key included. A proof takes a while to make, so an owner could keep finding that the counter had moved. ADR 0002 recorded this as a known limit. It is not acceptable while a change of home is pending, because the owner has to cancel that in time.
3. **Session limits had gaps.** A new session had to expire later than any earlier one, even after a revoke, so an owner could be unable to open a shorter one. A new policy did not limit the live session, and an authorization made under a policy came back to life if the owner returned to that policy.
4. **One fill could use up the pocket's nonces** by moving the nonce window to the end of its range.
5. **Prices had to be 30 seconds old at most**, while Pyth's sponsored accounts mostly refresh once a minute or on a 0.5% move. Most fills failed unless the solver pushed prices itself.

Smaller points are listed under decision 6.

## Decisions

### 1. Days are measured on the cluster clock

`TIMELOCK_SECS` and `DAY_SECS` are 86,400 seconds of `Clock::unix_timestamp`. A pending change stores `executable_at` in unix seconds. The rolling windows use 25 buckets of one hour: the current hour and the 24 before it.

**What that clock is.** No single machine sets it. Under Solana's vote-based consensus, each validator computes the stake-weighted median of the timestamps in recent votes and keeps the time elapsed since the epoch began between 75% and 250% of what the slots should have taken. Under Alpenglow, the leader of a block writes the time, and validators accept only a value later than the parent block's and at most twice the elapsed slots' target duration after it. In both cases the clock never goes backwards.

**Why that is good enough for 24 hours.** Honest error is seconds, against a wait of a day. With vote-based time, moving the median needs half of the voting stake, which could already stop the chain. With leader-written time, a day on the clock takes at least half a day of slots even if every leader wrote the largest value allowed. That worst case equals what the slot count gave in normal operation. The clock is not suitable for deadlines of a few seconds, and nothing here uses it for those.

A negative clock value is refused, and an overflow in the timelock is an error.

**What stays in slots**, with the same numbers as before:

| Rule | Slots | At 400 ms | At 200 ms |
| --- | --- | --- | --- |
| Session length in the default policy | 216,000 | 24 hours | 12 hours |
| Age of a holdings snapshot, `MAX_MIN_SLOT_LAG` | 9,000 | 60 minutes | 30 minutes |
| Root bucket, `ROOT_BUCKET_SLOTS` | 150 | 60 seconds | 30 seconds |
| Root history, 128 buckets | 19,200 | 128 minutes | 64 minutes |

Session expiry and the intent deadline are slot numbers inside a signed or proved statement. Snapshot age and root buckets are compared with each other, and their ratio does not depend on the slot time. Shorter slots make each of these shorter, which is the safe direction for a session. It leaves less time between making a proof and submitting it, so owner and prover software must not assume 400 ms.

### 2. Every owner action stands on its own

Each action has its own digest. An owner proof binds the digest reduced into the BN254 scalar field; a session key signs it directly. All integers are little endian.

| Action | SHA-256 over |
| --- | --- |
| Sweep, owner | `ghostlink:sweep-owner:v2` ‖ pocket ‖ home ‖ valid_until (i64) |
| Sweep, session | `ghostlink:sweep-session:v2` ‖ pocket ‖ home ‖ session_sweep_nonce (u64) |
| Revoke, owner | `ghostlink:revoke-owner:v2` ‖ pocket ‖ authorization_epoch (u64) ‖ valid_until (i64) |
| Revoke, session | `ghostlink:revoke-session:v2` ‖ pocket ‖ authorization_epoch (u64) |
| Propose a change | `ghostlink:change:v2` ‖ pocket ‖ SHA-256(change) ‖ change_count (u64) ‖ valid_until (i64) |
| Cancel a change | `ghostlink:cancel:v2` ‖ pocket ‖ SHA-256(change) ‖ pending id (u64) ‖ valid_until (i64) |

- **Owner proofs expire.** `valid_until` is on the cluster clock. The pocket accepts the proof from one hour before it, `MAX_OWNER_PROOF_SECS`, up to and including it, and refuses it otherwise with `OwnerProofExpired` (6051).
- **An owner sweep is not consumed.** One proof covers any number of account batches until it expires. Anyone who has seen it can send it again, and it can only move funds to the home it names.
- **A session sweep is good once.** It binds `session_sweep_nonce`, which only session sweeps move.
- **A revoke names the epoch it ends**, so it works once.
- **A proposal binds `change_count`**, which rises with every proposal. A proposal that was cancelled cannot be staged again with the same proof. The count becomes the pending change's `id`.
- **A cancel binds that `id`.** Only the end of that very change can invalidate it.
- `execute_change` leaves an owner's sweep and proposal valid. An executed policy change raises the epoch, so a revoke proof made before it has to be made again.

`owner_action_nonce` is gone.

**Guarantees.** Nothing done with a session key alone can stop an owner's sweep, proposal or cancel from landing. Someone who has the identity secret as well still cannot invalidate a cancel while its change is pending, nor a sweep while the home stays the same.

**What remains possible for a stolen identity secret.** Its holder can prove every owner action. They can propose another home, propose it again after each cancel, revoke sessions and open new ones. Each proposal waits a full day and is visible on chain. They can also raise the epoch before an owner's revoke lands; the owner then proves for the new epoch. A stolen secret cannot be replaced, because a pocket belongs to one identity for good. The way out is to sweep everything home and stop using that identity.

**What `valid_until` does not say.** It limits when a proof can be used, not when it was made. A proof made today for tomorrow evening is refused until an hour before then. Owner software should take the time from the chain's clock account and leave some minutes of margin. A device whose clock is wrong would otherwise make proofs the pocket refuses.

### 3. Sessions follow the epoch and the policy

- **A revoke clears the expiry rule.** It sets the session expiry and `max_session_expiry_slot` to zero and raises `authorization_epoch`. The next session may be as short as the owner likes. Earlier authorizations bind the old epoch and stay dead.
- **A new policy applies to the live session at once.** `execute_change` cuts the session to at most the new policy's length from the current slot, sets `max_session_expiry_slot` to the result, and raises the epoch.
- `max_session_expiry_slot` is lowered only by an instruction that also raises the epoch. That is what makes lowering it safe.
- **A new home does not raise the epoch.** A login proof already binds the home, so an authorization for the old home is refused, and an owner's revoke proof stays valid.

Anyone may execute a change once it is due. That is harmless here: the owner chose the policy, the session only gets shorter, and what has to be proved again is a session authorization or a revoke made before it. This can happen once per policy change, and only for a change the owner staged a day earlier.

### 4. One fill moves the nonce window a bounded distance

`fill_begin` refuses a nonce at or above `nonce_base + 2,048 + 1,048,576` with `NonceTooFar` (6050). A counter that starts at the pocket's `nonce_base` never gets near that. A timestamp or a random number used as a nonce is refused.

### 5. The owner chooses how old a price may be

`Policy` gains `max_price_age_secs`, from 10 to 300 seconds. Both price reads require a publish time at most that old, and a posted slot at most ten slots per second of it behind the current slot. The pinned account, full verification, feed id and 1% confidence limit are unchanged. The policy's hash tag becomes `ghostlink:policy:v4`. The conservative default policy uses 90 seconds.

**The trade-off.** Whoever holds the session key can trade against any price up to that age. The cost of one trade is bounded by how far the market moved in that time plus the allowed slippage, and the total by the daily cap. While Pyth's sponsored pusher runs, it also updates on a 0.5% move, which bounds the drift. If it stops, only the age limit remains. An owner whose solver pushes fresh prices should choose 30 seconds.

### 6. Smaller corrections

- A native SOL snapshot needs a wallet that the system program owns. Another program's account can hold lamports that are not the wallet's to spend.
- A transaction holds at most eight census snapshots, so that every event fits the runtime's log limit. The indexer reads those events.
- Both `initialize` instructions refuse CPI, like every other instruction that emits an event.
- The all-zero value is never a known root, although unused ring entries hold it.
- `sweep_home` skips an account that is already closed. Another sweep emptied it first, and the rest of the batch still goes home.
- `sweep_home` leaves surplus lamports in the pocket when they are too few to open an empty home account. They go with a later sweep.

`set_fee` and `withdraw_fees` keep accepting calls from another program. They require the census program's upgrade authority as signer, and an operator who hands that authority to a multisig can sign only through the multisig's program. Refusing CPI there would lock the fee and the vault.

## Alternatives considered

- **One counter per kind of action, each consumed by the owner's proofs.** It stops a session key from interfering, but not someone who also has the secret.
- **An owner sweep that is consumed.** The owner would need one proof per batch, and whoever sends a copy first with fewer accounts would use it up.
- **Binding the token accounts in the sweep.** An account closed or created in between would make the proof useless. Binding the home is what protects the funds.
- **Owner proofs without an expiry.** A sweep proof that leaks would let anyone empty the pocket into its home for as long as the home stays the same.
- **Expiry in slots.** It would repeat the first problem above.
- **A longer lifetime than an hour.** Proving takes seconds to minutes, and registry roots stay in the ring for about an hour at 200 ms a slot.
- **Requiring both a slot count and a time for the timelock.** At today's slot time the count adds nothing in normal operation.
- **Ending the session when a policy changes.** Anyone could then stop a bot at a moment of their choosing by executing a change that is due.
- **Raising the epoch on a change of home as well.** It would invalidate the owner's revoke proof for no gain.
- **A price age fixed at 60 or 90 seconds for everyone.** The right value depends on the solver, and the owner carries the risk.

## Consequences for integrators

This is a new account version, `PocketV4`, with its own Anchor discriminator, and 3,713 bytes instead of 3,693. The program does not read `PocketV3` accounts, and there is no migration instruction. **Deploy it under new program IDs**, as [DEPLOYMENTS.md](../DEPLOYMENTS.md) describes, and have owners sweep their old pockets home with the old program. An upgrade in place would lock every existing pocket: its account keeps its address, the new program can neither read nor replace it, and what it holds stays there until the program changes again.

Layout after the discriminator. Everything up to and including the policy's start keeps its offset:

| Field | Type |
| --- | --- |
| `app_id`, `domain_hash`, `home` | 32 bytes each |
| `session_kind`, `session_key` | u8, 33 bytes |
| `session_expiry_slot` | u64, at offset 138 |
| `authorization_epoch` | u64, at offset 146 |
| `policy` | at offset 154; `max_price_age_secs` (u16) follows `session_max_slots` |
| `pending` | option of `change`, `id` (u64), `executable_at` (i64) |
| `spending` | newest hour (u64), 25 amounts (u64) |
| `nonce_bitmap`, `bump` | 256 bytes, u8 |
| `max_session_expiry_slot`, `nonce_base` | u64 each |
| `session_sweep_nonce`, `change_count` | u64 each, in place of `owner_action_nonce` |
| speculative ledger | as before |

- `OwnerProofArgs` ends with `valid_until: i64`. That changes the arguments of `propose_change`, `cancel_change`, and the owner variants of `sweep_home` and `revoke_session`.
- The `ChangeProposed` event is `pocket`, `change_id` (u64), `executable_at` (i64, unix seconds). A client that shows a countdown compares it with the clock account, not with a slot.
- New errors, appended: pocket `NonceTooFar` 6050 and `OwnerProofExpired` 6051; census `NotASystemWallet` 6009 and `TooManySnapshots` 6010.
- `@ghostlink/common` exports the six digests (`ownerSweepDigest`, `sessionSweepDigest`, `ownerRevokeDigest`, `sessionRevokeDigest`, `proposeChangeDigest`, `cancelChangeDigest`), `MAX_OWNER_PROOF_SECS`, `MAX_NONCE_AHEAD`, `MIN_PRICE_AGE_SECS` and `MAX_PRICE_AGE_SECS`. `Policy.maxPriceAgeSecs` is required. `vectors.json` holds known answers for each digest.
- The session authorization context keeps its tag, `ghostlink:open-session:v3`, and its form. Its value changes with the policy hash.
- Owner software no longer needs to prove each sweep batch again. It must prove a revoke for the current epoch and a cancel for the pending `id`, and read both from the chain first.
- A relayer pays rent for a sweep's destination accounts, so it should recognize a proof it has already served.
- The circuits and the verifying keys are unchanged.

## Evidence

- Compiled-program tests (LiteSVM, `programs/itests`) move slots and cluster time separately. They cover the timelock and the daily caps, owner proofs that are expired, not yet usable or sent twice, a holder of the secret and a session key working against the owner, a shorter session after a revoke, a policy change during a live session, a proposal sent again after its cancel, a far-away nonce followed by normal trading, prices exactly at the policy's limit and one second past it, and eight and nine snapshots in one transaction with every event logged.
- The refusals that had no test before now have one: session opening, registration, intents, signature instructions and passkey assertions.
- `packages/common` and the pocket program compute every digest and the policy bytes from the same `vectors.json`.
- The fixture proofs were made again where their bound values changed, with the unchanged development keys.
- Measured in the test VM, the compute cost moved little: `fill_begin` for a priced trade takes about 41,000 units (38,700 before), `fill_end` about 21,000 (20,700 before), a session opening about 160,000 and an owner action about 115,000.

This is local evidence. It is not an independent audit or a public deployment.

## Remaining gates

An independent audit of these changes, the matching SDK and service releases, and the open items in [MAINNET-READINESS.md](../MAINNET-READINESS.md).
