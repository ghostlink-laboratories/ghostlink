//! What a session signature or an owner proof authorizes for a sweep, a
//! revoke and a change of home or policy: SHA-256 over a tag and
//! fixed-width fields, every integer little endian. An owner proof binds
//! the digest reduced into the field; a session key signs it as it is.
//!
//! Each action has its own preimage, so nothing done with one can use up or
//! invalidate an authorization for another (docs/adr/0009). Byte-for-byte
//! `packages/common/src/owner-actions.ts`, vector-tested.

use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;

/// Not consumed: until `valid_until` it can only move funds to this home.
pub fn owner_sweep(pocket: &Pubkey, home: &Pubkey, valid_until: i64) -> [u8; 32] {
    hashv(&[b"ghostlink:sweep-owner:v2", pocket.as_ref(), home.as_ref(), &valid_until.to_le_bytes()]).to_bytes()
}

/// `sweep_nonce` is advanced by session sweeps and nothing else.
pub fn session_sweep(pocket: &Pubkey, home: &Pubkey, sweep_nonce: u64) -> [u8; 32] {
    hashv(&[b"ghostlink:sweep-session:v2", pocket.as_ref(), home.as_ref(), &sweep_nonce.to_le_bytes()]).to_bytes()
}

pub fn owner_revoke(pocket: &Pubkey, authorization_epoch: u64, valid_until: i64) -> [u8; 32] {
    hashv(&[b"ghostlink:revoke-owner:v2", pocket.as_ref(), &authorization_epoch.to_le_bytes(),
        &valid_until.to_le_bytes()]).to_bytes()
}

pub fn session_revoke(pocket: &Pubkey, authorization_epoch: u64) -> [u8; 32] {
    hashv(&[b"ghostlink:revoke-session:v2", pocket.as_ref(), &authorization_epoch.to_le_bytes()]).to_bytes()
}

/// `change_count` is the pocket's count of proposals so far, so a proposal
/// that was cancelled cannot be staged again with the same proof.
pub fn propose_change(pocket: &Pubkey, change_digest: &[u8; 32], change_count: u64, valid_until: i64) -> [u8; 32] {
    hashv(&[b"ghostlink:change:v2", pocket.as_ref(), change_digest, &change_count.to_le_bytes(),
        &valid_until.to_le_bytes()]).to_bytes()
}

/// `change_id` names the pending change (`PendingChange::id`); only that
/// change ending can invalidate the authorization.
pub fn cancel_change(pocket: &Pubkey, change_digest: &[u8; 32], change_id: u64, valid_until: i64) -> [u8; 32] {
    hashv(&[b"ghostlink:cancel:v2", pocket.as_ref(), change_digest, &change_id.to_le_bytes(),
        &valid_until.to_le_bytes()]).to_bytes()
}
