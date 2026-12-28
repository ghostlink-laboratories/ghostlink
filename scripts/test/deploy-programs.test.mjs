// scripts/deploy-programs.sh with stand-in solana commands: the priority fee, resuming an
// interrupted deploy and the recovery instructions. No cluster is contacted.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const unix = { skip: process.platform === "win32" && "deploying needs Linux or macOS" };
const PRIVATE_URL = "https://rpc.example.com/v2/canary-key";
let work, calls;

beforeEach(() => {
  if (unix.skip) return;
  work = mkdtempSync(join(tmpdir(), "ghostlink-deploy-test-"));
  calls = join(work, "calls.log");
  for (const dir of ["scripts", "bin", "keys", "programs", "deployed"]) mkdirSync(join(work, dir));
  cpSync(join(ROOT, "scripts/deploy-programs.sh"), join(work, "scripts/deploy-programs.sh"));
  writeFileSync(join(work, "scripts/deployment.mjs"), `if (process.argv[2] === "deploy-check") console.log(["cluster devnet", "genesis G",
    "programs ${work}/programs", "payer PAYER", "registry REGISTRY", "census CENSUS", "pocket POCKET"].join("\\n")); else console.log("trees created");\n`);
  // "Deployed" means a file named after the program ID exists.
  writeFileSync(join(work, "scripts/verify-program.sh"), `test -f "${work}/deployed/$2"\n`);
  const command = (name, body) => { writeFileSync(join(work, "bin", name), `#!/bin/bash\n${body}`); chmodSync(join(work, "bin", name), 0o755); };
  command("solana", `printf '%s\\n' "$*" >> "${calls}"
[ ! -f "${work}/fail" ] || ! grep -q "$(cat "${work}/fail")" <<< "$*" || { echo "write transactions failed" >&2; exit 1; }
for id in registry census pocket; do case "$*" in *"$id.keypair.json"*) touch "${work}/deployed/$(tr '[:lower:]' '[:upper:]' <<< "$id")" ;; esac; done\n`);
  command("solana-keygen", `case "$1" in new) echo "[]" > "\${@: -1}" ;; pubkey) echo "BUFFER-OF-$(basename "$2" .buffer.keypair.json)" ;; esac\n`);
  for (const file of ["manifest.json", "payer.json"]) writeFileSync(join(work, file), "{}");
});
afterEach(() => { if (work) rmSync(work, { recursive: true, force: true }); });

function deploy(...extra) {
  const result = spawnSync("bash", [join(work, "scripts/deploy-programs.sh"), "--deployment", join(work, "manifest.json"), "--keys", join(work, "keys"),
    "--url", PRIVATE_URL, "--payer", join(work, "payer.json"), "--confirm", "devnet", ...extra],
  { encoding: "utf8", env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}` } });
  return { status: result.status, output: result.stdout + result.stderr, commands: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
}

test("no priority fee by default, and the given one on every program", unix, () => {
  const plain = deploy();
  assert.equal(plain.status, 0, plain.output);
  assert.equal(plain.commands.length, 3);
  assert.doesNotMatch(plain.commands.join("\n"), /compute-unit-price/);
  for (const id of ["REGISTRY", "CENSUS", "POCKET"]) rmSync(join(work, "deployed", id));
  const paid = deploy("--priority-fee", "50000");
  assert.equal(paid.status, 0, paid.output);
  assert.match(paid.output, /priority-fee 50000 micro-lamports/);
  assert.equal(paid.commands.slice(3).filter(line => line.includes("--with-compute-unit-price 50000")).length, 3);
});

test("a priority fee that is not a sensible number is refused before anything is sent", unix, () => {
  for (const value of ["0", "1.5", "-5", "abc", "10000001", "99999999999999999999", ""]) {
    const refused = deploy("--priority-fee", value);
    assert.equal(refused.status, 2, `${value}: ${refused.output}`);
    assert.deepEqual(refused.commands, []);
  }
});

test("an interrupted deploy names its buffer, and a rerun resumes it without redeploying the rest", unix, () => {
  writeFileSync(join(work, "fail"), "census.keypair.json");
  const failed = deploy();
  assert.equal(failed.status, 1);
  assert.match(failed.output, /BUFFER-OF-census/);
  assert.match(failed.output, /To resume, run the same command again/);
  assert.ok(failed.output.includes(`solana program close BUFFER-OF-census --keypair "${work}/payer.json" --recipient PAYER --url "<your RPC URL>"`), failed.output);
  // An RPC URL can hold an API key: it is never printed.
  assert.doesNotMatch(failed.output, /canary-key/);
  assert.doesNotMatch(failed.output, /trees created/);
  assert.equal(failed.commands.length, 2);
  const buffer = `--buffer ${work}/keys/census.buffer.keypair.json`;
  assert.ok(failed.commands[1].includes(buffer));

  rmSync(join(work, "fail"));
  const resumed = deploy();
  assert.equal(resumed.status, 0, resumed.output);
  assert.match(resumed.output, /registry: REGISTRY already runs this build; skipping/);
  assert.equal(resumed.commands.length, 4);
  assert.ok(resumed.commands[2].includes(buffer));
  assert.match(resumed.output, /trees created/);
});
