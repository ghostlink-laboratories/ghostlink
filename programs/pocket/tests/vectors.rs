//! The pocket's own encodings against packages/common/fixtures/vectors.json:
//! the canonical policy bytes and the digests that session signatures and
//! owner proofs authorize. If these fail, the TypeScript and Rust stacks
//! disagree about the protocol.

use anchor_lang::prelude::Pubkey;
use anchor_lang::{AnchorSerialize, Space};
use ghostlink_pocket::actions;
use ghostlink_pocket::state::{
    Change, OracleFeedBinding, PendingChange, PocketV4, Policy, TIMELOCK_MIN_SLOTS, TIMELOCK_SECS,
};
use serde_json::Value;
use solana_sha256_hasher::hash;

fn vectors() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../packages/common/fixtures/vectors.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("fixtures missing")).unwrap()
}

fn bytes(v: &Value) -> Vec<u8> {
    let s = v.as_str().unwrap();
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
}

fn key(v: &Value) -> Pubkey {
    Pubkey::new_from_array(bytes(v).try_into().unwrap())
}

fn int(v: &Value) -> u64 {
    v.as_u64().unwrap_or_else(|| v.as_str().unwrap().parse().unwrap())
}

#[test]
fn policy_bytes_and_hashes_match() {
    let v = vectors();
    let f = &v["policy"]["fields"];
    let mut policy = Policy {
        daily_cap_usd_e6: int(&f["dailyCapUsdE6"]),
        max_slippage_bps: int(&f["maxSlippageBps"]) as u16,
        big_action_threshold_usd_e6: int(&f["bigActionThresholdUsdE6"]),
        no_oracle_cap_usd_e6: int(&f["noOracleCapUsdE6"]),
        session_max_slots: int(&f["sessionMaxSlots"]),
        max_price_age_secs: int(&f["maxPriceAgeSecs"]) as u16,
        allowed_out_mints: vec![],
        oracle_feeds: vec![],
        speculative: None,
    };
    assert!(policy.validate());
    assert_eq!(policy.canonical_bytes(), bytes(&v["policy"]["bytes"]));
    assert_eq!(policy.hash().to_vec(), bytes(&v["policy"]["hash"]));

    policy.oracle_feeds = v["policyWithFeeds"]["feeds"].as_array().unwrap().iter().map(|f| OracleFeedBinding {
        mint: key(&f["mint"]),
        feed_id: key(&f["feedId"]).to_bytes(),
        decimals: int(&f["decimals"]) as u8,
    }).collect();
    assert!(policy.validate());
    assert_eq!(policy.canonical_bytes(), bytes(&v["policyWithFeeds"]["bytes"]));
    assert_eq!(policy.hash().to_vec(), bytes(&v["policyWithFeeds"]["hash"]));
}

#[test]
fn a_price_age_outside_the_limits_is_no_policy() {
    let policy = |max_price_age_secs| Policy { daily_cap_usd_e6: 1, max_slippage_bps: 0, big_action_threshold_usd_e6: 0,
        no_oracle_cap_usd_e6: 0, session_max_slots: 1, max_price_age_secs, allowed_out_mints: vec![], oracle_feeds: vec![],
        speculative: None };
    for (age, valid) in [(0, false), (9, false), (10, true), (300, true), (301, false), (u16::MAX, false)] {
        assert_eq!(policy(age).validate(), valid, "{age} seconds");
    }
}

#[test]
fn action_digests_match() {
    let v = &vectors()["ownerActions"];
    let (pocket, home) = (key(&v["pocket"]), key(&v["home"]));
    let (until, nonce) = (int(&v["validUntil"]) as i64, int(&v["sessionSweepNonce"]));
    let (epoch, count, id) = (int(&v["authorizationEpoch"]), int(&v["changeCount"]), int(&v["changeId"]));
    let encoded = bytes(&v["changeBorsh"]);
    let change = Change::Home(Pubkey::new_from_array(encoded[1..].try_into().unwrap()));
    assert_eq!(change.try_to_vec().unwrap(), encoded);
    let change_digest = hash(&encoded).to_bytes();
    for (name, digest) in [
        ("ownerSweep", actions::owner_sweep(&pocket, &home, until)),
        ("sessionSweep", actions::session_sweep(&pocket, &home, nonce)),
        ("ownerRevoke", actions::owner_revoke(&pocket, epoch, until)),
        ("sessionRevoke", actions::session_revoke(&pocket, epoch)),
        ("proposeChange", actions::propose_change(&pocket, &change_digest, count, until)),
        ("cancelChange", actions::cancel_change(&pocket, &change_digest, id, until)),
    ] {
        assert_eq!(digest.to_vec(), bytes(&v["digests"][name]), "{name}");
    }
}

#[test]
fn the_staged_change_and_the_account_size_match() {
    let v = vectors();
    let (account, encoded) = (&v["pocketAccount"], bytes(&v["ownerActions"]["changeBorsh"]));
    assert_eq!(8 + PocketV4::INIT_SPACE as u64, int(&account["size"]));
    assert_eq!((TIMELOCK_SECS as u64, TIMELOCK_MIN_SLOTS), (int(&account["timelockSecs"]), int(&account["timelockMinSlots"])));
    let staged = &account["pendingChange"];
    let pending = PendingChange {
        change: Change::Home(Pubkey::new_from_array(encoded[1..].try_into().unwrap())),
        id: int(&staged["id"]),
        executable_at: int(&staged["executableAt"]) as i64,
        proposed_slot: int(&staged["proposedSlot"]),
    };
    assert_eq!(pending.try_to_vec().unwrap(), bytes(&staged["bytes"]));
}
