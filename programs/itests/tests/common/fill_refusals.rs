//! Included by pocket_hardening.rs: refusals of a fill that no other test
//! reaches, each next to the same fill without the fault.
use super::*;

const POLICY_HASH_MISMATCH: &str = "Custom(6013)";
const DEADLINE_PASSED: &str = "Custom(6014)";
const MISSING_SIGNATURE: &str = "Custom(6017)";
const BAD_SIGNATURE_INSTRUCTION: &str = "Custom(6018)";
const WRONG_MESSAGE: &str = "Custom(6020)";
const BAD_WEBAUTHN: &str = "Custom(6021)";
const NO_INPUT_ORACLE: &str = "Custom(6025)";
const SPECULATIVE_VIOLATION: &str = "Custom(6041)";
const SPECULATIVE_POSITION_LIMIT: &str = "Custom(6045)";

fn delivery(w: &World, legs: &Legs, amount: u64) -> Vec<Instruction> {
    vec![spl_transfer(&legs.solver_out, &legs.pocket_out, &w.solver.pubkey(), amount)]
}

#[test]
fn a_fill_needs_the_current_policy_and_a_live_deadline() {
    let mut w = world(false);
    let legs = priced(&w);
    let watched = [w.pocket_usdc, w.solver_usdc, w.pocket_sol, w.solver_sol];
    let now = slot(&w);
    let good = intent(&w, 7, w.usdc, 25_000_000, w.sol, 160_000_000);
    for (code, args) in [
        (POLICY_HASH_MISMATCH, IntentArgs { policy_hash: shorter_policy().hash(), ..good.clone() }),
        (DEADLINE_PASSED, IntentArgs { deadline_slot: now - 1, ..good.clone() }),
    ] {
        let tx = fill_tx(&w, &args, &legs, delivery(&w, &legs, 160_000_000));
        refused_without_movement(&mut w, &tx, code, &watched);
    }
    fill(&mut w, &IntentArgs { deadline_slot: now, ..good }, &legs, 160_000_000).expect("the last slot of the deadline");
}

#[test]
fn a_fill_needs_the_sessions_own_signature_right_before_it() {
    let mut w = world(false);
    let legs = priced(&w);
    let watched = [w.pocket_usdc, w.solver_usdc, w.pocket_sol, w.solver_sol];
    let args = intent(&w, 7, w.usdc, 25_000_000, w.sol, 160_000_000);
    let good = fill_tx(&w, &args, &legs, delivery(&w, &legs, 160_000_000));
    let digest = intent_hash(&w, &args);
    let with_signature = |pre: Instruction| {
        let mut tx = good.clone();
        tx[0] = pre;
        tx
    };

    // Nothing before the fill, or something that is no signature check.
    refused_without_movement(&mut w, &good[1..], MISSING_SIGNATURE, &watched);
    refused_without_movement(&mut w, &with_signature(compute_budget(200_000)), MISSING_SIGNATURE, &watched);
    // A signature check that checked nothing.
    let mut empty = good[0].clone();
    empty.data = vec![0, 0];
    refused_without_movement(&mut w, &with_signature(empty), BAD_SIGNATURE_INSTRUCTION, &watched);
    // The session's signature over something else.
    let other = session_sig(&w, &sha(&[b"another message"]));
    refused_without_movement(&mut w, &with_signature(other), WRONG_MESSAGE, &watched);

    // An instruction that shows the session key and the intent but has the
    // runtime check another instruction, here one signed by a stranger.
    let stranger = signed_by(&Keypair::new(), &digest);
    let mut shown = good[0].clone();
    for field in [4, 8, 14] { // the instruction index of signature, key and message
        shown.data[field..field + 2].copy_from_slice(&0u16.to_le_bytes());
    }
    let mut tx = with_signature(shown);
    tx.insert(0, stranger);
    refused_without_movement(&mut w, &tx, BAD_SIGNATURE_INSTRUCTION, &watched);

    let solver = w.solver.clone();
    w.h.send(&good, &[&solver]).expect("the session's signature over this intent");
}

#[test]
fn a_passkey_fill_needs_presence_verification_and_the_intent_as_challenge() {
    use p256::ecdsa::{signature::Signer as _, Signature, SigningKey};
    let mut w = world(false);
    let rotation = held_rotation(&w);
    let open = open_session_ix(&w, &rotation);
    w.h.send(&[compute_budget(400_000), open], &[]).expect("rotate to the passkey");
    let seed = hex32(load_json("circuits/keys/login_p256_proof.json")["seed"].as_str().unwrap());
    let passkey = SigningKey::from_slice(&seed).unwrap();

    // $60, above the $50 a software key may spend at once.
    let args = intent(&w, 7, w.usdc, 60_000_000, w.sol, 384_000_000);
    let legs = priced(&w);
    let digest = intent_hash(&w, &args);
    let unsigned = fill_tx(&w, &args, &legs, delivery(&w, &legs, 384_000_000));
    #[derive(borsh::BorshSerialize)]
    struct BeginArgs(IntentArgs, Option<WebauthnData>);
    // The fill with this assertion, validly signed by the passkey.
    let asserted = |authenticator_data: Vec<u8>, client_data: String, pass_on: bool| {
        let client_data_json = client_data.into_bytes();
        let message = [authenticator_data.as_slice(), &sha(&[&client_data_json])].concat();
        let signature: Signature = passkey.sign(&message);
        let signature = signature.normalize_s().unwrap_or(signature);
        let mut tx = unsigned.clone();
        tx[0] = secp256r1_ix(&rotation.session_key, &signature.to_bytes().as_slice().try_into().unwrap(), &message);
        let webauthn = pass_on.then_some(WebauthnData { authenticator_data, client_data_json });
        tx[1].data = ix_data("fill_begin", &BeginArgs(args.clone(), webauthn));
        tx
    };
    // authenticatorData: rpIdHash, flags (0x01 user present, 0x04 user verified), counter.
    let authenticator = |flags: u8| [sha(&[b"ghostlink.dev"]).as_slice(), &[flags, 0, 0, 0, 1]].concat();
    let client = |kind: &str, challenge: &[u8]| format!(
        r#"{{"type":"{kind}","challenge":"{}","origin":"https://ghostlink.dev"}}"#, base64url(challenge));
    let get = client("webauthn.get", &digest);

    let watched = [w.pocket_usdc, w.solver_usdc, w.pocket_sol, w.solver_sol];
    for (what, tx) in [
        ("user present only", asserted(authenticator(0x01), get.clone(), true)),
        ("user verified only", asserted(authenticator(0x04), get.clone(), true)),
        ("authenticator data cut short", asserted(authenticator(0x05)[..36].to_vec(), get.clone(), true)),
        ("a registration, not a sign-in", asserted(authenticator(0x05), client("webauthn.create", &digest), true)),
        ("another challenge", asserted(authenticator(0x05), client("webauthn.get", &sha(&[b"another intent"])), true)),
        ("no challenge", asserted(authenticator(0x05), r#"{"type":"webauthn.get"}"#.into(), true)),
        ("no assertion data", asserted(authenticator(0x05), get.clone(), false)),
    ] {
        println!("{what}"); // shown when the refusal below fails
        refused_without_movement(&mut w, &tx, BAD_WEBAUTHN, &watched);
    }
    // Client data that is not the one the passkey signed.
    let mut swapped = asserted(authenticator(0x05), get.clone(), true);
    swapped[1].data = ix_data("fill_begin", &BeginArgs(args.clone(), Some(WebauthnData {
        authenticator_data: authenticator(0x05), client_data_json: (get.clone() + " ").into_bytes() })));
    refused_without_movement(&mut w, &swapped, WRONG_MESSAGE, &watched);
    // The software session key is no longer the pocket's.
    refused_without_movement(&mut w, &unsigned, MISSING_SIGNATURE, &watched);

    let solver = w.solver.clone();
    w.h.send(&asserted(authenticator(0x05), get, true), &[&solver]).expect("a verified passkey may spend more at once");
    assert_eq!(w.h.token_balance(&w.pocket_sol), Some(384_000_000));
}

fn base64url(data: &[u8]) -> String {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    data.chunks(3).flat_map(|chunk| {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, b)| n | (*b as u32) << (16 - 8 * i));
        (0..=chunk.len()).map(move |i| CHARS[(n >> (18 - 6 * i)) as usize & 63] as char)
    }).collect()
}

#[test]
fn unpriced_trades_stay_inside_the_permission_the_owner_gave() {
    let mut w = world(true);
    let assets = ["first token", "second token", "third token"].map(|name| asset(&mut w, name, None));
    let watched = [w.pocket_usdc, w.solver_usdc, assets[0].pocket_account, assets[2].pocket_account];

    // A buy that accepts nothing back is no trade.
    let legs = buy_legs(&w, &assets[0]);
    let nothing = intent(&w, 7, w.usdc, 1_000_000, assets[0].mint, 0);
    let tx = fill_tx(&w, &nothing, &legs, delivery(&w, &legs, 100));
    refused_without_movement(&mut w, &tx, SPECULATIVE_VIOLATION, &watched);

    // Two positions at most under this policy.
    for (i, token) in assets.iter().take(2).enumerate() {
        let args = intent(&w, 8 + i as u64, w.usdc, 1_000_000, token.mint, 100);
        let legs = buy_legs(&w, token);
        fill(&mut w, &args, &legs, 100).expect("a position within the limit");
    }
    let legs = buy_legs(&w, &assets[2]);
    let third = intent(&w, 10, w.usdc, 1_000_000, assets[2].mint, 100);
    let tx = fill_tx(&w, &third, &legs, delivery(&w, &legs, 100));
    refused_without_movement(&mut w, &tx, SPECULATIVE_POSITION_LIMIT, &watched);

    // One unpriced token against another: nothing would measure the spending.
    let swap = Legs { pocket_in: assets[0].pocket_account, solver_in: assets[0].solver_account,
        pocket_out: assets[1].pocket_account, solver_out: assets[1].solver_account, in_price: None, out_price: None };
    let args = intent(&w, 11, assets[0].mint, 50, assets[1].mint, 50);
    let tx = fill_tx(&w, &args, &swap, delivery(&w, &swap, 50));
    refused_without_movement(&mut w, &tx, NO_INPUT_ORACLE, &watched);
}
