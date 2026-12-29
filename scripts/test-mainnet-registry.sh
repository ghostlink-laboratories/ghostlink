#!/usr/bin/env bash
# Builds and tests the registry with its `mainnet` feature, which no other test
# compiles: a mainnet-beta deployment (docs/DEPLOYMENTS.md) ships this variant.
#
#   bash scripts/test-mainnet-registry.sh
#
# The feature changes one thing: registration messages must name the cluster
# mainnet-beta instead of devnet, so a message signed for one can never
# register on the other. This checks that each build carries its own cluster
# name and not the other one. The output goes to a directory of its own,
# because target/deploy must keep the devnet variant the LiteSVM tests load.
# programs/itests/tests/builds.rs then runs the mainnet build, so run this first.
set -euo pipefail
cd "$(dirname "$0")/.."
TOOLS="${PLATFORM_TOOLS:-v1.57}"
TARGET="${CARGO_TARGET_DIR:-target}"
# Absolute, because cargo-build-sbf runs cargo from the program's own directory.
case "$TARGET" in /*) ;; *) TARGET="$PWD/$TARGET" ;; esac
OUT="$TARGET/mainnet-registry"

echo "== host tests with the mainnet feature =="
cargo test -p ghostlink-registry --features mainnet

echo "== program with and without the mainnet feature =="
for cluster in devnet mainnet-beta; do
  features=()
  [ "$cluster" = devnet ] || features=(--features mainnet)
  CARGO_TARGET_DIR="$OUT/build" cargo-build-sbf --manifest-path programs/registry/Cargo.toml \
    --tools-version "$TOOLS" --arch v3 --sbf-out-dir "$OUT/$cluster" ${features[@]+"${features[@]}"}
done

# Program bytes in which <text> occurs?
names() { LC_ALL=C grep -a -q -F -- "$2" "$OUT/$1/ghostlink_registry.so"; }
names mainnet-beta mainnet-beta || { echo "the mainnet build does not name mainnet-beta" >&2; exit 1; }
if names mainnet-beta devnet; then echo "the mainnet build still names devnet" >&2; exit 1; fi
names devnet devnet || { echo "the default build does not name devnet" >&2; exit 1; }
if names devnet mainnet-beta; then echo "the default build names mainnet-beta" >&2; exit 1; fi
sha256sum "$OUT/mainnet-beta/ghostlink_registry.so"
echo "ok: each registry build names only its own cluster"
