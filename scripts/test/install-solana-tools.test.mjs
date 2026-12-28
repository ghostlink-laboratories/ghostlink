// scripts/install-solana-tools.sh against small stand-in archives: nothing is downloaded.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "../install-solana-tools.sh");
const linux = { skip: !(process.platform === "linux" && process.arch === "x64") && "the tools are Linux x86-64 builds" };
const FILES = {
  AGAVE: "anza-xyz/agave/releases/download/v3.0.14/solana-release-x86_64-unknown-linux-gnu.tar.bz2",
  PLATFORM_TOOLS: "anza-xyz/platform-tools/releases/download/v1.52/platform-tools-linux-x86_64.tar.bz2",
  CIRCOM: "iden3/circom/releases/download/v2.2.3/circom-linux-amd64",
};
let work, script, target;

const install = (path, ...tools) => {
  const result = spawnSync("bash", [path, target, ...tools], { encoding: "utf8", env: { ...process.env, HOME: join(work, "home"), GHOSTLINK_TOOLS_MIRROR: `file://${work}/mirror` } });
  return { status: result.status, output: result.stdout + result.stderr };
};

beforeEach(() => {
  if (linux.skip) return;
  work = mkdtempSync(join(tmpdir(), "ghostlink-tools-test-"));
  target = join(work, "tools");
  const tree = join(work, "tree");
  for (const [path, content] of [["solana-release/bin/solana", "agave"], ["rust/bin/rustc", "rustc"], ["llvm/bin/clang", "clang"]]) {
    mkdirSync(dirname(join(tree, path)), { recursive: true });
    writeFileSync(join(tree, path), content);
  }
  for (const path of Object.values(FILES)) mkdirSync(dirname(join(work, "mirror", path)), { recursive: true });
  execFileSync("tar", ["-cjf", join(work, "mirror", FILES.AGAVE), "-C", tree, "solana-release"]);
  execFileSync("tar", ["-cjf", join(work, "mirror", FILES.PLATFORM_TOOLS), "-C", tree, "rust", "llvm"]);
  writeFileSync(join(work, "mirror", FILES.CIRCOM), "circom");
  // The same script, expecting the stand-ins' digests.
  script = join(work, "install.sh");
  let source = readFileSync(SCRIPT, "utf8");
  for (const [name, path] of Object.entries(FILES)) {
    const digest = createHash("sha256").update(readFileSync(join(work, "mirror", path))).digest("hex");
    source = source.replace(new RegExp(`^${name}_SHA256=[0-9a-f]{64}$`, "m"), `${name}_SHA256=${digest}`);
  }
  writeFileSync(script, source);
});
afterEach(() => { if (work) rmSync(work, { recursive: true, force: true }); });

test("installs each tool where the build looks for it, once", linux, () => {
  const first = install(script);
  assert.equal(first.status, 0, first.output);
  assert.equal(readFileSync(join(target, "solana-release/bin/solana"), "utf8"), "agave");
  assert.equal(readFileSync(join(work, "home/.cache/solana/v1.52/platform-tools/rust/bin/rustc"), "utf8"), "rustc");
  assert.equal(existsSync(join(target, "bin/circom")), false);
  assert.equal(install(script, "circom").status, 0);
  assert.equal(readFileSync(join(target, "bin/circom"), "utf8"), "circom");
  assert.match(install(script, "agave", "platform-tools", "circom").output, /agave: already.*platform-tools: already.*circom: already/s);
  assert.deepEqual(readdirSync(target).sort(), ["bin", "solana-release"]);
});

test("a file with another digest is not installed", linux, () => {
  // The unchanged script expects the real archives, so every stand-in is wrong.
  for (const tool of ["agave", "platform-tools", "circom"]) {
    const refused = install(SCRIPT, tool);
    assert.equal(refused.status, 1);
    assert.match(refused.output, /does not match the SHA-256/);
  }
  assert.deepEqual(readdirSync(target), []);
  assert.equal(existsSync(join(work, "home/.cache/solana/v1.52/platform-tools")), false);
});
