/**
 * The digests of every verifying key this repository's single-party
 * development setup has made (circuits/keys/development-keys.json). Whoever
 * ran that setup could forge proofs, so scripts/deployment.mjs refuses to
 * build or deploy a mainnet-beta deployment with one of them.
 *
 * The list can only name keys it has been told about: scripts/build-circuits.sh
 * records the keys it makes. A key missing from the list is not proof of a
 * ceremony; only scripts/ceremony/verify.sh shows that.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CIRCUITS = /** @type {const} */ (["login", "owner"]);
const file = root => join(root, "circuits/keys/development-keys.json");

export function readDevelopmentKeys(root) {
  const list = JSON.parse(readFileSync(file(root), "utf8"));
  for (const name of CIRCUITS) {
    if (!Array.isArray(list[name]) || list[name].length === 0 || !list[name].every(digest => /^[0-9a-f]{64}$/.test(digest))) {
      throw new Error(`${file(root)}: ${name} must list SHA-256 digests`);
    }
  }
  return list;
}

/** Why these verifying keys may not be used on `cluster`, or undefined when nothing speaks against them. */
export function developmentKeyRefusal(cluster, verifyingKeys, list) {
  if (cluster !== "mainnet-beta") return undefined;
  const found = CIRCUITS.filter(name => list[name].includes(verifyingKeys[name]));
  if (!found.length) return undefined;
  return `refusing a mainnet-beta deployment with development keys: the ${found.join(" and ")} verifying ` +
    `${found.length > 1 ? "keys come" : "key comes"} from this repository's single-party development setup, so whoever ran it ` +
    "could forge proofs. Install keys from a public multi-party ceremony first (docs/CEREMONY.md, \"Installing the keys\")";
}

/** Adds digests to the list; returns the names of the circuits whose key was new. */
export function recordDevelopmentKeys(root, digests) {
  const list = readDevelopmentKeys(root);
  const added = CIRCUITS.filter(name => !list[name].includes(digests[name]));
  for (const name of added) list[name].push(digests[name]);
  if (added.length) writeFileSync(file(root), JSON.stringify(list, null, 2) + "\n");
  return added;
}
