// The self-hosting runner with stand-in services: what each process receives, what other
// users could read, log limits and supervision. scripts/selfhost-proof.sh runs the real services.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SERVICES = ["indexer", "relayer", "solver", "actions", "watcher"];
const GENESIS = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn";
const linux = { skip: process.platform !== "linux" && "the runner needs Linux" };

let work, root, config, state, base, rpc, rpcUrl;

// A stand-in service: records its arguments and environment, then answers /health and /ready.
const SERVICE = `
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const dist = dirname(fileURLToPath(import.meta.url));
appendFileSync(join(dist, "seen.jsonl"), JSON.stringify({ pid: process.pid, argv: readFileSync("/proc/self/cmdline", "utf8"), env: process.env }) + "\\n");
console.log("stand-in started");
const server = createServer((_, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); });
server.listen(Number(process.env.PORT ?? process.env.WATCHER_PORT), "127.0.0.1");
process.on("SIGUSR2", () => console.log("still writing"));
process.on("SIGTERM", () => process.exit(0));
`;
const INITIALIZE = `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const dir = process.argv.at(-1), dist = dirname(fileURLToPath(import.meta.url));
appendFileSync(join(dist, "seen.jsonl"), JSON.stringify({ argv: readFileSync("/proc/self/cmdline", "utf8"), env: process.env }) + "\\n");
mkdirSync(dir);
writeFileSync(join(dir, "deployment.json"), JSON.stringify({ stateId: "a", journalId: "b", mode: "observer", scope: { payer: "p", solver: "s" },
  files: { state: "state.sqlite", stateKey: "state-key", payer: "payer.json", journal: "journal.sqlite", storageKey: "storage-key" } }));
`;

const seen = service => readFileSync(join(root, `services/${service}/dist/seen.jsonl`), "utf8").trim().split("\n").map(line => JSON.parse(line));
// Asynchronous: the stand-in RPC below runs in this process.
const runner = (command, ...rest) => new Promise(resolve => {
  const child = spawn("bash", [join(root, "scripts/selfhost.sh"), command, "--config", config, ...rest],
    { env: { ...process.env, PARENT_ONLY: "must-not-leak", "odd.name": "must-not-leak", PATH: `${join(work, "bin")}:${process.env.PATH}` } });
  let output = "";
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { output += data; });
  child.on("close", status => resolve({ status, output }));
});

before(async () => {
  if (linux.skip) return;
  work = mkdtempSync(join(tmpdir(), "ghostlink-selfhost-test-"));
  root = join(work, "checkout"); state = join(work, "state"); config = join(work, "selfhost.env");
  mkdirSync(join(root, "scripts/lib"), { recursive: true });
  cpSync(join(ROOT, "scripts/selfhost.sh"), join(root, "scripts/selfhost.sh"));
  cpSync(join(ROOT, "scripts/lib/selfhost.mjs"), join(root, "scripts/lib/selfhost.mjs"));
  writeFileSync(join(root, "scripts/deployment.mjs"),
    'console.log(process.argv[2] === "cluster" ? "localnet" : \'{"cluster":"localnet"}\');\n');
  for (const service of SERVICES) {
    mkdirSync(join(root, `services/${service}/dist`), { recursive: true });
    writeFileSync(join(root, `services/${service}/package.json`), '{"type":"module"}');
    writeFileSync(join(root, `services/${service}/dist/index.js`), SERVICE);
    writeFileSync(join(root, `services/${service}/dist/initialize.js`), INITIALIZE);
  }
  // Every program the runner starts by name records its arguments first.
  mkdirSync(join(work, "bin"));
  for (const name of ["node", "env", "nohup", "curl"]) {
    const real = spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
    if (!real) continue;
    writeFileSync(join(work, "bin", name), `#!/bin/bash\nprintf '%s\\n' "$0 $*" >> "${work}/argv.log"\nexec "${real}" "$@"\n`);
    chmodSync(join(work, "bin", name), 0o755);
  }
  rpc = createServer((_, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: GENESIS })); });
  await new Promise(resolve => rpc.listen(0, "127.0.0.1", resolve));
  rpcUrl = `http://127.0.0.1:${rpc.address().port}/?api-key=canary-rpc`;
  base = 20000 + Math.floor(Math.random() * 10000);
  writeFileSync(join(work, "manifest.json"), '{"cluster":"localnet"}');
  writeFileSync(config, [`GHOSTLINK_DEPLOYMENT=${work}/manifest.json`, `RPC_URL=${rpcUrl}`, `GHOSTLINK_STATE_DIR=${state}`,
    ...SERVICES.map((service, i) => `${service.toUpperCase()}_PORT=${base + i}`), "GHOSTLINK_LOG_MAX_MB=1", "GHOSTLINK_LOG_KEEP=2",
    "GHOSTLINK_STARTUP_SECONDS=20", "WEBHOOK_SECRET=canary webhook=with 'quotes'", "NOTIFY_WEBHOOK=https://alerts.invalid/canary-notify", `NOTIFY_WEBHOOK_SECRET=canary-signing-${"k".repeat(32)}`,
    "SOLVER_MAX_SPREAD_BPS=0"].join("\n") + "\n");
});

after(async () => {
  if (!work) return;
  await runner("stop");
  rpc.close();
  rmSync(work, { recursive: true, force: true });
});

test("services get their own settings, and no value appears on a command line", linux, async () => {
  const started = await runner("start");
  assert.equal(started.status, 0, started.output);
  const argv = readFileSync(join(work, "argv.log"), "utf8") + SERVICES.flatMap(service => seen(service).map(run => run.argv)).join("\n");
  assert.match(argv, /selfhost\.mjs genesis/);
  assert.doesNotMatch(argv, /canary/);
  assert.doesNotMatch(started.output, /canary/);
  for (const service of SERVICES) {
    for (const { env } of seen(service)) {
      assert.equal(env.RPC_URL, rpcUrl);
      assert.equal(env.PARENT_ONLY, undefined);
      assert.equal(env.WEBHOOK_SECRET, service === "indexer" ? "canary webhook=with 'quotes'" : undefined);
      assert.equal(env.NOTIFY_WEBHOOK, service === "watcher" ? "https://alerts.invalid/canary-notify" : undefined);
      assert.equal(env.NOTIFY_WEBHOOK_SECRET, service === "watcher" ? `canary-signing-${"k".repeat(32)}` : undefined);
      assert.equal(env.SOLVER_MAX_SPREAD_BPS, service === "solver" ? "0" : undefined);
      // PWD, SHLVL and _ come from bash (here, the recording wrappers); nothing else is from the operator's shell.
      const own = /^(PATH|HOME|GHOSTLINK_DEPLOYMENT|RPC_URL|PORT|OPERATIONS_PORT|POLL_MS|BASE_URL|GHOSTLINK_(RELAYER|SOLVER)_KEYPAIR|WEBHOOK_SECRET|NOTIFY_WEBHOOK(_SECRET)?|(INDEXER|RELAYER|SOLVER|ACTIONS|WATCHER)_[A-Z_]+|PWD|_|SHLVL)$/;
      assert.deepEqual(Object.keys(env).filter(name => !own.test(name)), []);
    }
  }
  assert.equal((await runner("status")).status, 0);
});

test("a log at its limit is moved aside while its service keeps writing", linux, async () => {
  const log = join(state, "logs/indexer.log");
  const pid = Number(readFileSync(join(state, "run/indexer.pid"), "utf8"));
  for (const mark of ["first", "second", "third"]) {
    writeFileSync(log, `${mark}\n${"x".repeat(1048576)}\n`, { flag: "a" });
    const rotated = await runner("rotate-logs");
    assert.equal(rotated.status, 0, rotated.output);
    assert.match(rotated.output, /rotated .*indexer\.log/);
    assert.doesNotMatch(rotated.output, /relayer/);
    process.kill(pid, "SIGUSR2");
    for (let i = 0; i < 50 && !readFileSync(log, "utf8").includes("still writing"); i++) await new Promise(resolve => setTimeout(resolve, 50));
    // The service still holds the same file, which starts again from empty.
    assert.equal(readFileSync(log, "utf8"), "still writing\n");
  }
  assert.match(readFileSync(`${log}.1`, "utf8"), /third/);
  assert.match(readFileSync(`${log}.2`, "utf8"), /second/);
  assert.equal(existsSync(`${log}.3`), false);
  assert.doesNotMatch((await runner("rotate-logs")).output, /rotated/);
});

test("run keeps one service in the foreground under the same process ID", linux, async () => {
  assert.equal((await runner("stop")).status, 0);
  for (const args of [[], ["--service", "nothing"]]) assert.notEqual((await runner("run", ...args)).status, 0);
  const child = spawn("bash", [join(root, "scripts/selfhost.sh"), "run", "--config", config, "--service", "relayer"], { stdio: "ignore" });
  const exited = new Promise(resolve => child.on("close", (code, signal) => resolve({ code, signal })));
  const runs = seen("relayer").length;
  for (let i = 0; i < 100 && seen("relayer").length === runs; i++) await new Promise(resolve => setTimeout(resolve, 100));
  // The supervisor's child is the service itself, so stopping and restarting it works as systemd expects.
  assert.equal(seen("relayer").at(-1).pid, child.pid);
  assert.equal(Number(readFileSync(join(state, "run/relayer.pid"), "utf8")), child.pid);
  assert.match((await runner("run", "--service", "relayer")).output, /already running/);
  assert.match((await runner("status")).output, /relayer +running .*: ready/);
  child.kill("SIGTERM");
  assert.deepEqual(await exited, { code: 0, signal: null });
});

test("the example configuration gives nothing away by default", () => {
  const example = readFileSync(join(ROOT, "scripts/selfhost.env.example"), "utf8");
  assert.match(example, /^SOLVER_MAX_SPREAD_BPS=0$/m);
});
