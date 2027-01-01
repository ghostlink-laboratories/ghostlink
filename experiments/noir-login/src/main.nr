//! The statement of `circuits/login.circom`, in Noir. An experiment: not reviewed, and nothing uses it.
//!
//! Hashes are circomlib's Poseidon, as everywhere else in GhostLink. Poseidon2 gives different values.

use poseidon::poseidon::bn254;

mod vectors;

global DEPTH: u32 = 26;

/// Root of the path from `leaf` at `index`. Bit i of the index is 1 when the node at level i is a right child.
fn merkle_root(leaf: Field, index: Field, siblings: [Field; DEPTH]) -> Field {
    // Also refuses an index that does not fit in DEPTH bits.
    let bits: [bool; DEPTH] = index.to_le_bits();
    let mut node = leaf;
    for i in 0..DEPTH {
        let swap = bits[i] as Field * (siblings[i] - node);
        node = bn254::hash_2([node + swap, siblings[i] - swap]);
    }
    node
}

fn commitment(s: Field) -> Field {
    bn254::hash_2([s, 0])
}

fn registry_leaf(pk_hi: Field, pk_lo: Field, s: Field) -> Field {
    bn254::hash_3([pk_hi, pk_lo, commitment(s)])
}

fn app_id_of(s: Field, domain_hash: Field) -> Field {
    bn254::hash_3([s, domain_hash, 1])
}

fn main(
    registry_root: pub Field,
    census_root: pub Field,
    domain_hash: pub Field,
    app_id: pub Field,
    mint_hi: pub Field,
    mint_lo: pub Field,
    threshold: pub u64,
    min_slot: pub u64,
    // The next three are not used below. They are public values, so the proof is only valid for these ones.
    _session_commitment: pub Field,
    _home_hash: pub Field,
    claim_holdings: pub bool,
    _authorization_context: pub Field,
    s: Field,
    pk_hi: Field,
    pk_lo: Field,
    reg_index: Field,
    reg_siblings: [Field; DEPTH],
    amount: u64,
    slot: u64,
    cen_index: Field,
    cen_siblings: [Field; DEPTH],
) {
    // My identity is in the registry, and this is my ID for this app.
    assert(
        merkle_root(registry_leaf(pk_hi, pk_lo, s), reg_index, reg_siblings) == registry_root,
        "not in the registry",
    );
    assert(app_id_of(s, domain_hash) == app_id, "wrong app ID");

    // The holdings claim. Always computed, only enforced when claimed.
    let leaf = bn254::hash_6(
        [pk_hi, pk_lo, mint_hi, mint_lo, amount as Field, slot as Field],
    );
    let root = merkle_root(leaf, cen_index, cen_siblings);
    assert(!claim_holdings | (root == census_root), "not in the census");
    assert(!claim_holdings | (amount >= threshold), "holds too little");
    assert(!claim_holdings | (slot >= min_slot), "snapshot too old");
}

/// One login. `vectors::login()` is the one in packages/common/fixtures/vectors.json.
pub(crate) struct Login {
    registry_root: Field,
    census_root: Field,
    domain_hash: Field,
    app_id: Field,
    mint_hi: Field,
    mint_lo: Field,
    threshold: u64,
    min_slot: u64,
    session_commitment: Field,
    home_hash: Field,
    claim_holdings: bool,
    authorization_context: Field,
    s: Field,
    pk_hi: Field,
    pk_lo: Field,
    reg_index: Field,
    reg_siblings: [Field; DEPTH],
    amount: u64,
    slot: u64,
    cen_index: Field,
    cen_siblings: [Field; DEPTH],
}

impl Login {
    fn check(self) {
        main(
            self.registry_root,
            self.census_root,
            self.domain_hash,
            self.app_id,
            self.mint_hi,
            self.mint_lo,
            self.threshold,
            self.min_slot,
            self.session_commitment,
            self.home_hash,
            self.claim_holdings,
            self.authorization_context,
            self.s,
            self.pk_hi,
            self.pk_lo,
            self.reg_index,
            self.reg_siblings,
            self.amount,
            self.slot,
            self.cen_index,
            self.cen_siblings,
        );
    }
}

#[test]
fn accepts_the_shared_test_values() {
    vectors::login().check();
}

#[test]
fn matches_every_intermediate_value() {
    let v = vectors::login();
    assert_eq(commitment(v.s), vectors::COMMITMENT);
    assert_eq(registry_leaf(v.pk_hi, v.pk_lo, v.s), vectors::REGISTRY_LEAF);
    assert_eq(app_id_of(v.s, v.domain_hash), v.app_id);
    // The shared login sits at index 0, so this one checks left and right at other levels too.
    assert_eq(
        merkle_root(vectors::REGISTRY_LEAF, vectors::OTHER_INDEX, v.reg_siblings),
        vectors::OTHER_ROOT,
    );
}

#[test(should_fail_with = "not in the registry")]
fn refuses_a_wrong_secret() {
    let mut v = vectors::login();
    v.s += 1;
    v.app_id = app_id_of(v.s, v.domain_hash);
    v.check();
}

#[test(should_fail_with = "not in the registry")]
fn refuses_a_wrong_sibling() {
    let mut v = vectors::login();
    v.reg_siblings[25] += 1;
    v.check();
}

#[test(should_fail_with = "not in the registry")]
fn refuses_a_wrong_index() {
    let mut v = vectors::login();
    v.reg_index = 1;
    v.check();
}

#[test(should_fail)]
fn refuses_an_index_outside_the_tree() {
    let v = vectors::login();
    let _ = merkle_root(v.s, 67108864, v.reg_siblings);
}

#[test(should_fail_with = "wrong app ID")]
fn refuses_a_wrong_app_id() {
    let mut v = vectors::login();
    v.app_id += 1;
    v.check();
}

#[test(should_fail_with = "not in the census")]
fn refuses_a_wrong_amount() {
    let mut v = vectors::login();
    v.amount += 1;
    v.check();
}

#[test(should_fail_with = "holds too little")]
fn refuses_too_little() {
    let mut v = vectors::login();
    v.threshold = v.amount + 1;
    v.check();
}

#[test(should_fail_with = "snapshot too old")]
fn refuses_an_old_snapshot() {
    let mut v = vectors::login();
    v.min_slot = v.slot + 1;
    v.check();
}

#[test]
fn accepts_exactly_the_limits() {
    let mut v = vectors::login();
    v.threshold = v.amount;
    v.min_slot = v.slot;
    v.check();
}

#[test]
fn ignores_holdings_when_nothing_is_claimed() {
    let mut v = vectors::login();
    v.claim_holdings = false;
    v.census_root = 0;
    v.threshold = v.amount + 1;
    v.min_slot = v.slot + 1;
    v.check();
}
