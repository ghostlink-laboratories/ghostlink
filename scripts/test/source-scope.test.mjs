// scripts/check-source-scope.sh on small throwaway repositories.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "../check-source-scope.sh");
const unix = { skip: process.platform === "win32" && "the check runs in bash on Linux or macOS" };
const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
let repo;

const git = (...args) => execFileSync("git", [...identity, ...args], { cwd: repo, encoding: "utf8" }).trim();
const check = (...args) => {
  const result = spawnSync("bash", [SCRIPT, ...args], { cwd: repo, encoding: "utf8" });
  return { status: result.status, output: result.stdout + result.stderr };
};
function commit(message, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    if (content === null) rmSync(join(repo, path)); else writeFileSync(join(repo, path), content);
  }
  git("add", "--all", "--force");
  git("commit", "--quiet", "--message", message);
  return git("rev-parse", "--short", "HEAD");
}

beforeEach(() => {
  if (unix.skip) return;
  repo = mkdtempSync(join(tmpdir(), "ghostlink-scope-test-"));
  git("init", "--quiet", "--initial-branch=main");
  commit("chore: start", { "README.md": "hello\n", "src/index.ts": "export {};\n", "docs/media/screenshots/01-sign-in.jpg": "reviewed" });
});
afterEach(() => { if (repo) rmSync(repo, { recursive: true, force: true }); });

test("ordinary source and the reviewed screenshots pass", unix, () => {
  const result = check();
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /1 commits checked, nothing refused/);
});

test("names the file and the commit that added it", unix, () => {
  commit("feat: something else", { "src/other.ts": "" });
  const bad = commit("feat: add a page", { "examples/site/page.html": "<p>" });
  commit("feat: more", { "src/third.ts": "" });
  const result = check();
  assert.equal(result.status, 1);
  assert.match(result.output, /file {4}examples\/site\/page\.html\n/);
  assert.match(result.output, new RegExp(`added {3}${bad} feat: add a page`));
  assert.match(result.output, /CONTRIBUTING\.md/);
  assert.doesNotMatch(result.output, /something else|feat: more/);
});

test("a file deleted later is still refused, also on a merged branch", unix, () => {
  git("switch", "--quiet", "--create", "side");
  const bad = commit("feat: add settings", { ".env": "SECRET=1" });
  commit("fix: remove settings", { ".env": null });
  git("switch", "--quiet", "main");
  commit("feat: meanwhile", { "src/other.ts": "" });
  git("merge", "--quiet", "--no-ff", "--message", "merge side", "side");
  const result = check();
  assert.equal(result.status, 1);
  assert.match(result.output, /\.env \(deleted later, but still in the history\)/);
  assert.match(result.output, new RegExp(`added {3}${bad} feat: add settings`));
});

test("the fix CONTRIBUTING.md gives works", unix, () => {
  const base = git("rev-parse", "HEAD");
  git("switch", "--quiet", "--create", "feature");
  commit("feat: part one", { "src/one.ts": "1", "notes/page.html": "<p>" });
  commit("feat: part two", { "src/two.ts": "2" });
  assert.equal(check().status, 1);
  git("reset", "--soft", git("merge-base", "HEAD", "main"));
  git("restore", "--staged", "notes/page.html");
  git("commit", "--quiet", "--message", "feat: both parts");
  assert.equal(check().status, 0);
  assert.equal(git("diff", "--name-only", base, "HEAD"), "src/one.ts\nsrc/two.ts");
});

test("names Git would quote cannot hide an extension", unix, () => {
  commit("feat: add images", { "docs/caf\u00e9.png": "x", "docs/two words.SVG": "x", 'docs/a"b.pem': "x" });
  const result = check();
  assert.equal(result.status, 1);
  for (const name of ["caf\u00e9.png", "two words.SVG", 'a"b.pem']) assert.ok(result.output.includes(`docs/${name}\n`), result.output);
});

test("every kind of private file is refused", unix, () => {
  const names = ["apps/web/index.ts", "docs/design/board.txt", ".claude/settings.json", "AGENTS.md", "pkg/skill.md", ".env.local", "k.key", "k.pem",
    "id.keypair.json", "login.zkey", "pot.ptau", "a.sqlite", "a.sqlite-wal", "a.db", "font.woff2", "style.css", "clip.mp4", "docs/media/screenshots/05-new.jpg"];
  commit("feat: everything", Object.fromEntries(names.map(name => [name, "x"])));
  const result = check();
  for (const name of names) assert.ok(result.output.includes(`  file    ${name}\n`), `${name} passed`);
});
