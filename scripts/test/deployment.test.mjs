// scripts/deployment.mjs: mainnet-beta refuses this repository's development verifying keys.
// Needs a built @ghostlink/common. Nothing here leaves the machine.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { developmentKeyRefusal, readDevelopmentKeys } from "../lib/development-keys.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const { verifyingKeyDigest } = await import(pathToFileURL(join(ROOT, "packages/common/dist/index.js")).href);
const readJson = path => JSON.parse(readFileSync(path, "utf8"));
const digestsIn = root => Object.fromEntries(["login", "owner"].map(name => [name, verifyingKeyDigest(readJson(join(root, `circuits/keys/${name}_vk.json`)))]));
const list = readDevelopmentKeys(ROOT);
const REFUSAL = /refusing a mainnet-beta deployment with development keys: the login and owner verifying keys come .*docs\/CEREMONY\.md/;

let work, checkout, rpc, rpcUrl, requests = 0;

/** Runs a deployment.mjs, the repository's own unless another checkout is given. */
const deployment = (args, root = ROOT) => new Promise(resolve => {
  const child = spawn(process.execPath, [join(root, "scripts/deployment.mjs"), ...args], { env: { ...process.env, CARGO_TARGET_DIR: join(work, "target") } });
  let output = "";
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { output += data; });
  child.on("close", status => resolve({ status, output }));
});
const newManifest = async (cluster, name, root) => {
  const manifest = join(work, `${name}.json`), keys = join(work, `${name}-keys`);
  const made = await deployment(["new", "--cluster", cluster, "--keys", keys, "--out", manifest], root);
  assert.equal(made.status, 0, made.output);
  return { manifest, keys, output: made.output };
};

before(async () => {
  work = mkdtempSync(join(tmpdir(), "ghostlink-deployment-test-"));
  // A checkout like this one after a ceremony: other verifying keys, everything else the same.
  checkout = join(work, "checkout");
  mkdirSync(checkout);
  for (const path of ["scripts", "circuits/keys", "programs", "Cargo.toml", "Cargo.lock", "rust-toolchain.toml"]) cpSync(join(ROOT, path), join(checkout, path), { recursive: true });
  symlinkSync(join(ROOT, "packages"), join(checkout, "packages"), "junction");
  for (const name of ["login", "owner"]) {
    const path = join(checkout, `circuits/keys/${name}_vk.json`), key = readJson(path);
    key.vk_delta_2 = key.vk_gamma_2.toReversed();
    writeFileSync(path, JSON.stringify(key));
  }
  rpc = createServer((_, response) => { requests++; response.end("{}"); });
  await new Promise(resolve => rpc.listen(0, "127.0.0.1", resolve));
  rpcUrl = `http://127.0.0.1:${rpc.address().port}`;
});
after(() => {
  rpc?.close();
  // The link first, so that removing the folder can never reach the real packages.
  if (checkout && existsSync(join(checkout, "packages"))) unlinkSync(join(checkout, "packages"));
  if (work) rmSync(work, { recursive: true, force: true });
});

test("the committed verifying keys are listed as development keys until a ceremony replaces them", () => {
  const development = Object.keys(readJson(join(ROOT, "circuits/keys/proving-artifacts.json")).files).filter(name => name.endsWith("_dev.zkey"));
  const committed = digestsIn(ROOT);
  for (const name of ["login", "owner"]) {
    assert.equal(list[name].includes(committed[name]), development.includes(`${name}_dev.zkey`),
      `circuits/keys/${name}_vk.json: list a development key with node scripts/deployment.mjs record-development-keys, and never a ceremony key`);
  }
});

test("only mainnet-beta refuses development keys, and one of the two is enough", () => {
  const development = { login: list.login.at(-1), owner: list.owner.at(-1) }, ceremony = { login: "a".repeat(64), owner: "b".repeat(64) };
  for (const cluster of ["localnet", "devnet"]) assert.equal(developmentKeyRefusal(cluster, development, list), undefined);
  assert.equal(developmentKeyRefusal("mainnet-beta", ceremony, list), undefined);
  assert.match(developmentKeyRefusal("mainnet-beta", development, list), REFUSAL);
  assert.match(developmentKeyRefusal("mainnet-beta", { ...ceremony, owner: development.owner }, list), /the owner verifying key comes from/);
  // Keys this repository published earlier stay refused.
  for (const login of list.login) assert.match(developmentKeyRefusal("mainnet-beta", { ...ceremony, login }, list), /the login verifying key comes from/);
});

test("a mainnet-beta build and deployment stop before anything is written or sent", async () => {
  const { manifest, keys, output } = await newManifest("mainnet-beta", "mainnet");
  assert.match(output, /this manifest cannot be built or deployed.*docs\/CEREMONY\.md/s);
  writeFileSync(join(work, "payer.json"), readFileSync(join(keys, "registry.keypair.json")));
  for (const args of [["check", manifest], ["prepare-build", manifest],
    ["deploy-check", manifest, "--keys", keys, "--url", rpcUrl, "--payer", join(work, "payer.json")]]) {
    const refused = await deployment(args);
    assert.equal(refused.status, 1, `${args[0]}: ${refused.output}`);
    assert.match(refused.output, REFUSAL);
  }
  assert.equal(existsSync(join(work, "target")), false);
  assert.equal(requests, 0);
});

test("devnet still works with development keys, and mainnet-beta with other keys", async () => {
  const devnet = await newManifest("devnet", "devnet");
  assert.doesNotMatch(devnet.output, /cannot be built/);
  // The buffer keypairs deploy-programs.sh keeps in the same directory are no obstacle to using its keys again.
  writeFileSync(join(devnet.keys, "registry.buffer.keypair.json"), "[]");
  assert.equal((await deployment(["new", "--cluster", "devnet", "--keys", devnet.keys, "--out", join(work, "again.json")])).status, 0);
  const mainnet = await newManifest("mainnet-beta", "after-ceremony", checkout);
  assert.doesNotMatch(mainnet.output, /cannot be built/);
  for (const [manifest, root] of [[devnet.manifest, ROOT], [mainnet.manifest, checkout]]) {
    for (const command of ["check", "prepare-build"]) {
      const result = await deployment([command, manifest], root);
      assert.equal(result.status, 0, `${command}: ${result.output}`);
    }
  }
});

test("only programs built as sBPF v3 count as built", async () => {
  const { manifest } = await newManifest("localnet", "versions");
  const prepared = await deployment(["prepare-build", manifest]);
  assert.equal(prepared.status, 0, prepared.output);
  const deploy = join(prepared.output.trim(), "deploy");
  mkdirSync(deploy, { recursive: true });
  const build = version => {
    const elf = Buffer.alloc(64);
    elf.writeUInt32BE(0x7f454c46, 0);
    elf.writeUInt32LE(version, 48);
    for (const name of ["registry", "census", "pocket"]) writeFileSync(join(deploy, `ghostlink_${name}.so`), elf);
  };
  build(3);
  assert.equal((await deployment(["stamp", manifest])).status, 0);
  assert.equal((await deployment(["artifacts", manifest])).status, 0);
  build(0);
  const refused = await deployment(["artifacts", manifest]);
  assert.equal(refused.status, 1);
  assert.match(refused.output, /is an sBPF v0 program and Solana only accepts v3/);
});

test("recording a new development setup makes mainnet-beta refuse it", async () => {
  const manifest = join(work, "after-ceremony.json");
  const first = await deployment(["record-development-keys"], checkout);
  assert.match(first.output, /Recorded the new login and owner development key/);
  assert.match((await deployment(["record-development-keys"], checkout)).output, /already recorded/);
  assert.deepEqual(readDevelopmentKeys(checkout).login, [...list.login, digestsIn(checkout).login]);
  assert.match((await deployment(["prepare-build", manifest], checkout)).output, REFUSAL);
});
