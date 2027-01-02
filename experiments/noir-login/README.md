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

## In a browser

The same proof in headless Chrome 159 on the same laptop, with ProveKit compiled to WebAssembly and Noir's own package
working out the witness. Median of 6 runs, from key and inputs in memory to a finished proof.

| | 4 threads | 1 thread |
| --- | --- | --- |
| WHIR, `sha256`, sped up (below) | 0.27 s | 0.37 s |
| WHIR, `sha256` | 0.58 s | 0.69 s |
| WHIR, `skyscraper` | 0.62 s | 0.81 s |
| Groth16 today, snarkjs | 0.57 s (uses all 20 threads) | 2.43 s |

Most of the first version's time was not the proof: loading the key took 0.25 s, working out the witness 0.22 s and proving
only 0.10 s. Three changes in `browser.js` halved the total, with ProveKit itself unchanged:

- **The key is packed with zstd instead of xz.** ProveKit's reader takes both, and zstd unpacks much faster. The file grows
  from 1.0 MB to 1.2 MB. [`repack-key.mjs`](repack-key.mjs) converts it and checks that the contents are identical.
- **The circuit is read out of the key once**, not on every login. It is the same each time. The first run still pays for it
  and takes about 0.6 s.
- **The witness is used directly.** `noir_js` compresses it, and the prover's input needs it unpacked again.

A prover can make only one proof, so the key has to be loaded again for each login. Loading it ahead of time, for example
while the wallet window is open, would leave about 0.20 s of waiting (measured on the same laptop, 4 threads). `browser.js`
does not do that yet.

We have not tried to speed up the Groth16 side, so this compares a tuned WHIR prover with the way the SDK proves today.

The first login also downloads about 10.5 MB of WebAssembly before compression, plus the key; today it downloads about 16 MB.

The WebAssembly was not run through `wasm-opt`.

## Try it on your phone

Open [ghostlink.software/speed](https://ghostlink.software/speed) and press **Start the test**. It makes the `sha256`
proof five times with made-up inputs and shows the middle time, then can do the same for today's Groth16 proof. It needs
no wallet and sends nothing back. Please post what you get, with your phone's model, on
[issue 13](https://github.com/ghostlink-laboratories/ghostlink/issues/13).

[`browser.js`](browser.js) is the script behind that page. It uses up to 4 threads and caps the WebAssembly memory at
512 MB, because phones may refuse ProveKit's default of 4 GB. To host it yourself, serve it from a page with the headers
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`.

### Results so far

| Phone | Browser | New proof (WHIR) | Today's proof (Groth16) | Date |
| --- | --- | --- | --- | --- |
| Samsung Galaxy S24 | Brave (Chrome 159), 4 threads | 0.95 s | 1.83 s | 2 January 2027 |

These S24 times are from before the speed-up above. The first WHIR run took 1.14 s. Of the 0.95 s, loading the key took 0.41 s, working out the witness 0.34 s
and proving 0.20 s. Checking the proof took 0.08 s. Its battery was at 16%, which may have slowed it down.

## What this does not tell us

- **Other phones.** One recent high-end Android is not enough. We still need an iPhone and a cheaper or older Android.
- **On-chain use.** A proof this size does not fit in a Solana transaction, so this helps sign-in, where a server
  checks the proof. `open_session_v2` checks the login proof on-chain and still needs another answer.
- **Security.** We have not reviewed ProveKit, WHIR's parameters or this program.
