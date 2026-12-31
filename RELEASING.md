# Releasing the npm packages

GhostLink publishes seven packages under the `@ghostlink` scope: `common`, `sdk`, `verify`, `prover-wasm`, `react`, `service-kit` and `bot`. They are experimental 0.x releases for local and test networks only; see the README's project status.

Publishing runs only from the manual `release` workflow in GitHub Actions, and only from `main`. It has two jobs:

- **build** installs, builds and tests the workspace, packs every archive and installs the archives into a clean consumer project. It has a read-only token and no npm credential.
- **publish** runs only when dry-run is off. It has the npm identity, so it runs none of our code or dependencies: it downloads the archives, checks that they are exactly the files the build job recorded, by SHA-256, and publishes them in dependency order with [npm provenance](https://docs.npmjs.com/generating-provenance-statements). Versions that already exist on npm are skipped.

## One-time setup (repository owner)

1. **Reserve the scope.** Create the `ghostlink` organization on npm, which is free for public packages ([guide](https://docs.npmjs.com/creating-an-organization)). If the name is taken, choose another scope and rename the packages before the first release.
2. **Restrict the environment to main.** In the repository, open Settings → Environments → `npm` (create it if it does not exist yet). Under "Deployment branches and tags" choose **Selected branches and tags** and add only `main`. Do not leave it on "Protected branches only": if branch protection is ever removed, that setting lets every branch deploy. This rule is what keeps other branches out; the check inside the workflow is only a reminder, because a branch can change its own copy of the file.
3. **Require an approval.** In the same place, add yourself as a required reviewer, so that every publish waits for you.
4. **For the first release only, add a token.** npm can only trust a workflow for a package that already exists, so the first version of each package needs a token. Create a granular access token that can publish in the scope, with the shortest expiry that covers the release ([guide](https://docs.npmjs.com/creating-and-viewing-access-tokens)), and add it to the `npm` environment as the secret `NPM_TOKEN`. Never add it as a repository secret: every workflow could read it there.

### After the first release: trusted publishing, no token

With [trusted publishing](https://docs.npmjs.com/trusted-publishers), npm accepts this workflow by its GitHub identity and gives it a token for one run. No long-lived secret is left to steal or renew. Set it up once for each of the seven packages, on npmjs.com under the package's Settings → Trusted publisher → GitHub Actions:

| Field | Value |
| --- | --- |
| Organization or user | `ghostlink-laboratories` |
| Repository | `ghostlink` |
| Workflow filename | `release.yml` |
| Environment name | `npm` |
| Allowed action | `npm publish` |

Or from a terminal, with npm 11.15 or newer and two-factor authentication on your account:

```bash
for package in common sdk verify prover-wasm react service-kit bot; do
  npm trust github "@ghostlink/$package" --file release.yml --repo ghostlink-laboratories/ghostlink --env npm --allow-publish
done
```

Then switch in this order, so that you always have a way to publish:

1. Delete the `NPM_TOKEN` secret from the environment, but do not revoke the token yet. The workflow needs no change: without the secret it uses the trusted identity.
2. Make the next release. This is the first real test of the new way, because a dry run does not reach the publish job.
3. When it has worked, revoke the token on npm and set each package's publishing access to "Require two-factor authentication and disallow tokens".

If you must go back to a token, allow tokens again on the packages and repeat step 4 above.

## Each release

1. Bump the versions of the packages you are releasing, keeping their internal dependencies consistent. Move the "Unreleased" entries in [CHANGELOG.md](CHANGELOG.md) under the new version. Merge the change through a pull request.
2. Open Actions → `release` → Run workflow on `main`, with **dry_run** checked ([guide](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-workflow-runs/manually-running-a-workflow)). It runs every check and `npm publish --dry-run` for each archive, and prints the digests.
3. Run it again with dry-run unchecked, and approve the `publish` job.
4. Tag the release commit (`vX.Y.Z`) and write release notes. Include the [note about known advisories](#known-advisories-in-an-outside-install) while it applies.

npm never allows a version number to be reused, even after unpublishing, so read the dry-run output before publishing. If a publish stops halfway, run the workflow again: it skips the packages that are already there.

## Known advisories in an outside install

Someone who installs our packages and runs `npm audit` sees advisories that this repository does not have. We override a package deep in the tree in our own `package.json`, but npm, pnpm and Yarn apply overrides only from the project being installed. **Our override does not reach the people who install our packages.**

| Installed package | Reports | Through | Override that clears it |
| --- | --- | --- | --- |
| `bot`, `service-kit` | 4 moderate | `@solana/web3.js` 1.x → `jayson` 4 → `uuid` 8, `stream-json` 1 | `jayson` 5.0.0 below `@solana/web3.js` |

No 1.x release of `@solana/web3.js` fixes this (checked on 2026-12-28 with 1.99.0). Until one does, tell users to add this to the `package.json` of their own project:

```json
{
  "overrides": {
    "@solana/web3.js": { "jayson": "5.0.0" }
  }
}
```

That is the npm form. For pnpm:

```json
{
  "pnpm": {
    "overrides": { "@solana/web3.js>jayson": "5.0.0" }
  }
}
```

With it `npm audit` reports nothing for our packages' dependencies. Before each release, check whether it is still needed:

```bash
npm view @solana/web3.js@1 version dependencies.jayson
```

## Known advisories in Cargo.lock

A scan of `Cargo.lock` reports three advisories: `ed25519-dalek` 1.0.1, and through it `curve25519-dalek` 3.2.0 and `rand` 0.7.3. They come from `agave-precompiles`, which LiteSVM needs and which pins that exact version, also in its newest release (checked on 2026-12-31 with 4.5.2 and 5.0.0-beta.0). Only the integration tests in `programs/itests` use it, with throwaway keys. No program, package or service contains it. To check that this is still so:

```bash
cargo tree --locked --workspace -e no-dev -i ed25519-dalek@1.0.1   # "nothing to print"
```

## GitHub release and proving files

Each tagged release carries the package archives (`pnpm pack:bot` writes them and `SHA256SUMS` to `artifacts/sdk/`). A release that changes the verifying keys also carries the development proving files that match them: `login.wasm`, `login_dev.zkey`, `owner.wasm` and `owner_dev.zkey`. Other releases keep using the files of the release the pins name. `circuits/keys/proving-artifacts.json` pins their release, sizes and SHA-256 digests, and `node scripts/proving-artifacts.mjs fetch` downloads and checks them.

When the verifying keys change (a new development setup or a ceremony), the proving files change with them. In the same pull request, update the pins to the new files and the release that will carry them, then attach the files to that release:

```bash
node scripts/proving-artifacts.mjs verify   # the local files match the pins
gh release create vX.Y.Z --prerelease --title "vX.Y.Z" --notes-file <notes> \
  circuits/build/login_js/login.wasm circuits/build/login_dev.zkey \
  circuits/build/owner_js/owner.wasm circuits/build/owner_dev.zkey artifacts/sdk/*.tgz artifacts/sdk/SHA256SUMS
```

Proving keys are public data, but development keys are single-party: say so in the release notes.
