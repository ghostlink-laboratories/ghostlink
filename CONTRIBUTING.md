# Contributing to GhostLink

Thanks for helping build GhostLink. The project is early, so now is a good time to shape it. Bug reports, tests, docs, examples and integrations are all welcome.

## Ways to help

- **Try the [quickstart](README.md#quickstart)** and open an issue for anything confusing. Fresh eyes find real problems.
- **Pick up an issue** labelled [`good first issue`](https://github.com/ghostlink-laboratories/ghostlink/labels/good%20first%20issue) or [`help wanted`](https://github.com/ghostlink-laboratories/ghostlink/labels/help%20wanted).
- **Add tests.** Regression tests for authorization, funds and persistence are the most valuable.
- **Improve the developer experience**: error messages, examples, typed APIs, docs.
- **Build integrations.** Wanted: language clients (Python, Rust, Go), DEX route adapters, Token-2022 extension support and wallet integrations. Open a [feature request](https://github.com/ghostlink-laboratories/ghostlink/issues/new?template=feature_request.yml) first so we can agree on the design.

## Set up your machine

| Area | You need |
| --- | --- |
| TypeScript packages and services | Node 22.16 or newer, or Node 24 (see `.nvmrc`), and pnpm 10.33.2. `corepack enable` picks up the pinned version; on Windows, if it fails with `EPERM`, run it once in an administrator terminal or use `npm install -g pnpm@10.33.2` |
| Solana programs | Linux, WSL or the [development container](#development-container), Rust 1.97.1 (pinned in `rust-toolchain.toml`), Agave/Solana CLI 4.4.x, SBF platform tools v1.57 |
| Circuits | circom 2.2.3 and the TypeScript setup above |

```bash
git clone https://github.com/ghostlink-laboratories/ghostlink.git
cd ghostlink
corepack enable
pnpm install --frozen-lockfile
pnpm -r build
pnpm -r typecheck
pnpm -r test
```

Programs, under Linux or WSL:

```bash
bash scripts/build-programs.sh   # registry, census, pocket and the test CPI caller
bash scripts/test-programs.sh    # Rust unit tests, vectors, proof checks, LiteSVM flows
```

The committed fixture proofs and verifying keys in `circuits/keys/` are enough for the test suite to pass. Without circuit artifacts in `circuits/build`, the tests that generate new proofs are skipped (`node scripts/proving-artifacts.mjs fetch` downloads them), and the service shutdown tests run only on Linux and macOS; CI runs them all. You never need to regenerate proving keys for a normal change. During `pnpm install`, the "Ignored build scripts" notice is expected: those optional native builds are not needed. The [setup guide](docs/SETUP.md) covers fresh circuit builds and the full local-validator end-to-end run (`bash scripts/localnet-e2e.sh`).

Install `node_modules` separately on each operating system. Copying it between Windows and Linux breaks platform-specific dependencies.

### Development container

The programs build only on Linux. On Windows or a Mac, the quickest way is the container in `.devcontainer/`: it has Node, pnpm, Rust, Agave and the platform tools at the versions CI uses, and it checks the same SHA-256 digests.

- **On your machine:** install Docker and the [Dev Containers](https://code.visualstudio.com/docs/devcontainers/containers) extension for VS Code, then run "Dev Containers: Clone Repository in Container Volume" and give it `https://github.com/ghostlink-laboratories/ghostlink`. A volume keeps the files on a Linux disk; a folder opened from Windows works too, but builds are much slower.
- **In the browser:** Code → Codespaces → Create codespace. GitHub gives personal accounts a monthly free allowance; choose a machine with at least 8 GB of memory.

The first start downloads about 1 GB and builds the TypeScript packages. The Solana tools exist only for x86-64, so on a Mac with an Apple chip the container runs under emulation: it works, but slowly. For circuit work, add circom afterwards with `bash scripts/install-solana-tools.sh ~/.local/share/ghostlink-tools circom`.

## Which checks to run

| You changed | Run at least |
| --- | --- |
| `packages/*` | `pnpm --filter <package> test`, then the full TypeScript gates above; `pnpm test:package` if exports or packaging changed |
| `services/*` | `pnpm --filter <service> test`, then the full TypeScript gates |
| `programs/*` | `bash scripts/build-programs.sh && bash scripts/test-programs.sh`. The `localnet` checks run the whole product on a local validator for you; [docs/SETUP.md](docs/SETUP.md) says how to do that yourself |
| `circuits/*` | The fresh proving setup in [docs/SETUP.md](docs/SETUP.md). Proving keys, fixtures and Rust verifying keys must change together |
| `packages/common/src` encodings | `pnpm test:vectors`. A changed `fixtures/vectors.json` is a protocol change: say so in the PR |
| `examples/*` | `pnpm --filter "./examples/**" test` |
| `scripts/*` | `pnpm --filter @ghostlink/common build && pnpm test:scripts`, on Linux or WSL: several of these tests are skipped on Windows |

CI runs all of this on every pull request: TypeScript build, typecheck, tests, script tests and installed-package tests, plus circuits and Rust/SBF/LiteSVM jobs, a run of the self-hosted stack, and a [check of the file types](#files-ci-refuses).

Known advisories in our dependencies are checked apart from that, by the `dependency-audit` workflow: every day, and on pull requests that change `pnpm-lock.yaml`. A new advisory never turns an unrelated pull request red. If it is red on yours, look whether your change brought the package in; if not, say so in the pull request and carry on.

## Pull requests

1. Branch from `main`: `feat/<area>-<short-name>` or `fix/<area>-<short-name>`.
2. Keep each pull request to one logical change. Write [Conventional Commit](https://www.conventionalcommits.org/en/v1.0.0/) messages (`feat:`, `fix:`, `docs:`, `test:`, `chore:`) in the imperative mood.
3. Open the pull request with the template. Start with one plain-language paragraph, then **What changed**, **How it was tested** and **Risks**.
4. Add a regression test for anything that could move funds, weaken authorization or lose persisted state.

**"Closed" can mean your work is in.** Your commits often reach `main` through a maintainer's pull request, with you as the author. GitHub then shows yours as closed, not merged, so we add the label [`landed`](https://github.com/ghostlink-laboratories/ghostlink/pulls?q=label%3Alanded) and link the commits.

Changes to authorization rules, account layouts, proof public inputs or the trust model need a short decision record in [`docs/adr/`](docs/adr/). Read the [threat model](docs/THREAT-MODEL.md) first. A maintainer can help you write it.

### Files CI refuses

The `source-scope` check stops files that must never be published here. It looks at **every commit** in your branch, because the whole history is public once it is merged. These are refused anywhere in the repository:

- **Secrets and state:** `.env` and `.env.*` (also `.env.example`; name an example `something.env.example` instead), `.key`, `.pem`, `.p12`, `.pfx`, `.enc`, `*.keypair.json`, `.sqlite` and `.db` files.
- **Proving files:** `.zkey` and `.ptau`. They are published as release assets.
- **Images, fonts, styles and pages:** `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.svg`, `.mp4`, `.woff`, `.woff2`, `.ttf`, `.otf`, `.css` and `.html`. Only the four reviewed screenshots in `docs/media/screenshots/` are allowed. Write styles inline in an example, and describe a picture in words.
- **Files of private tools and products:** `apps/`, `docs/design/`, `docs/AUDIT-*`, `docs/build-plan.md`, `bug-knowledge/`, `.githooks/`, the settings folders of AI assistants (`.claude/`, `.codex/`, `.cursor/`, `.continue/`, `.gemini/`) and their instruction files, such as `AGENTS.md` and `CLAUDE.md`.

Run the check before you push:

```bash
bash scripts/check-source-scope.sh
```

It names each file and the commit that added it. **Deleting the file in a new commit does not help**: the old commit still holds it. Take it out of the commit that added it. The simplest way is to make one new commit from your branch:

```bash
git fetch origin                                  # or the name of the remote that points to this repository
git reset --soft "$(git merge-base HEAD origin/main)"   # keeps your work, drops your commits
git restore --staged path/to/the-file             # leave the refused file out
git commit -m "feat: what your change does"
bash scripts/check-source-scope.sh
git push --force-with-lease
```

To keep your separate commits, use `git rebase --interactive origin/main`, mark the commit that added the file with `edit`, run `git rm --cached path/to/the-file && git commit --amend --no-edit && git rebase --continue`, and push the same way. If the file held a secret, replace the secret: treat it as known from the moment you pushed it.

If you need one of these file types for a good reason, ask in an issue first.

## Ground rules

- **Never commit secrets**: keypairs, identity secrets, seed phrases, API keys, private RPC URLs, `.env` files, databases or proving keys. Test fixtures in `circuits/keys/` are public data.
- Do not regenerate production keys, deploy programs or publish packages as part of a routine change.
- Report vulnerabilities privately. See [SECURITY.md](SECURITY.md), not the issue tracker.
- Do not claim more than the evidence shows. A passing test does not prove the absence of vulnerabilities.
- This repository covers the protocol, SDKs, circuits, reference services and technical docs. The hosted GhostLink application, editable designs and brand assets are not part of it. The four documentation screenshots in `docs/media/screenshots/` have [their own terms](docs/media/screenshots/LICENSE.md). Don't add other product captures or brand assets.
- Follow the [code of conduct](CODE_OF_CONDUCT.md).

## Asking questions

- **How do I…, is this a good idea, what are you building:** [GitHub Discussions](https://github.com/ghostlink-laboratories/ghostlink/discussions).
- **Something is broken, or a doc is wrong:** [an issue](https://github.com/ghostlink-laboratories/ghostlink/issues/new/choose).
- **A vulnerability:** privately, as in [SECURITY.md](SECURITY.md).

There is no support contract and no private support channel. No maintainer will ever ask you for a seed phrase, a private key or a payment.

## How the project is run

GhostLink is run by its maintainers, the owners of the [ghostlink-laboratories](https://github.com/ghostlink-laboratories) account, who review and merge pull requests and make releases. Anyone can propose a change. Small decisions are made in the pull request. Decisions about authorization, account layouts, proofs, the trust model or public APIs are written down in [`docs/adr/`](docs/adr/) with the alternatives, so that anyone can see why and argue for something else later. A maintainer decides when people disagree, and gives the reason in public. Regular contributors can be asked to become maintainers.

We aim for a first answer to issues and pull requests within a week, and within three working days for security reports. The project is small, so sometimes it takes longer; a friendly reminder after a week is welcome.

## License

By contributing, you agree that your contribution is licensed under the repository's [Apache-2.0 license](LICENSE).
