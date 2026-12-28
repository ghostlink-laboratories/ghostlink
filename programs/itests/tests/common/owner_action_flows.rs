//! Included by pocket_hardening.rs: what an owner proof authorizes, for how
//! long, and that nothing done with a session key or a second proof can keep
//! it from landing (docs/adr/0009).
use super::*;

const SESSION_EXPIRED: &str = "Custom(6015)";
const POLICY_HASH_MISMATCH: &str = "Custom(6013)";
const OUT_MINT_NOT_ALLOWED: &str = "Custom(6024)";
const HOME_MISMATCH: &str = "Custom(6010)";
const WRONG_MESSAGE: &str = "Custom(6020)";
const NO_CHANGE_PENDING: &str = "Custom(6035)";
const TIMELOCK_ACTIVE: &str = "Custom(6036)";
const OWNER_PROOF_EXPIRED: &str = "Custom(6051)";
const BAD_POLICY: &str = "Custom(6008)";

fn new_home() -> [u8; 32] {
    label("new home address")
}

/// One proof-bearing instruction with the compute it needs.
fn proven(ix: Instruction) -> [Instruction; 2] {
    [compute_budget(400_000), ix]
}

fn owner_sweep(w: &World, proof: &str, pairs: &[(Pubkey, Pubkey)]) -> [Instruction; 2] {
    proven(sweep_ix(w, SessionOrOwner::Owner(owner_proof(proof)), pairs))
}

fn owner_revoke(w: &World, proof: &str) -> [Instruction; 2] {
    proven(revoke_ix(w, SessionOrOwner::Owner(owner_proof(proof))))
}

fn propose_home(w: &World, proof: &str) -> [Instruction; 2] {
    proven(propose_ix(w, Change::Home(new_home()), owner_proof(proof)))
}

fn owner_cancel(w: &World, proof: &str) -> [Instruction; 2] {
    proven(cancel_ix(w, owner_proof(proof)))
}

fn refused(w: &mut World, tx: &[Instruction], code: &str) {
    let before = w.h.account_data(&w.pocket);
    let err = w.h.send_expect_err(tx, &[]);
    assert!(err.contains(code), "expected {code}: {err}");
    assert!(before == w.h.account_data(&w.pocket), "a refused transaction changed the pocket");
}

/// The (id, time from which it can be executed, slot it was staged in) of
/// the pending change.
fn pending_change(w: &World) -> Option<(u64, i64, u64)> {
    let data = w.h.account_data(&w.pocket).unwrap();
    layout(&data).pending.map(|at| (u64::from_le_bytes(data[at..at + 8].try_into().unwrap()),
        i64::from_le_bytes(data[at + 8..at + 16].try_into().unwrap()),
        u64::from_le_bytes(data[at + 16..at + 24].try_into().unwrap())))
}

/// Waits until a change staged at FILL_SLOT and UNIX_T can be executed. The
/// fixture session would run out on the way, so it is renewed.
fn wait_for_the_change(w: &mut World, executed: u64) {
    advance(w, EXPIRY_SLOT, UNIX_T + DAY / 2);
    let session = w.session.clone();
    let renewal = proven(open_session_ix(w, &session_from(w, "login_renewal", &session)));
    w.h.send(&renewal, &[]).expect("renew the session during the wait");
    advance(w, executed, UNIX_T + DAY);
}

/// System CreateAccount: `space` bytes for `owner` at the address of `account`.
fn create_account(w: &World, account: &Keypair, space: u64, owner: &str) -> Instruction {
    let data = [&0u32.to_le_bytes()[..], &3_000_000u64.to_le_bytes(), &space.to_le_bytes(), pk(owner).as_ref()].concat();
    Instruction { program_id: pk(SYSTEM_ID), accounts: vec![AccountMeta::new(w.h.payer.pubkey(), true),
        AccountMeta::new(account.pubkey(), true)], data }
}

/// SPL InitializeAccount3.
fn initialize_account(account: &Keypair, mint: &[u8; 32], owner: &Pubkey) -> Instruction {
    Instruction { program_id: pk(TOKEN_ID), accounts: vec![meta_w(account.pubkey()), meta_r(Pubkey::new_from_array(*mint))],
        data: [&[18u8][..], owner.as_ref()].concat() }
}

/// Home-owned accounts for the pocket's USDC and SOL.
fn home_accounts(w: &mut World, home: &Pubkey) -> [(Pubkey, Pubkey); 2] {
    let (home_usdc, home_sol) = (Pubkey::new_unique(), Pubkey::new_unique());
    let (usdc, sol) = (w.usdc, w.sol);
    w.h.svm.set_account(home_usdc, token_account(&usdc, home, 0)).unwrap();
    w.h.svm.set_account(home_sol, token_account(&sol, home, 0)).unwrap();
    [(w.pocket_usdc, home_usdc), (w.pocket_sol, home_sol)]
}

#[test]
fn an_owner_proof_works_until_it_expires_and_never_for_more_than_an_hour() {
    let mut w = world(false);
    let now = slot(&w);
    let valid_until = owner_proof("sweep").valid_until;
    let propose = propose_home(&w, "proposeHome");
    let cancel = owner_cancel(&w, "cancel");
    let others = [owner_sweep(&w, "sweep", &[]), owner_revoke(&w, "revoke")];

    // Usable from an hour before its end to its last second, in every action.
    for (time, accepted) in [(valid_until - 3_601, false), (valid_until - 3_600, true), (valid_until, true), (valid_until + 1, false)] {
        w.h.set_time(now, time);
        for tx in others.iter().chain([&propose]) {
            assert_eq!(succeeds_on_a_copy(&w, tx), accepted, "at {time}");
            if !accepted {
                refused(&mut w, tx, OWNER_PROOF_EXPIRED);
            }
        }
    }
    w.h.set_time(now, UNIX_T);
    w.h.send(&propose, &[]).expect("propose");
    for (time, accepted) in [(valid_until - 3_601, false), (valid_until - 3_600, true), (valid_until, true), (valid_until + 1, false)] {
        w.h.set_time(now, time);
        assert_eq!(succeeds_on_a_copy(&w, &cancel), accepted, "cancel at {time}");
        if !accepted {
            refused(&mut w, &cancel, OWNER_PROOF_EXPIRED);
        }
    }

    // Whoever submits the proof cannot give it a longer life.
    w.h.set_time(now, UNIX_T);
    let mut longer = owner_proof("sweep");
    longer.valid_until += 60;
    let tx = proven(sweep_ix(&w, SessionOrOwner::Owner(longer), &[]));
    refused(&mut w, &tx, PROOF_INVALID);
    for edge in [i64::MIN, -1, 0, i64::MAX] {
        let mut odd = owner_proof("sweep");
        odd.valid_until = edge;
        let tx = proven(sweep_ix(&w, SessionOrOwner::Owner(odd), &[]));
        refused(&mut w, &tx, OWNER_PROOF_EXPIRED);
    }
}

#[test]
fn a_thief_with_the_secret_and_a_session_can_outrun_a_revoke_but_not_a_cancel_or_a_sweep() {
    let mut w = world(false);
    let home = w.home;
    let pairs = home_accounts(&mut w, &home);
    // The owner proves the way out once, at the start, while the thief holds
    // the same secret and the live session key.
    let cancel = owner_cancel(&w, "cancel");
    let sweep = owner_sweep(&w, "sweep", &pairs);
    let revoke = owner_revoke(&w, "revoke");

    let propose = propose_home(&w, "proposeHome");
    w.h.send(&propose, &[]).expect("the thief stages another home");
    assert_eq!(pending_change(&w), Some((0, UNIX_T + DAY, slot(&w))));

    // In every slot from here the thief moves whatever a session can move.
    let (mut at_slot, mut time) = (slot(&w), UNIX_T);
    let mut pump = |w: &mut World| {
        at_slot += 1;
        time += 1;
        w.h.set_time(at_slot, time);
        session_sweep(w, &[]).expect("the thief's own empty sweep");
    };
    for _ in 0..5 {
        pump(&mut w);
    }
    // The thief also ends the session, which raises the epoch, and opens
    // another with a key only the thief holds.
    let tx = [session_sig(&w, &session_revoke_digest(&w.pocket, 0)), revoke_ix(&w, SessionOrOwner::Session { webauthn: None })];
    w.h.send(&tx, &[]).expect("the thief's revoke");
    let thief = Keypair::new_from_array(label("revoked pocket session seed"));
    let reopen = proven(open_session_ix(&w, &session_from(&w, "login_after_revoke", &thief)));
    w.h.send(&reopen, &[]).expect("the thief's own session");
    w.session = thief;
    pump(&mut w);
    assert_eq!((authorization_epoch(&w), pocket_u64(&w, |l| l.session_sweep_nonce)), (1, 6));

    // Both of the owner's transactions land the first time they are sent.
    w.h.send(&cancel, &[]).expect("the owner's cancel");
    assert_eq!(pending_change(&w), None);
    pump(&mut w);
    w.h.send(&sweep, &[]).expect("the owner's sweep");
    assert_eq!(w.h.token_balance(&pairs[0].1), Some(100_000_000), "everything went home");

    // The thief stages the change again. The first cancel does not fit the
    // new change; the wait starts again, and a new cancel lands first time.
    pump(&mut w);
    let propose_again = propose_home(&w, "reproposeHome");
    w.h.send(&propose_again, &[]).expect("the thief stages it again");
    assert_eq!(pending_change(&w), Some((1, unix(&w) + DAY, slot(&w))));
    refused(&mut w, &cancel, PROOF_INVALID);
    let cancel_second = owner_cancel(&w, "cancelSecond");
    pump(&mut w);
    w.h.send(&cancel_second, &[]).expect("the owner's second cancel");
    assert_eq!(pending_change(&w), None);

    // A revoke is different: it names the epoch it ends, and the thief's own
    // revoke moved that. Proved again for the epoch the chain now shows, it
    // would land, unless the thief moves the epoch first once more.
    refused(&mut w, &revoke, PROOF_INVALID);
    let revoke_now = owner_revoke(&w, "revokeEpoch1");
    pump(&mut w);
    assert!(succeeds_on_a_copy(&w, &revoke_now), "nothing else keeps the owner's revoke out");
    let tx = [session_sig(&w, &session_revoke_digest(&w.pocket, 1)), revoke_ix(&w, SessionOrOwner::Session { webauthn: None })];
    w.h.send(&tx, &[]).expect("the thief's second revoke");
    refused(&mut w, &revoke_now, PROOF_INVALID);
    assert_eq!((authorization_epoch(&w), session_expiry(&w)), (2, 0));

    // The first sweep proof still empties the pocket, whatever the epoch is.
    let (usdc, pocket) = (w.usdc, w.pocket);
    w.h.svm.set_account(w.pocket_usdc, token_account(&usdc, &pocket, 5_000_000)).unwrap();
    w.h.send(&sweep, &[]).expect("the owner's sweep, again");
    assert_eq!(w.h.token_balance(&pairs[0].1), Some(105_000_000), "and everything went home again");
}

#[test]
fn an_owner_batch_lands_although_the_holder_of_one_accounts_key_replaced_it() {
    let mut w = world(false);
    let (sol, pocket, home, another_mint) = (w.sol, w.pocket, w.home, label("another mint"));
    for mint in [sol, another_mint] {
        w.h.svm.set_account(Pubkey::new_from_array(mint), mint_account(9, None)).unwrap();
    }
    // The pocket's SOL is in an account at an address somebody holds the key of.
    let account = Keypair::new();
    let create = [create_account(&w, &account, 165, TOKEN_ID), initialize_account(&account, &sol, &pocket)];
    w.h.send(&create, &[&account]).expect("a token account of the pocket's");
    let legs = Legs { pocket_out: account.pubkey(), ..priced(&w) };
    let args = intent(&w, 7, w.usdc, 25_000_000, sol, 160_000_000);
    fill(&mut w, &args, &legs, 160_000_000).expect("a fill into it");
    let [usdc_pair, (_, home_sol)] = home_accounts(&mut w, &home);
    let batch = owner_sweep(&w, "sweep", &[(account.pubkey(), home_sol), usdc_pair]);
    assert!(succeeds_on_a_copy(&w, &batch));

    // Before the owner's batch lands, a session sweep closes that account,
    // and the key's holder makes another one there.
    session_sweep(&mut w, &[(account.pubkey(), home_sol)]).expect("a session sweep of one account");
    for (what, replacement) in [
        ("a plain account", vec![create_account(&w, &account, 1, SYSTEM_ID)]),
        ("an uninitialized token account", vec![create_account(&w, &account, 165, TOKEN_ID)]),
        ("another owner's token account", vec![create_account(&w, &account, 165, TOKEN_ID), initialize_account(&account, &sol, &home)]),
        ("the pocket's account for another mint", vec![create_account(&w, &account, 165, TOKEN_ID),
            initialize_account(&account, &another_mint, &pocket)]),
    ] {
        let mut copy = Harness { svm: w.h.svm.clone(), payer: w.h.payer.clone() };
        copy.send(&replacement, &[&account]).expect(what);
        copy.send(&batch, &[]).unwrap_or_else(|err| panic!("{what}: {err}"));
        assert_eq!((copy.token_balance(&usdc_pair.1), copy.token_balance(&home_sol)), (Some(75_000_000), Some(160_000_000)), "{what}");
    }
}

#[test]
fn an_owner_batch_lands_although_the_giver_of_an_account_replaced_it() {
    let mut w = world(false);
    let (usdc, pocket, home) = (w.usdc, w.pocket, w.home);
    w.h.svm.set_account(Pubkey::new_from_array(usdc), mint_account(6, None)).unwrap();
    // Somebody hands the pocket an empty token account and keeps the right to close it.
    let (account, giver) = (Keypair::new(), Keypair::new());
    let by_giver = |data: Vec<u8>, second: Option<Pubkey>| Instruction { program_id: pk(TOKEN_ID),
        accounts: [Some(meta_w(account.pubkey())), second.map(meta_w), Some(AccountMeta::new_readonly(giver.pubkey(), true))]
            .into_iter().flatten().collect(), data };
    let set_authority = |kind: u8, to: &Pubkey| by_giver([&[6u8, kind, 1][..], to.as_ref()].concat(), None);
    let gift = [create_account(&w, &account, 165, TOKEN_ID), initialize_account(&account, &usdc, &giver.pubkey()),
        set_authority(3, &giver.pubkey()), set_authority(2, &pocket)]; // the close authority, then the owner
    w.h.send(&gift, &[&account, &giver]).expect("a gift to the pocket");
    let [(pocket_usdc, home_usdc), _] = home_accounts(&mut w, &home);
    let batch = owner_sweep(&w, "sweep", &[(account.pubkey(), home_usdc), (pocket_usdc, home_usdc)]);
    assert!(succeeds_on_a_copy(&w, &batch));

    let payer = w.h.payer.pubkey();
    let replace = [by_giver(vec![9], Some(payer)), create_account(&w, &account, 1, SYSTEM_ID)]; // CloseAccount
    w.h.send(&replace, &[&account, &giver]).expect("the giver closes it and puts another account there");
    w.h.send(&batch, &[]).expect("the owner's batch");
    assert_eq!(w.h.token_balance(&home_usdc), Some(100_000_000));
}

#[test]
fn a_change_waits_for_both_the_day_and_the_slots() {
    let mut w = world(false);
    let propose = propose_home(&w, "proposeHome");
    w.h.send(&propose, &[]).expect("propose");
    let execute = [execute_ix(&w)];
    let due = FILL_SLOT + TIMELOCK_MIN_SLOTS;
    for (at_slot, time) in [
        (FILL_SLOT + 1, UNIX_T + DAY), // the clock caught up after an outage: a day in one slot
        (FILL_SLOT + 1, UNIX_T + 30 * DAY),
        (due - 1, UNIX_T + DAY),
        (due, UNIX_T + DAY - 1), // slots shorter than 400 ms
        (due * 2, UNIX_T + DAY - 1),
    ] {
        w.h.set_time(at_slot, time);
        refused(&mut w, &execute, TIMELOCK_ACTIVE);
    }

    // Until then the owner can still cancel, and afterwards anyone can execute.
    w.h.set_time(FILL_SLOT + 1, UNIX_T + 1_800);
    let cancel = owner_cancel(&w, "cancel");
    assert!(succeeds_on_a_copy(&w, &cancel));
    w.h.set_time(due, UNIX_T + DAY);
    w.h.send(&execute, &[]).expect("execute");
    assert_eq!(w.h.account_data(&w.pocket).unwrap()[72..104], new_home());
    assert_eq!(pending_change(&w), None);
}

#[test]
fn a_proposal_or_a_cancel_is_good_for_one_change() {
    let mut w = world(false);
    let (first, second) = (propose_home(&w, "proposeHome"), propose_home(&w, "reproposeHome"));
    let (cancel_first, cancel_second) = (owner_cancel(&w, "cancel"), owner_cancel(&w, "cancelSecond"));
    refused(&mut w, &cancel_first, NO_CHANGE_PENDING);
    let execute = [execute_ix(&w)];
    refused(&mut w, &execute, NO_CHANGE_PENDING);

    refused(&mut w, &second, PROOF_INVALID); // made for the second proposal, not the first
    let logs = w.h.send_with_logs(&first, &[]).expect("propose");
    let event = event_log("ChangeProposed", &[w.pocket.as_ref(), &0u64.to_le_bytes(), &(UNIX_T + DAY).to_le_bytes()]);
    assert!(logs.contains(&event), "ChangeProposed names the change and its time: {logs:?}");
    refused(&mut w, &cancel_second, PROOF_INVALID);
    w.h.send(&cancel_first, &[]).expect("cancel");

    refused(&mut w, &first, PROOF_INVALID); // a cancelled proposal cannot be staged again
    w.h.send(&second, &[]).expect("a new proposal of the same change");
    assert_eq!((pending_change(&w), pocket_u64(&w, |l| l.change_count)), (Some((1, UNIX_T + DAY, slot(&w))), 2));
    refused(&mut w, &cancel_first, PROOF_INVALID); // and an old cancel cannot end it
    w.h.send(&cancel_second, &[]).expect("cancel the second");
}

#[test]
fn an_owner_sweep_covers_several_batches_and_only_ever_goes_home() {
    let mut w = world(false);
    let args = intent(&w, 7, w.usdc, 25_000_000, w.sol, 160_000_000);
    let legs = priced(&w);
    fill(&mut w, &args, &legs, 160_000_000).expect("priced buy");
    let home = w.home;
    let pairs = home_accounts(&mut w, &home);

    // One proof, one batch after another.
    for pair in pairs {
        let tx = owner_sweep(&w, "sweep", &[pair]);
        w.h.send(&tx, &[]).expect("a batch of the owner's sweep");
    }
    assert_eq!(w.h.token_balance(&pairs[0].1), Some(75_000_000));
    assert_eq!(w.h.token_balance(&pairs[1].1), Some(160_000_000));
    assert_eq!(pocket_u64(&w, |l| l.session_sweep_nonce), 0, "an owner sweep leaves the session's counter alone");

    // Move the home. The proof for the old one is dead from then on; the
    // session goes on, and its next signature must name the new home.
    let propose = propose_home(&w, "proposeHome");
    w.h.send(&propose, &[]).expect("propose the new home");
    wait_for_the_change(&mut w, FILL_SLOT + 220_000);
    let old_home_sweep = session_sweep_tx(&w, &[]);
    let execute = [execute_ix(&w)];
    let expiry = session_expiry(&w);
    w.h.send(&execute, &[]).expect("execute");
    assert_eq!((authorization_epoch(&w), session_expiry(&w)), (0, expiry), "a new home leaves the session alone");
    let old = owner_sweep(&w, "sweepNextDay", &[]);
    refused(&mut w, &old, HOME_MISMATCH);
    refused(&mut w, &old_home_sweep, HOME_MISMATCH);
    w.home = Pubkey::new_from_array(new_home());
    let mut redirected = old_home_sweep;
    redirected[1] = session_sweep_tx(&w, &[])[1].clone();
    refused(&mut w, &redirected, WRONG_MESSAGE);
    let old = owner_sweep(&w, "sweepNextDay", &[]);
    refused(&mut w, &old, PROOF_INVALID);
    session_sweep(&mut w, &[]).expect("a session sweep to the new home");
    let new = owner_sweep(&w, "sweepNewHome", &[]);
    w.h.send(&new, &[]).expect("an owner sweep to the new home");

    // A session authorization made for the old home cannot open one either,
    // and a revoke proof does not depend on the home at all.
    let session = w.session.clone();
    let mut held = session_from(&w, "login_second_renewal", &session);
    held.home = home.to_bytes();
    let tx = proven(open_session_ix(&w, &held));
    refused(&mut w, &tx, HOME_MISMATCH);
    let revoke = owner_revoke(&w, "revokeNextDay");
    w.h.send(&revoke, &[]).expect("the owner's revoke");
    assert_eq!(authorization_epoch(&w), 1);
}

#[test]
fn a_new_policy_binds_the_live_session_at_once() {
    let mut w = world(false);
    for age in [9, 301] {
        let bad = proven(propose_ix(&w, Change::Policy(Policy { max_price_age_secs: age, ..feeds_policy() }), owner_proof("proposeShorterPolicy")));
        refused(&mut w, &bad, BAD_POLICY);
    }
    let propose = proven(propose_ix(&w, Change::Policy(shorter_policy()), owner_proof("proposeShorterPolicy")));
    w.h.send(&propose, &[]).expect("propose the shorter policy");
    let old_intent = intent(&w, 7, w.usdc, 25_000_000, w.sol, 160_000_000);

    let executed = FILL_SLOT + TIMELOCK_MIN_SLOTS;
    wait_for_the_change(&mut w, executed);
    let execute = [execute_ix(&w)];
    w.h.send(&execute, &[]).expect("execute");
    assert_eq!(stored_policy(&w), borsh::to_vec(&shorter_policy()).unwrap());
    assert_eq!((authorization_epoch(&w), session_expiry(&w)), (1, executed + 5_000), "the session was cut to the new limit");
    assert_eq!(pocket_u64(&w, |l| l.max_session_expiry), executed + 5_000);

    // Intents signed under the old policy are dead; the session trades on
    // under the new one, with its price age and its output list.
    let legs = priced(&w);
    let err = fill(&mut w, &IntentArgs { deadline_slot: executed + 100, ..old_intent }, &legs, 160_000_000).unwrap_err();
    assert!(err.contains(POLICY_HASH_MISMATCH), "{err}");
    w.policy = shorter_policy();
    let buy = intent(&w, 8, w.usdc, 25_000_000, w.sol, 160_000_000);
    let usdc_price = w.usdc_price;
    for (published, posted) in [(31, 0), (0, 301)] {
        w.h.svm.set_account(usdc_price, usdc_update(0, UNIX_T + DAY - published, executed - posted, true)).unwrap();
        let err = fill(&mut w, &buy, &legs, 160_000_000).unwrap_err();
        assert!(err.contains(STALE_ORACLE), "{err}");
    }
    w.h.svm.set_account(usdc_price, usdc_update(0, UNIX_T + DAY - 30, executed - 300, true)).unwrap();
    fill(&mut w, &buy, &legs, 160_000_000).expect("a price at the new limit");
    refresh_prices(&mut w);
    let back = Legs { pocket_in: w.pocket_sol, solver_in: w.solver_sol, pocket_out: w.pocket_usdc, solver_out: w.solver_usdc,
        in_price: Some(w.sol_price), out_price: Some(w.usdc_price) };
    let sell = intent(&w, 9, w.sol, 160_000_000, w.usdc, 25_000_000);
    let err = fill(&mut w, &sell, &back, 25_000_000).unwrap_err();
    assert!(err.contains(OUT_MINT_NOT_ALLOWED), "{err}");

    // The cut session ends at its new expiry, long before its first one.
    advance(&mut w, executed + 4_999, UNIX_T + DAY + 1_200);
    let last = intent(&w, 10, w.usdc, 25_000_000, w.sol, 160_000_000);
    fill(&mut w, &last, &legs, 160_000_000).expect("the last slot of the cut session");
    advance(&mut w, executed + 5_000, UNIX_T + DAY + 1_201);
    let late = intent(&w, 11, w.usdc, 25_000_000, w.sol, 160_000_000);
    let err = fill(&mut w, &late, &legs, 160_000_000).unwrap_err();
    assert!(err.contains(SESSION_EXPIRED), "{err}");
    let session = w.session.clone();
    let next = proven(open_session_ix(&w, &session_from(&w, "login_shorter_policy", &session)));
    w.h.send(&next, &[]).expect("a session under the new policy, for its epoch");
}

#[test]
fn an_authorization_stays_dead_when_its_policy_returns() {
    let mut w = world(false);
    // Made for the first policy, for a session far ahead, and never submitted.
    let session = w.session.clone();
    let open_held = proven(open_session_ix(&w, &session_from(&w, "login_second_renewal", &session)));
    let mut unchanged = Harness { svm: w.h.svm.clone(), payer: w.h.payer.clone() };
    let propose = proven(propose_ix(&w, Change::Policy(shorter_policy()), owner_proof("proposeShorterPolicy")));
    w.h.send(&propose, &[]).expect("propose the shorter policy");
    let execute = [execute_ix(&w)];
    advance(&mut w, FILL_SLOT + TIMELOCK_MIN_SLOTS, UNIX_T + DAY);
    w.h.send(&execute, &[]).expect("execute");

    let back = proven(propose_ix(&w, Change::Policy(feeds_policy()), owner_proof("proposeOriginalPolicy")));
    w.h.send(&back, &[]).expect("propose the first policy again");
    advance(&mut w, FILL_SLOT + 2 * TIMELOCK_MIN_SLOTS, UNIX_T + 2 * DAY);
    w.h.send(&execute, &[]).expect("execute");
    assert_eq!(stored_policy(&w), borsh::to_vec(&feeds_policy()).unwrap());
    assert_eq!(authorization_epoch(&w), 2);
    refused(&mut w, &open_held, PROOF_INVALID);
    unchanged.set_time(slot(&w), unix(&w));
    unchanged.send(&open_held, &[]).expect("without the two changes it would open its session now");
}

#[test]
fn a_session_ends_at_its_expiry_and_the_owner_proof_still_sweeps() {
    let mut w = world(false);
    let home = w.home;
    let pairs = home_accounts(&mut w, &home);
    advance(&mut w, EXPIRY_SLOT - 1, UNIX_T + 1_000);
    let args = intent(&w, 7, w.usdc, 25_000_000, w.sol, 160_000_000);
    let legs = priced(&w);
    fill(&mut w, &args, &legs, 160_000_000).expect("the session's last slot");

    advance(&mut w, EXPIRY_SLOT, UNIX_T + 1_001);
    let args = intent(&w, 8, w.usdc, 25_000_000, w.sol, 160_000_000);
    let err = fill(&mut w, &args, &legs, 160_000_000).unwrap_err();
    assert!(err.contains(SESSION_EXPIRED), "{err}");
    let session = session_sweep_tx(&w, &pairs);
    refused(&mut w, &session, SESSION_EXPIRED);
    let revoke = [session_sig(&w, &session_revoke_digest(&w.pocket, 0)), revoke_ix(&w, SessionOrOwner::Session { webauthn: None })];
    refused(&mut w, &revoke, SESSION_EXPIRED);
    let owner = owner_sweep(&w, "sweep", &pairs);
    w.h.send(&owner, &[]).expect("the owner needs no session");
    assert_eq!(w.h.token_balance(&pairs[0].1), Some(75_000_000));
}
