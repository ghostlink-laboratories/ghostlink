#!/usr/bin/env bash
# Installs the exact Solana tools this repository builds with, and nothing
# else: CI and the development container both use it. Linux x86-64 only.
#
#   bash scripts/install-solana-tools.sh <directory> [agave] [platform-tools] [circom]
#
# Without names it installs agave and platform-tools.
#   agave           solana, solana-keygen, solana-test-validator and
#                   cargo-build-sbf, in <directory>/solana-release/bin
#   platform-tools  the compiler cargo-build-sbf uses, in the place where it
#                   looks before downloading its own copy (~/.cache/solana)
#   circom          the circuit compiler, in <directory>/bin
#
# Every download is checked against the SHA-256 below before it is unpacked,
# and a part that is already there is left alone. To raise a version, change
# the version and its digest together (GitHub shows the digest of each release
# file), and scripts/build-programs.sh for platform-tools.
set -euo pipefail

# 4.4 is the last Agave line whose release includes cargo-build-sbf.
AGAVE_VERSION=v4.4.2
AGAVE_SHA256=165d29fa81f8a0bce57c647124e38b3e0f1a03fedbb29c2d197df1a780467b1b
PLATFORM_TOOLS_VERSION=v1.57
PLATFORM_TOOLS_SHA256=b0f7af104adf726fff2a6a09ea2eb2f2d2965c92295f4d7388c08d140e0c2b00
CIRCOM_VERSION=v2.2.3
CIRCOM_SHA256=85342c7ff332d948df7c0c50ecf201e6129349aef550ce873f3c811b79fe53a3
GITHUB="${GHOSTLINK_TOOLS_MIRROR:-https://github.com}" # the checksums apply to a mirror too

[ "$#" -ge 1 ] && [ -n "$1" ] || { sed -n '5,12s/^# \{0,1\}//p' "$0" >&2; exit 2; }
if [ "$(uname -s)-$(uname -m)" != Linux-x86_64 ]; then
  echo "these builds are for Linux x86-64, not $(uname -s) $(uname -m); use the development container (CONTRIBUTING.md)" >&2
  exit 2
fi
mkdir -p "$1"
DIR="$(cd "$1" && pwd)"
shift
[ "$#" -gt 0 ] || set -- agave platform-tools
for part in "$@"; do
  case "$part" in agave|platform-tools|circom) ;; *) echo "unknown tool $part" >&2; exit 2 ;; esac
done

WORK="$(mktemp -d "$DIR/.download.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# Downloads a release file to $WORK and stops unless it has the expected digest.
fetch() {
  local path="$1" digest="$2" file="$WORK/$3"
  curl --fail --silent --show-error --location --retry 3 "$GITHUB/$path" --output "$file"
  echo "$digest  $file" | sha256sum --check --strict >/dev/null || { echo "$GITHUB/$path does not match the SHA-256 in $0; not installing it" >&2; exit 1; }
}

for part in "$@"; do
  case "$part" in
    agave)
      [ -d "$DIR/solana-release" ] && { echo "agave: already in $DIR/solana-release"; continue; }
      fetch "anza-xyz/agave/releases/download/$AGAVE_VERSION/solana-release-x86_64-unknown-linux-gnu.tar.bz2" "$AGAVE_SHA256" agave.tar.bz2
      mkdir "$WORK/agave"
      tar -xjf "$WORK/agave.tar.bz2" -C "$WORK/agave"
      mv "$WORK/agave/solana-release" "$DIR/solana-release"
      echo "agave: $AGAVE_VERSION in $DIR/solana-release/bin"
      ;;
    platform-tools)
      cache="$HOME/.cache/solana/$PLATFORM_TOOLS_VERSION"
      [ -d "$cache/platform-tools" ] && { echo "platform-tools: already in $cache"; continue; }
      fetch "anza-xyz/platform-tools/releases/download/$PLATFORM_TOOLS_VERSION/platform-tools-linux-x86_64.tar.bz2" "$PLATFORM_TOOLS_SHA256" platform-tools.tar.bz2
      mkdir -p "$cache" "$WORK/platform-tools"
      tar -xjf "$WORK/platform-tools.tar.bz2" -C "$WORK/platform-tools"
      mv "$WORK/platform-tools" "$cache/platform-tools"
      echo "platform-tools: $PLATFORM_TOOLS_VERSION in $cache"
      ;;
    circom)
      [ -f "$DIR/bin/circom" ] && { echo "circom: already in $DIR/bin"; continue; }
      fetch "iden3/circom/releases/download/$CIRCOM_VERSION/circom-linux-amd64" "$CIRCOM_SHA256" circom
      mkdir -p "$DIR/bin"
      chmod 755 "$WORK/circom"
      mv "$WORK/circom" "$DIR/bin/circom"
      echo "circom: $CIRCOM_VERSION in $DIR/bin"
      ;;
  esac
done
