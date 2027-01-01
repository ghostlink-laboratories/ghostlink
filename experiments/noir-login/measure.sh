#!/usr/bin/env bash
# Times ProveKit on this program. Usage: PROVEKIT=/path/to/provekit-cli bash measure.sh [runs]
# Also checks that a valid proof passes, and that a false statement and a changed proof are refused.
set -euo pipefail
cd "$(dirname "$0")"
: "${PROVEKIT:?set PROVEKIT to the provekit-cli binary}"
RUNS="${1:-10}"
OUT="$(mktemp -d)"; trap 'rm -rf "$OUT"' EXIT
export RUST_LOG=warn

# Runs a command RUNS times after one warm-up: median seconds and highest memory. Stops if any run fails.
timed() {
  local name="$1"; shift
  : > "$OUT/times"
  for run in $(seq 0 "$RUNS"); do
    /usr/bin/time -f '%e %M' -o "$OUT/one" "$@" > "$OUT/log" 2>&1 || { cat "$OUT/log" >&2; exit 1; }
    [ "$run" = 0 ] || cat "$OUT/one" >> "$OUT/times"
  done
  sort -n "$OUT/times" | awk -v name="$name" '{ t[NR] = $1; if ($2 > m) m = $2 }
    END { printf "  %-7s median %s s (%s to %s), peak memory %.0f MB\n", name, t[int((NR + 1) / 2)], t[1], t[NR], m / 1024 }'
}
refused() { if "$@" > /dev/null 2>&1; then echo "  ACCEPTED: $*" >&2; exit 1; fi; }

sed -E 's/^app_id = .*/app_id = "1"/' Prover.toml > "$OUT/false.toml"
for hash in skyscraper sha256; do
  echo "$hash"
  "$PROVEKIT" prepare . --hash "$hash" --pkp "$OUT/$hash.pkp" --pkv "$OUT/$hash.pkv" > "$OUT/log" 2>&1 || { cat "$OUT/log" >&2; exit 1; }
  timed prove "$PROVEKIT" prove --prover "$OUT/$hash.pkp" --input Prover.toml --out "$OUT/proof.np"
  timed verify "$PROVEKIT" verify --verifier "$OUT/$hash.pkv" --proof "$OUT/proof.np"
  echo "  proof $(stat -c %s "$OUT/proof.np") bytes, prover key $(stat -c %s "$OUT/$hash.pkp"), verifier key $(stat -c %s "$OUT/$hash.pkv")"
  refused "$PROVEKIT" prove --prover "$OUT/$hash.pkp" --input "$OUT/false.toml" --out "$OUT/false.np"
  printf '\x5a\xa5\x5a' | dd of="$OUT/proof.np" bs=1 seek=$(($(stat -c %s "$OUT/proof.np") / 2)) conv=notrunc 2> /dev/null
  refused "$PROVEKIT" verify --verifier "$OUT/$hash.pkv" --proof "$OUT/proof.np"
  echo "  false statement and changed proof: both refused"
done
