# Login in Noir

The statement of [`circuits/login.circom`](../../circuits/login.circom), written in [Noir](https://noir-lang.org/) so it
can be proved with [ProveKit](https://github.com/worldfnd/provekit). ProveKit makes hash-based WHIR proofs: no BN254
curve and no trusted setup. It is part of [the plan to replace BN254](https://github.com/ghostlink-laboratories/ghostlink/issues/11).

**This is an experiment.** Nobody has reviewed it, nothing in GhostLink uses it, and CI does not run it.

It covers the whole login: registry membership, the app ID and the optional holdings claim. Numbers are still BN254
*field* elements and the hash is still circomlib's Poseidon, so existing identities and app IDs keep their values.

## Run the tests

With `nargo` 1.0.0-beta.26, the version ProveKit pins:

```bash
cd experiments/noir-login
nargo test
```

`make-vectors.mjs` writes `src/vectors.nr` and `Prover.toml` from `packages/common/fixtures/vectors.json`. Run it
again if those values change.

## Measure it

Build `provekit-cli`, then:

```bash
PROVEKIT=/path/to/provekit-cli bash measure.sh
```

Measured on 1 January 2027: ProveKit `88f109d` built with its `release-fast` profile (LTO off), default `zk` witness mode, Intel
i7-13700H, WSL2 with 4 virtual CPUs and 5 GB of memory. Median of 10 runs after one warm-up. Each run starts the program and
loads the key from disk.

| Hash option | Prove, 4 CPUs | Prove, 1 CPU | Verify | Peak memory | Proof | Prover key |
| --- | --- | --- | --- | --- | --- | --- |
| `skyscraper` (default) | 0.16 s | 0.25 s | 0.04 s | 41 MB | about 290 KB | 1.0 MB |
| `sha256` | 0.13 s | 0.17 s | 0.03 s | 41 MB | about 290 KB | 1.0 MB |

ProveKit turns the program into 18,353 constraints. The circom circuit has 30,138.

For comparison, today's Groth16 proof of the same login on the same laptop (snarkjs, Node on Windows, 20 threads) takes
about 0.6 s, or 2.4 s on one thread. Its proof is 256 bytes and its proving key is 13 MB.

## What this does not tell us

- **Browsers and phones.** These are native numbers. WebAssembly will be slower, and we have not measured by how much.
- **On-chain use.** A proof this size does not fit in a Solana transaction, so this helps sign-in, where a server
  checks the proof. `open_session_v2` checks the login proof on-chain and still needs another answer.
- **Security.** We have not reviewed ProveKit, WHIR's parameters or this program.

If you can run it on a phone or in a browser, please post the numbers on
[issue 13](https://github.com/ghostlink-laboratories/ghostlink/issues/13).
