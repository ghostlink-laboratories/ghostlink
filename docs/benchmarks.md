# Benchmarks

Measured on the dev machine (Windows 11, WSL2 for chain-side work) during
the first build in October 2026. One phone has been measured so
far: a mid-range Android and an iPhone still need measuring before any mainnet claim.

## Proving (snarkjs, dev zkeys)

| Circuit | Constraints | This machine | Target |
| --- | --- | --- | --- |
| `login` | 30,138 | ~1.7 s (Node 22) · **2.41 s in-browser** (Chromium, 20 cores, avg of 3) | 1–2 s laptop, 2–5 s phone |
| `owner` | 15,248 | ~0.9 s (Node 22) | — |

Phone proving: **1.83 s** on a Samsung Galaxy S24 in Brave (2 January 2027, median of 5,
[ghostlink.software/speed](https://ghostlink.software/speed)). Benchmark `@ghostlink/prover-wasm` in
your own browser integration on a mid-range Android and an iPhone, and
record the numbers with the device names. The private benchmark UI is
not distributed in this technology repository.
rapidsnark-wasm is the planned fallback if a phone exceeds 5 s.

A hash-based WHIR proof of the same login, which would replace this one, takes
about 0.15 s natively and 0.6 s in Chrome on the same laptop, 0.95 s on the same Galaxy S24, and is about 290 KB.
It is an experiment:
see [`experiments/noir-login`](../experiments/noir-login/README.md).

## On-chain

| Operation | Budget requested | Notes |
| --- | --- | --- |
| `open_session_v2` | 400,000 CU | Groth16 verify (~80–110k per groth16-solana's own benches) + Poseidon re-derivations + account init |
| `fill_begin` / `fill_end` | default (200k tx) | whole happy-path fill tx fits the default budget in the e2e |
| registry `register` | default | 26 Poseidon syscalls for the append + base58 message rebuild |

## End-to-end (localnet, real validator)

`scripts/localnet-e2e.sh`: register → snapshot → prove → verify →
open_session_v2 → Blink deposit → solver fill → owner-proof sweep, all
passing in roughly a minute including validator boot.
