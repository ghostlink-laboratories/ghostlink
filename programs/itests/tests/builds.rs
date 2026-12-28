//! Properties of the built programs themselves: which cluster each registry
//! build serves.

#[allow(dead_code)]
mod common;

use common::*;
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;
use solana_signer::Signer;
use std::io::Write;
use std::path::PathBuf;

const WRONG_MESSAGE: &str = "Custom(6005)";

/// The registry built for mainnet-beta, or None with a visible note when
/// scripts/test-mainnet-registry.sh has not been run here. CI runs it first
/// and may not skip.
fn mainnet_registry(test: &str) -> Option<PathBuf> {
    let so = target_dir().join("mainnet-registry/mainnet-beta/ghostlink_registry.so");
    if so.exists() {
        return Some(so);
    }
    let note = format!("SKIPPED {test}: no {}; build it with scripts/test-mainnet-registry.sh", so.display());
    assert!(std::env::var_os("CI").is_none(), "{note}");
    // Written directly, because the test runner hides what a passing test prints.
    writeln!(std::io::stderr(), "{note}").unwrap();
    None
}

/// Registers a new wallet with a message that names `cluster`.
fn register_for(h: &mut Harness, cluster: &str) -> Result<(), String> {
    let (registry, wallet, commitment) = (pk(REGISTRY_ID), Keypair::new(), fe("7"));
    let hex: String = commitment.iter().map(|b| format!("{b:02x}")).collect();
    let message = format!(
        "ghostlink:register:v1\ncommitment:{hex}\nwallet:{}\nprogram:{registry}\ncluster:{cluster}",
        wallet.pubkey()
    )
    .into_bytes();
    let register = Instruction {
        program_id: registry,
        accounts: vec![
            AccountMeta::new(h.payer.pubkey(), true),
            meta_r(wallet.pubkey()),
            meta_w(pda(&[b"binding", wallet.pubkey().as_ref()], &registry)),
            meta_w(pda(&[b"tree"], &registry)),
            meta_r(pk(SYSVAR_IX_ID)),
            meta_r(pk(SYSTEM_ID)),
        ],
        data: ix_data("register", &commitment),
    };
    let signed = ed25519_ix(&wallet.pubkey().to_bytes(), &sign64(&wallet, &message), &message);
    h.send(&[signed, register], &[])
}

fn serves_only(registry: PathBuf, own: &str, other: &str) {
    let mut h = Harness::with_registry(registry);
    let initialize = Instruction {
        program_id: pk(REGISTRY_ID),
        accounts: vec![
            AccountMeta::new(h.payer.pubkey(), true),
            meta_w(pda(&[b"tree"], &pk(REGISTRY_ID))),
            meta_r(pk(SYSTEM_ID)),
        ],
        data: ix_data("initialize", &()),
    };
    h.send(&[initialize], &[]).expect("initialize the registry");
    let refusal = register_for(&mut h, other).expect_err("a registration signed for another cluster");
    assert!(refusal.contains(WRONG_MESSAGE), "{refusal}");
    register_for(&mut h, own).expect("a registration signed for this cluster");
}

#[test]
fn the_mainnet_registry_takes_mainnet_registrations_only() {
    let Some(so) = mainnet_registry("the_mainnet_registry_takes_mainnet_registrations_only") else { return };
    serves_only(so, "mainnet-beta", "devnet");
}

#[test]
fn the_default_registry_takes_devnet_registrations_only() {
    serves_only(target_dir().join("deploy/ghostlink_registry.so"), "devnet", "mainnet-beta");
}
