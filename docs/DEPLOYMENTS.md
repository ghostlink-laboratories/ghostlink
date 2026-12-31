# Deployments

A **deployment** is one set of GhostLink programs on one chain: a registry, a census and a Pocket program at three program IDs, built with one pair of verifying keys. Anyone can create their own, free, from this repository: generate three program keypairs, build the programs for them, deploy them with your own wallet and point the SDK, services and bot at the result.

The maintainers run one deployment of this version, a [demo on devnet](#the-public-devnet-demo). There is none on mainnet. A deployment you create is yours: you choose its keys, pay for it, hold its upgrade authority and answer for its security. The development proving keys in this repository come from a single-party setup, so whoever ran it could forge proofs; do not hold real funds in a deployment built with them (see [ceremony](CEREMONY.md) and [mainnet readiness](MAINNET-READINESS.md)).

**Every version with a new pocket account needs new program IDs.** This source reads and writes `PocketV4` accounts only ([ADR 0009](adr/0009-cluster-time-and-owner-actions.md)). There is no migration: a `PocketV3` or older pocket stays with the programs that made it. If you run a deployment with such pockets, do not upgrade its programs to this source, which would lock them. Create a second deployment, keep the old programs and services running, and have each owner sweep their old pocket home with the matching earlier SDK.

The design and the alternatives considered are in [ADR 0007](adr/0007-deployment-manifest.md).

## The public devnet demo

[demo.ghostlink.software](https://demo.ghostlink.software) is a small site with private sign-in, and [id.ghostlink.software](https://id.ghostlink.software) is the identity app it opens. They run this version against our own programs on devnet:

| Program | ID |
| --- | --- |
| registry | `HjrpxXoQzM78y3koBEji5BquUjWSna11zCrS3Q7syk6y` |
| census | `6ztUKGdnDbx28ZJm8dSL1Sv3JU5T1d8ue7QrVMUtefNo` |
| pocket | `D8dubXsuAg5dkgtK5EUFD8gAYWE5WQPwXKFrTsuWPSuk` |

It is there to try, not to build on:

- Use a spare wallet and test tokens. The proving keys are the development keys of this repository, and nothing has been independently audited.
- It can be slow, stop, or be reset to new program IDs without notice. An identity registered there does not move to another deployment.
- Its indexer and relayer are not a public service. For your own site or bot, create your own deployment as described below.

The app at [app.ghostlink.software](https://app.ghostlink.software) is older. It runs the V1 programs listed in [DEVNET.md](DEVNET.md), which this version does not work with.

## The deployment manifest

Every part of GhostLink learns which deployment it belongs to from one small JSON file, the deployment manifest. It holds only public values:

```json
{
  "version": 1,
  "cluster": "devnet",
  "genesisHash": "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  "registryProgram": "<registry program ID>",
  "censusProgram": "<census program ID>",
  "pocketProgram": "<pocket program ID>",
  "verifyingKeys": {
    "login": "<SHA-256 of the login verifying key>",
    "owner": "<SHA-256 of the owner verifying key>"
  }
}
```

| Field | Meaning |
| --- | --- |
| `version` | Always `1`. Unknown fields are refused, so a misspelt field is never silently ignored. |
| `cluster` | `localnet`, `devnet` or `mainnet-beta`. The registry is built with its `mainnet` feature for `mainnet-beta`, so registration messages signed for one cluster never register on another. |
| `genesisHash` | Required on `devnet` and `mainnet-beta`, where it must be that cluster's genesis hash. Optional on `localnet`: omitted, any local validator is accepted; given, only that chain is. |
| `registryProgram`, `censusProgram`, `pocketProgram` | The three program IDs, all different. |
| `verifyingKeys` | `verifyingKeyDigest` (SHA-256 of the canonical, key-sorted JSON) of `circuits/keys/login_vk.json` and `owner_vk.json`: the verifying keys compiled into the programs. Proofs from other proving keys fail on chain. |

`@ghostlink/common` exports the type (`DeploymentManifest`), the validator (`parseDeployment`), the chain check (`assertDeploymentGenesis`) and the built-in deployment (`LOCALNET_DEPLOYMENT`).

### What the manifest binds

- **Addresses.** Pockets, trees, fee vault and fill state are program-derived addresses of the manifest's programs. Clients derive them from the manifest, never from a server's answer.
- **Proofs.** The session authorization context inside every login proof that opens a pocket hashes all three program IDs ([ADR 0003](adr/0003-session-authorization-v2.md)). A proof made for one deployment is refused by every other one, on chain and by `verifyLogin`.
- **Registration.** The registration message a wallet signs names the registry program ID and the registry build's cluster tag.
- **Service state.** Every service's encrypted state scope already records the genesis hash and program IDs; state created for one deployment refuses to start under another.
- **Keys.** `verifyingKeys` ties the manifest to the verifying keys the build embeds. The program build refuses a manifest whose digests differ from this checkout's `circuits/keys`.

### The refusal rule

The built-in program IDs are the committed ones in `programs/*/src/lib.rs`. On devnet they are also the addresses of the **preserved V1 deployment**, whose login proofs and instructions are incompatible with V2. So every part of GhostLink applies one rule:

1. With no manifest, the built-in `localnet` deployment is used. It works on a local validator and refuses the devnet and mainnet genesis hashes.
2. A `devnet` or `mainnet-beta` manifest must name that cluster's genesis hash and three program IDs that are **not** the built-in ones. A manifest naming any built-in ID on a public cluster is refused, naming the field.
3. Before anything is signed or sent, the RPC's actual genesis is checked against the manifest (`assertDeploymentGenesis`): a pinned genesis must match, and a `localnet` manifest refuses public chains.
4. The deploy script refuses the built-in IDs on every cluster: no V2 build can be deployed over them by accident.

## Create a deployment

Build the TypeScript packages once (`pnpm install --frozen-lockfile && pnpm -r build`); the tooling below uses `@ghostlink/common`. Program builds and deployment run on Linux or WSL with the [toolchain in setup](SETUP.md), or in the [development container](../CONTRIBUTING.md#development-container).

**Mainnet needs ceremony keys.** While this checkout holds the development verifying keys, `scripts/deployment.mjs`, `scripts/build-programs.sh` and `scripts/deploy-programs.sh` refuse every `mainnet-beta` manifest: whoever ran the development setup could forge proofs. `circuits/keys/development-keys.json` lists the digests of those keys. Install keys from a public multi-party [ceremony](CEREMONY.md#installing-the-keys) first, then make the manifest. The list only names keys this repository made; a key that is not on it is not thereby proven safe.

### 1. Generate keys and the manifest

```bash
node scripts/deployment.mjs new --cluster devnet \
  --keys ~/ghostlink-keys/my-devnet --out ~/ghostlink-keys/my-devnet/manifest.json
```

This creates `registry.keypair.json`, `census.keypair.json` and `pocket.keypair.json` (mode 600) in the key directory, which must be outside the checkout, and writes the manifest. Rerun with a directory that already holds all three keypairs to reuse them; a directory with only some of them is refused. For `localnet`, omit the genesis hash so the manifest works with any fresh validator, or pin one with `--genesis-hash`. The manifest contains no secrets and can be published; the keypairs must never be committed or shared.

### 2. Build the programs for it

```bash
bash scripts/build-programs.sh --deployment ~/ghostlink-keys/my-devnet/manifest.json
```

This command never edits your checkout. It validates the manifest, checks its verifying-key digests against `circuits/keys`, copies the Rust workspace to `${CARGO_TARGET_DIR:-target}/deployments/<pocket program ID>/src`, writes the three IDs into the five places they are compiled in (each program's `declare_id!` and the registry and census IDs the Pocket program checks), confirms no built-in ID remains in the program sources, builds there and leaves `ghostlink_registry.so`, `ghostlink_census.so` and `ghostlink_pocket.so` in `.../deploy` beside a copy of the manifest. It prints each program's executable hash. The programs are built as sBPF v3, the only version Solana accepts for a deploy or an upgrade since [SIMD-0500](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0500-disable-deployment-of-sbpf-v0-v1-v2.md) (December 2026); this needs Agave 4.3 or later, see [setup](SETUP.md#toolchain). `node scripts/deployment.mjs artifacts <manifest>` prints that directory after checking it was built for exactly that manifest.

The plain `bash scripts/build-programs.sh` still builds the committed IDs, which the repository's fixtures, vectors and LiteSVM tests use. `node scripts/deployment.mjs check` and `packages/common/test/program-ids.test.ts` fail when any committed place disagrees with the built-in deployment.

### 3. Try it on a local validator

A `localnet` manifest runs the whole local journey (register, snapshot, prove, verify, open, fund, fill, sweep) against your program IDs. Every proof is made during the run for those IDs; no committed fixture is involved.

```bash
node scripts/deployment.mjs new --cluster localnet --keys ~/ghostlink-keys/local --out ~/ghostlink-keys/local/manifest.json
bash scripts/build-programs.sh --deployment ~/ghostlink-keys/local/manifest.json
GHOSTLINK_DEPLOYMENT=~/ghostlink-keys/local/manifest.json bash scripts/localnet-e2e.sh
```

### 4. Deploy

```bash
bash scripts/deploy-programs.sh --deployment ~/ghostlink-keys/my-devnet/manifest.json \
  --keys ~/ghostlink-keys/my-devnet --url https://api.devnet.solana.com \
  --payer ~/ghostlink-keys/my-devnet/payer.json --confirm devnet
```

Before sending anything the script refuses a manifest naming any built-in program ID, keypairs that are not the manifest's, a key directory or payer inside the checkout, a payer that is a program key, programs not built for exactly this manifest or not built as sBPF v3, and an RPC whose genesis does not match. On `devnet` and `mainnet-beta` it prints the plan and stops unless `--confirm <cluster>` is given. It then runs `solana program deploy` for each program, checks each deployed program against the local build with `scripts/verify-program.sh`, and creates the registry and census trees (`initialize` is permissionless and records nothing about the caller). The payer becomes the programs' upgrade authority and needs about 2.5 SOL; [what it costs](#what-it-costs) shows why.

On a busy cluster, add `--priority-fee <micro-lamports per compute unit>` so that the many small transactions of a program deployment land before they expire. Every one of them then costs a little more, so start low, for example with `10000`, and look up the going rate at your RPC provider.

**When a deploy stops halfway.** The program's bytes first go into a temporary buffer account, which holds the SOL for storing them. The script keeps the buffer's keypair in your key directory (`<program>.buffer.keypair.json`) and, when a deploy fails, prints the buffer's address and both ways on:

- **Resume:** run the same command again. Only the missing bytes are sent, and programs that already run this build are skipped.
- **Give up and get the SOL back:**

  ```bash
  solana program show --buffers --keypair ~/ghostlink-keys/my-devnet/payer.json --url https://api.devnet.solana.com
  solana program close <buffer address> --keypair ~/ghostlink-keys/my-devnet/payer.json \
    --recipient <payer address> --url https://api.devnet.solana.com
  ```

Close the buffer too if you rebuilt the program and it no longer fits. `solana program close` on a **program** address is different and permanent: that ID can never be used again. Only ever close buffers.

### 5. Configure clients and services

One mechanism everywhere: the path of the manifest file.

| Component | How it takes the deployment |
| --- | --- |
| `@ghostlink/sdk` | `GhostLink.init({ cluster, deployment, ... })` with the parsed manifest. Localnet without `deployment` keeps the built-in one. `createGhostLinkWallet`, `derivePocket`, `fundingOptions`, `recoverPockets` and `prepareFundingTransaction` accept the same manifest. |
| `@ghostlink/verify` | `verifyLogin({ ..., expect: { pocket: { ..., deployment: sessionDeployment(manifest) } } })`. |
| Services (indexer, relayer, solver, Actions, watcher) | `GHOSTLINK_DEPLOYMENT=<manifest.json>` for both `initialize.js` and the service. Each still requires its own approved `*_GENESIS_HASH`, which must suit the manifest. See the [indexer](INDEXER-OPERATIONS.md), [relayer](RELAYER-OPERATIONS.md), [solver](SOLVER-OPERATIONS.md), [Actions](ACTIONS-OPERATIONS.md) and [watcher](WATCHER-OPERATIONS.md) guides. |
| `@ghostlink/bot` | `deployment: botDeployment(manifest, await connection.getGenesisHash())`, with the manifest read from `GHOSTLINK_DEPLOYMENT` (`loadDeploymentConfig()` in `@ghostlink/service-kit` does that). |
| `@ghostlink/service-kit` | Reads `GHOSTLINK_DEPLOYMENT` once, at import; its instruction builders, PDAs and event decoder use the result for the life of the process. |
| Local journey | `GHOSTLINK_DEPLOYMENT=<manifest.json> bash scripts/localnet-e2e.sh` (localnet manifests only). |

To run all five services for a manifest as separate processes, with their state and keys outside the checkout, use `scripts/selfhost.sh`: see [self-hosting](SELF-HOSTING.md). `node scripts/deployment.mjs manifest` prints the built-in localnet deployment as a manifest file for a local validator running the default program build.

### 6. Set the census snapshot fee

Every census snapshot pays a fee, 100,000 lamports at first, into a vault the census program owns ([ADR 0005](adr/0005-census-spam-resistance.md)). The census program's upgrade authority, the payer of step 4 unless you transferred it, can change the fee and withdraw collected fees:

```bash
node scripts/deployment.mjs fee show ~/ghostlink-keys/my-devnet/manifest.json --url https://api.devnet.solana.com
node scripts/deployment.mjs fee set ~/ghostlink-keys/my-devnet/manifest.json 0 --url https://api.devnet.solana.com \
  --authority ~/ghostlink-keys/my-devnet/payer.json --confirm devnet
node scripts/deployment.mjs fee withdraw ~/ghostlink-keys/my-devnet/manifest.json all --to <address> \
  --url https://api.devnet.solana.com --authority ~/ghostlink-keys/my-devnet/payer.json --confirm devnet
```

The tool applies the deploy script's guards: the authority keypair must be outside the checkout and must be the census upgrade authority, the RPC's genesis must match the manifest, and on devnet and mainnet-beta it prints the plan and stops unless `--confirm <cluster>` is given. Withdrawals never take the vault below its rent-exempt minimum. A fee of zero removes the spam cost of snapshots: anyone can then grow the census tree, and every indexer's checkpoint, for network fees alone. Relayers refuse fees above their `RELAYER_MAX_SNAPSHOT_FEE_LAMPORTS` (default 1,000,000). An immutable census keeps its last fee and locks its vault. `bash scripts/test-census-fee.sh` exercises the tool against a local validator.

A malformed manifest, an unreadable path or an empty `GHOSTLINK_DEPLOYMENT` stops the process with the reason. Unset, every component uses the built-in localnet deployment.

## The IDL

An IDL is a JSON file that lists a program's instructions, accounts, events and errors, for tools that generate a client from it. Anchor can store one on chain, but its instructions for that let whoever calls first create the account and become its authority. The GhostLink programs are built without them (`no-idl`, a default feature of each program), so there is no on-chain IDL. Do not trust an IDL account somebody shows you for one of these programs.

Generate the file from the source you built, with the [Anchor CLI](https://www.anchor-lang.com/docs/installation) 0.32:

```bash
cd programs/pocket      # or programs/registry, programs/census
anchor idl build -o ghostlink_pocket.json
```

Its `address` is the program ID in that source. For your own deployment, run it in the copy the build made: `${CARGO_TARGET_DIR:-target}/deployments/<pocket program ID>/src/programs/pocket`. Publish the file together with your manifest. TypeScript apps do not need it: `@ghostlink/sdk` builds every instruction and reads the pocket account.

## What it costs

Test SOL on devnet is free. The figures below are for the programs as they were in December 2026; every change to the programs moves them a little.

**Deploying, once.** Solana keeps a deposit for every account, called rent. It is locked, not spent: `(128 + bytes) × 2,575` lamports on devnet and mainnet-beta in late December 2026, at 1,000,000,000 lamports to the SOL. It was 6,960 for years and may change again. A program is stored in one account of 45 bytes plus the program file, and in a second one of 36 bytes.

| Account | Bytes | Deposit in lamports | SOL |
| --- | --- | --- | --- |
| Registry program | 45 + 160,160 | 160,333 × 2,575 = 412,857,475 | 0.41 |
| Census program | 45 + 238,664 | 238,837 × 2,575 = 615,005,275 | 0.62 |
| Pocket program | 45 + 367,792 | 367,965 × 2,575 = 947,509,875 | 0.95 |
| The three program IDs | 36 each | 3 × 164 × 2,575 = 1,266,900 | 0.001 |
| Registry and census trees | 5,976 each | 2 × 6,104 × 2,575 = 31,435,600 | 0.031 |
| **Total locked** | | **2,008,075,125** | **2.01** |

Transaction fees come on top: the programs are written in pieces of about 1,000 bytes, so about 800 transactions at 5,000 lamports, or 0.004 SOL, plus your priority fee. The census program's settings and fee vault add less than 0.01 SOL. **Have 2.5 SOL ready.** For your own build, add up the sizes with `stat -c '%n %s' "$(node scripts/deployment.mjs artifacts <manifest>)"/*.so`, and ask the cluster for the current deposit with `solana rent <bytes> --url <rpc>`.

**Upgrading, each time.** Only for a version that keeps the pocket account; see the top of this page. The new version is first stored in a buffer as large as the program, so the payer needs the program's deposit again (up to 1 SOL for Pocket) until the upgrade finishes. Then it comes back.

**Running it.**

| What | Who pays | About |
| --- | --- | --- |
| Each new pocket | the relayer, or the user without one | 0.01 SOL locked: (128 + 3,721) × 2,575 = 9,911,175 lamports |
| Each registration | the relayer, or the user without one | 0.0005 SOL locked: (128 + 56) × 2,575 = 473,800 lamports |
| Each census snapshot | the relayer, or the user without one | the snapshot fee, 0.0001 SOL at first, into your fee vault |
| Each transaction | whoever sends it | 5,000 lamports per signature, plus any priority fee |

At those rates 1,000 users with one pocket each lock about 10.4 SOL. Set the relayer's daily budget with that in mind ([relayer operations](RELAYER-OPERATIONS.md#operator-configuration)).

**RPC requests.** The services poll the chain all day, also with no users. With the default 5-second poll an idle indexer makes five calls per poll, and checks the chain's identity before each, so ten requests: 17,280 polls × 10, or about 173,000 a day. For all five services plan for more than half a million a day. These are estimates; measure yours and compare them with your provider's plan before you choose one. A longer `INDEXER_POLL_MS` lowers the number and makes new registrations and snapshots appear later. The public devnet and mainnet RPC servers are not meant for this load.

## What stays your responsibility

- **Keys.** Program keypairs, the payer and the upgrade authority live outside the repository; losing the upgrade authority freezes the programs, leaking it lets someone replace them. Plan its transfer to a multisig, or its removal after an audit, before holding value.
- **Proving keys.** The committed keys come from a development setup, which `mainnet-beta` refuses. A deployment that holds value needs keys from a public multi-party ceremony ([ceremony](CEREMONY.md)), regenerated Rust verifying keys, and a manifest made from them.
- **Publishing the manifest.** Clients trust the manifest they are given. Publish yours where your users can check it (with the deployed programs' executable hashes) and give it to integrators out of band.
- **Verifiable builds.** `scripts/verify-program.sh` compares a deployed program with your local build. For a build third parties can reproduce with `solana-verify`, commit your IDs to a fork (the five places listed by `scripts/program-ids.mjs`) so the source alone produces your binaries; the repository's own tests keep using the built-in IDs.
- **Operations.** Funding service payers, RPC providers, monitoring, backups and incident response for your services; see the operations guides.
- **Testnet.** Only `localnet`, `devnet` and `mainnet-beta` are supported clusters. The built-in deployment's refusal covers the devnet and mainnet genesis hashes.
