# Security policy

GhostLink is experimental software for local development and test networks. Its development proving keys come from a single-party setup, the code has not had an independent security audit, and nothing here is approved for real funds. Read the [threat model](docs/THREAT-MODEL.md) for the known limitations before you report.

**Known issue: BN254.** All proofs use Groth16 over BN254, which the Ethereum Foundation [advises treating as insecure](https://blog.ethereum.org/en/2026/12/06/bn254-security-warning). A break would let an attacker forge login and owner proofs. Use test wallets and test tokens only. The replacement is discussed in the open in [issue 11](https://github.com/ghostlink-laboratories/ghostlink/issues/11), so you do not need to report this privately. Do report privately any way to forge a proof against this code.

## Reporting a vulnerability

Report vulnerabilities privately. Never use a public issue, pull request or discussion.

1. Use [private vulnerability reporting](https://github.com/ghostlink-laboratories/ghostlink/security/advisories/new): Security tab → "Report a vulnerability". Only the maintainers can read it, and you can discuss the fix there.
2. If that page does not work for you, open an issue titled **"Private security contact request"** with no details, and a maintainer will arrange a private channel.

Include the affected revision, the component, expected and observed behaviour, and a minimal reproduction on a local validator with disposable keys. Never include live secrets. Do not test against other people's deployments, pockets or funds.

## Scope

- The `main` branch: programs, circuits, SDKs, verifier, reference services and scripts. Report against the latest commit.
- The public devnet demo at demo.ghostlink.software and id.ghostlink.software, which runs this version ([what it is](docs/DEPLOYMENTS.md#the-public-devnet-demo)), and the app at app.ghostlink.software, which runs an earlier protocol version with test tokens. Report problems with them the same way, and do not disrupt shared infrastructure or other users.

We aim for a first reply within three working days and tell you what we found and when we expect a fix. That is an aim, not a guarantee: the project is small. There is no bug bounty yet. Please give us a reasonable time to fix the problem before you publish it; we credit you in the advisory if you want that.

Advisories in our dependencies are public already, so an ordinary issue is fine for those. The [`dependency-audit`](.github/workflows/dependency-audit.yml) workflow checks for them every day.
