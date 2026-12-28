//! Included by flows.rs: what registration and session opening refuse
//! before any proof is looked at.
use super::*;
use ghostlink_verifier::merkle::TREE_DEPTH;

#[test]
fn registration_refuses_malformed_input() {
    let mut ctx = setup();
    let message = registration_message(&ctx.v);
    let wallet = ctx.wallet.pubkey().to_bytes();
    let signed = ed25519_ix(&wallet, &sign64(&ctx.wallet, &message), &message);
    let before = ctx.h.account_data(&ctx.registry_tree).unwrap();
    let refused = |ctx: &mut Ctx, pre: Instruction, register: Instruction, code: &str| {
        let err = ctx.h.send_expect_err(&[pre, register], &[]);
        assert!(err.contains(code), "expected {code}: {err}");
    };

    // A commitment that is not a field element.
    let mut register = register_ix(&ctx);
    register.data = ix_data("register", &[0xffu8; 32]);
    refused(&mut ctx, signed.clone(), register, "Custom(6000)");
    // A precompile instruction that checked no signature at all.
    let register = register_ix(&ctx);
    let mut empty = signed.clone();
    empty.data = vec![0, 0];
    refused(&mut ctx, empty, register.clone(), "Custom(6003)");
    // Another key's signature over this wallet's message.
    let other = Keypair::new();
    let foreign = ed25519_ix(&other.pubkey().to_bytes(), &sign64(&other, &message), &message);
    refused(&mut ctx, foreign, register.clone(), "Custom(6004)");
    // A full tree.
    let mut full = ctx.h.svm.get_account(&ctx.registry_tree).unwrap();
    full.data[8..16].copy_from_slice(&(1u64 << TREE_DEPTH).to_le_bytes());
    ctx.h.svm.set_account(ctx.registry_tree, full.clone()).unwrap();
    refused(&mut ctx, signed.clone(), register.clone(), "Custom(6007)");

    full.data = before;
    ctx.h.svm.set_account(ctx.registry_tree, full).unwrap();
    ctx.h.send(&[signed, register], &[]).expect("the same registration without the fault");
}

#[test]
fn opening_a_session_refuses_everything_outside_the_limits() {
    let mut ctx = setup();
    register(&mut ctx);
    snapshot(&mut ctx);
    set_clock(&mut ctx.h, OPEN_SLOT);
    let good = open_session_args(&ctx, "circuits/keys/login_proof.json", 0, ed25519_key33(&ctx.session), true);
    let policy = |change: &dyn Fn(&mut Policy)| {
        let mut policy = feeds_policy();
        change(&mut policy);
        Some(policy)
    };
    let not_a_field_element = [0xffu8; 32];
    let cases: Vec<(&str, &str, OpenSessionArgs)> = vec![
        ("Custom(6001)", "registry root outside the field", OpenSessionArgs { registry_root: not_a_field_element, ..good.clone() }),
        ("Custom(6001)", "census root outside the field", OpenSessionArgs { census_root: not_a_field_element, ..good.clone() }),
        ("Custom(6001)", "domain outside the field", OpenSessionArgs { domain_hash: not_a_field_element, ..good.clone() }),
        ("Custom(6003)", "a root of zeros in the registry", OpenSessionArgs { registry_root: [0; 32], ..good.clone() }),
        ("Custom(6004)", "an unknown census root", OpenSessionArgs { census_root: fe("12345"), ..good.clone() }),
        ("Custom(6004)", "a root of zeros in the census", OpenSessionArgs { census_root: [0; 32], ..good.clone() }),
        ("Custom(6006)", "an unknown key kind", OpenSessionArgs { session_kind: 2, ..good.clone() }),
        ("Custom(6006)", "an Ed25519 key of 33 bytes", OpenSessionArgs { session_key: [1; 33], ..good.clone() }),
        ("Custom(6007)", "an expiry that is now", OpenSessionArgs { session_expiry_slot: OPEN_SLOT, ..good.clone() }),
        ("Custom(6007)", "an expiry past the policy's limit",
            OpenSessionArgs { session_expiry_slot: OPEN_SLOT + SESSION_MAX_SLOTS + 1, ..good.clone() }),
        ("Custom(6008)", "a price age under 10 seconds", OpenSessionArgs { policy: policy(&|p| p.max_price_age_secs = 9), ..good.clone() }),
        ("Custom(6008)", "a price age over 300 seconds", OpenSessionArgs { policy: policy(&|p| p.max_price_age_secs = 301), ..good.clone() }),
        ("Custom(6008)", "slippage over 100%", OpenSessionArgs { policy: policy(&|p| p.max_slippage_bps = 10_001), ..good.clone() }),
        ("Custom(6009)", "no policy for a new pocket", OpenSessionArgs { policy: None, ..good.clone() }),
    ];
    for (code, what, args) in cases {
        let err = ctx.h.send_expect_err(&[compute_budget(400_000), open_session_ix(&ctx, &args)], &[]);
        assert!(err.contains(code), "{what}: expected {code}: {err}");
        assert!(ctx.h.account_data(&ctx.pocket).is_none(), "{what}: failed creation must roll back");
    }

    // The holdings snapshot may be 9,000 slots old, not one more.
    let open = open_session_ix(&ctx, &good);
    set_clock(&mut ctx.h, good.min_slot + 9_001);
    let err = ctx.h.send_expect_err(&[compute_budget(400_000), open.clone()], &[]);
    assert!(err.contains("Custom(6005)"), "{err}");
    set_clock(&mut ctx.h, good.min_slot + 9_000);
    ctx.h.send(&[compute_budget(400_000), open], &[]).expect("a snapshot at the limit");

    // A renewal belongs to the domain the pocket was opened for. The address
    // already binds the app; this is the second, independent check.
    let fx = load_json("circuits/keys/login_p256_proof.json");
    let key = hexv(fx["compressedPubkey"].as_str().unwrap()).try_into().unwrap();
    let mut renewal = open_session_args(&ctx, "circuits/keys/login_p256_proof.json", 1, key, false);
    renewal.session_expiry_slot = EXPIRY_SLOT + 1;
    let mut moved = ctx.h.svm.get_account(&ctx.pocket).unwrap();
    let original = moved.clone();
    moved.data[40..72].copy_from_slice(&fe("123"));
    ctx.h.svm.set_account(ctx.pocket, moved).unwrap();
    let err = ctx.h.send_expect_err(&[compute_budget(400_000), open_session_ix(&ctx, &renewal)], &[]);
    assert!(err.contains("Custom(6011)"), "{err}");
    ctx.h.svm.set_account(ctx.pocket, original).unwrap();
    ctx.h.send(&[compute_budget(400_000), open_session_ix(&ctx, &renewal)], &[]).expect("the same renewal in its own domain");
    let data = ctx.h.account_data(&ctx.pocket).unwrap();
    assert_eq!(data[104], 1, "the passkey session is live");
}
