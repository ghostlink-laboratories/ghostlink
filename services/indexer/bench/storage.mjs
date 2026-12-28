/**
 * Size of the encrypted state, the cost of saving a transaction and the time
 * a restart takes, once a deployment has the given number of users: each with
 * a registration, a census snapshot, a pocket and some activity. Leaves are
 * random values. Saving is measured without hashing, a restart with it: from
 * opening the state to both trees being ready, two leaves a user. Build
 * first, then:
 *   node services/indexer/bench/storage.mjs [users]
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import bs58 from "bs58";
import { REGISTRY } from "@ghostlink/service-kit";
import { IndexerDatabase } from "../dist/database.js";
import { IndexerStore } from "../dist/store.js";

const users = Number(process.argv[2] ?? 10_000), saves = 200, directory = mkdtempSync(join(tmpdir(), "indexer-storage-bench-")), path = join(directory, "state.sqlite");
const key = () => bs58.encode(randomBytes(32)), number = () => BigInt("0x" + randomBytes(31).toString("hex")).toString(), program = REGISTRY.toBase58();
const pocket = name => ({ pocket: name, appIdHex: randomBytes(32).toString("hex"), createdAt: new Date().toISOString(), sessionExpirySlot: "300000000", revoked: false });
const secret = randomBytes(32), store = new IndexerStore(), root = number(), head = nextIndex => ({ nextIndex, root }), mib = bytes => +(bytes / 1024 / 1024).toFixed(1);
for (let i = 0; i < users; i++) {
  const wallet = key(), mint = key(), name = key(), slot = String(i);
  store.registryLeaves.push(number()); store.registrySlots.push(i); store.pendingBindings.push({ wallet, entry: { leafIndex: i, commitmentHex: randomBytes(32).toString("hex"), slot } });
  store.censusLeaves.push(number()); store.censusSlots.push(i); store.pendingCensus.push({ leafIndex: i, wallet, mint, amount: "1000000", slot });
  store.pockets.set(name, pocket(name)); if (i < 5000) store.activity.push({ pocket: name, kind: "SessionOpened", at: new Date().toISOString(), detail: { created: "true", expirySlot: "300000000" } });
}
store.registry = head(users); store.census = head(users); // Stand-ins: only their size and root are saved.
try {
  const database = new IndexerDatabase(path, secret, "bench"); let from = performance.now(); database.save(store); const seeded = performance.now() - from;
  from = performance.now(); database.snapshot(); const read = performance.now() - from;
  const signatures = Array.from({ length: saves * 2 }, () => bs58.encode(randomBytes(64)));
  database.begin(users + 1, [program], new Map()); database.page(program, undefined, signatures.map(signature => ({ signature, slot: users, err: null })), 1000);
  let size = users;
  /** Saves `count` transactions that each register a user and open a pocket, `run` at a time. */
  const save = (count, run) => {
    const times = [];
    for (let done = 0; done < count; done += run) {
      const batch = signatures.splice(0, run), before = head(size), first = size; size += run;
      const draft = { signatures: batch, activity: batch.map(() => ({ pocket: key(), kind: "SessionOpened", at: "", detail: {} })), pockets: new Map(batch.map(() => { const name = key(); return [name, pocket(name)]; })), cursors: new Map([[program, batch.at(-1)]]),
        leaves: batch.map((_, i) => ({ tree: "registry", index: first + i, leaf: number(), slot: users, wallet: key(), commitmentHex: randomBytes(32).toString("hex") })),
        before: kind => kind === "registry" ? before : head(users), after: kind => kind === "registry" ? head(first + run) : head(users) };
      const at = performance.now(); database.commit(draft); times.push(performance.now() - at);
    }
    return +(times.reduce((a, b) => a + b, 0) / count).toFixed(2);
  };
  const alone = save(saves, 1), batched = save(192, 16);
  database.close(); from = performance.now(); const again = new IndexerDatabase(path, secret, "bench"), restored = new IndexerStore();
  restored.restore(again.snapshot(), () => again.keepLease()); const restart = performance.now() - from, leaves = restored.registry.nextIndex + restored.census.nextIndex; again.close(); const raw = new DatabaseSync(path); raw.exec("PRAGMA wal_checkpoint(TRUNCATE)"); raw.close();
  console.log(JSON.stringify({ users, records: users * 3 + Math.min(users, 5000), fileMiB: mib(statSync(path).size), seedSeconds: +(seeded / 1000).toFixed(1), readBackSeconds: +(read / 1000).toFixed(1), restartSeconds: +(restart / 1000).toFixed(1), restartLeaves: leaves, msPerTransactionAlone: alone, msPerTransactionInRunsOf16: batched }));
} finally { rmSync(directory, { recursive: true, force: true }); }
