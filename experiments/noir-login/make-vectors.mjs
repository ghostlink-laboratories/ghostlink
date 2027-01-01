// Writes src/vectors.nr and Prover.toml from packages/common/fixtures/vectors.json.
// Needs the built common package: pnpm --filter @ghostlink/common build
import { readFileSync, writeFileSync } from "node:fs";
import { merkleNode } from "../../packages/common/dist/index.js";

const at = (path) => new URL(path, import.meta.url);
const shared = JSON.parse(readFileSync(at("../../packages/common/fixtures/vectors.json"), "utf8"));
const login = { ...shared.circuits.login.public, ...shared.circuits.login.private };
login.claim_holdings = login.claim_holdings === "1";

const OTHER_INDEX = 41234567n;
const otherRoot = login.reg_siblings.map(BigInt).reduce(
  (node, sibling, level) => ((OTHER_INDEX >> BigInt(level)) & 1n ? merkleNode(sibling, node) : merkleNode(node, sibling)),
  BigInt(shared.identity.registryLeaf),
);

const noir = (value) => (Array.isArray(value) ? `[\n${value.map((x) => `            ${x},\n`).join("")}        ]` : String(value));
writeFileSync(at("src/vectors.nr"), `// Written by make-vectors.mjs. Do not edit.
use crate::Login;

pub(crate) global COMMITMENT: Field =
    ${shared.identity.commitment};
pub(crate) global REGISTRY_LEAF: Field =
    ${shared.identity.registryLeaf};
pub(crate) global OTHER_INDEX: Field = ${OTHER_INDEX};
pub(crate) global OTHER_ROOT: Field =
    ${otherRoot};

pub(crate) fn login() -> Login {
    Login {
${Object.entries(login).map(([name, value]) => `        ${name}: ${noir(value)},\n`).join("")}    }
}
`);

// The parameters main() does not use start with an underscore.
const unused = ["session_commitment", "home_hash", "authorization_context"];
const toml = (value) => (Array.isArray(value) ? `[${value.map((x) => `"${x}"`).join(", ")}]` : typeof value === "boolean" ? value : `"${value}"`);
writeFileSync(at("Prover.toml"), Object.entries(login).map(([name, value]) => `${unused.includes(name) ? "_" : ""}${name} = ${toml(value)}\n`).join(""));
