#!/usr/bin/env bash
# Deploys registry, census and pocket for a deployment manifest with the
# operator's own keys, checks that each deployed program is exactly the
# local build, then creates the registry and census trees. See
# docs/DEPLOYMENTS.md; nothing here is run by CI or by the maintainers.
#
#   bash scripts/deploy-programs.sh --deployment <manifest.json> --keys <dir> \
#     --url <rpc> --payer <keypair.json> [--confirm <cluster>] \
#     [--priority-fee <micro-lamports per compute unit>]
#
# Refuses, before sending anything:
# - a manifest naming any built-in program ID: those addresses are the
#   preserved V1 deployment on devnet, and no V2 build may replace them;
# - program keypairs in <dir> that are not the manifest's, a <dir> or payer
#   inside this checkout, or a payer that is one of the program keys;
# - a mainnet-beta deployment with development verifying keys
#   (docs/CEREMONY.md);
# - programs not built for exactly this manifest
#   (scripts/build-programs.sh --deployment <manifest.json>), or built in an
#   sBPF version that Solana no longer accepts;
# - an RPC whose genesis is not the manifest's cluster and genesis;
# - on devnet or mainnet-beta, a run without --confirm <cluster>.
#
# The payer pays for the deployment and becomes each program's upgrade
# authority. Deploying to an existing program ID upgrades it, which only its
# upgrade authority can do.
#
# --priority-fee helps transactions land on a busy cluster: it is added to
# every program deployment transaction. The program bytes first go into a
# temporary buffer account that holds about as much SOL as the finished
# program. If a deploy stops halfway, the script prints the buffer's address,
# how to resume and how to get the SOL back; the buffer keypairs stay in <dir>
# for that. A rerun skips programs that are already deployed from this build.
set -euo pipefail

usage() {
  echo "usage: scripts/deploy-programs.sh --deployment <manifest.json> --keys <dir> --url <rpc> --payer <keypair.json> [--confirm <cluster>] [--priority-fee <micro-lamports>]" >&2
  exit 2
}
MANIFEST="" KEYS="" URL="" PAYER="" CONFIRM="" PRIORITY_FEE=""
while [ "$#" -gt 0 ]; do
  [ "$#" -ge 2 ] || usage
  case "$1" in
    --deployment) MANIFEST="$(realpath "$2")" ;;
    --keys) KEYS="$(realpath "$2")" ;;
    --url) URL="$2" ;;
    --payer) PAYER="$(realpath "$2")" ;;
    --confirm) CONFIRM="$2" ;;
    --priority-fee) PRIORITY_FEE="$2"; [ -n "$2" ] || usage ;;
    *) usage ;;
  esac
  shift 2
done
[ -n "$MANIFEST" ] && [ -n "$KEYS" ] && [ -n "$URL" ] && [ -n "$PAYER" ] || usage
# At most 10,000,000: a typing slip should not turn into a large fee.
if [ -n "$PRIORITY_FEE" ] && { ! [[ "$PRIORITY_FEE" =~ ^[1-9][0-9]{0,7}$ ]] || [ "$PRIORITY_FEE" -gt 10000000 ]; }; then
  echo "--priority-fee is a whole number of micro-lamports per compute unit, from 1 to 10000000" >&2
  exit 2
fi
cd "$(dirname "$0")/.."

PLAN="$(node scripts/deployment.mjs deploy-check "$MANIFEST" --keys "$KEYS" --url "$URL" --payer "$PAYER")"
field() { sed -n "s/^$1 //p" <<< "$PLAN"; }
CLUSTER="$(field cluster)"
PROGRAMS="$(field programs)"
echo "== deployment plan =="
echo "$PLAN"
[ -z "$PRIORITY_FEE" ] || echo "priority-fee $PRIORITY_FEE micro-lamports per compute unit"
if [ "$CLUSTER" != localnet ] && [ "$CONFIRM" != "$CLUSTER" ]; then
  echo "This deploys to $CLUSTER with real fees. Review the plan above, then re-run with --confirm $CLUSTER." >&2
  exit 1
fi

FEE_ARGS=()
[ -z "$PRIORITY_FEE" ] || FEE_ARGS=(--with-compute-unit-price "$PRIORITY_FEE")
# For printed commands: an RPC URL with a path, query or login may hold an API key.
SHOWN_URL="$URL"
[[ "$URL" =~ ^https?://[^/?#@]+/?$ ]] || SHOWN_URL="<your RPC URL>"

# Says where the SOL of an unfinished deploy is, and exactly how to use or recover it.
explain_failure() {
  local program="$1" buffer="$2" buffer_key="$3"
  cat >&2 <<MESSAGE

Deploying $program did not finish. Its program bytes, and the SOL that pays for
storing them, may still be in this buffer account:

  $buffer   (keypair: $buffer_key)

To resume, run the same command again: it sends only the missing bytes. If
transactions expired, use a higher --priority-fee. To see the buffers you own:

  solana program show --buffers --keypair "$PAYER" --url "$SHOWN_URL"

To give up on it, or if a rebuilt program no longer fits it, close the buffer.
Its SOL goes back to the payer:

  solana program close $buffer --keypair "$PAYER" --recipient $(field payer) --url "$SHOWN_URL"
MESSAGE
}

for program in registry census pocket; do
  so="$PROGRAMS/ghostlink_$program.so" id="$(field "$program")"
  if bash scripts/verify-program.sh "$so" "$id" "$URL" >/dev/null 2>&1; then
    echo "== $program: $id already runs this build; skipping =="
    continue
  fi
  echo "== deploying $program =="
  # A known buffer keypair beside the program keypairs, so an interrupted deploy can always be resumed or refunded.
  buffer_key="$KEYS/$program.buffer.keypair.json"
  [ -f "$buffer_key" ] || (umask 077 && solana-keygen new --no-bip39-passphrase --silent --outfile "$buffer_key" >/dev/null)
  buffer="$(solana-keygen pubkey "$buffer_key")"
  if ! solana program deploy --url "$URL" --keypair "$PAYER" ${FEE_ARGS[@]+"${FEE_ARGS[@]}"} --buffer "$buffer_key" \
    --program-id "$KEYS/$program.keypair.json" "$so"; then
    explain_failure "$program" "$buffer" "$buffer_key"
    exit 1
  fi
  bash scripts/verify-program.sh "$so" "$id" "$URL"
done

echo "== creating trees =="
node scripts/deployment.mjs initialize "$MANIFEST" --url "$URL" --payer "$PAYER"
echo "Deployed. Configure clients and services with GHOSTLINK_DEPLOYMENT=$MANIFEST (docs/DEPLOYMENTS.md)."
