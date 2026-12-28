/** Alerts for different pockets are independent, are retried with growing delays and are never lost or altered. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { EncryptedSqlite } from "@ghostlink/service-kit/storage";
import { POCKET, eventDisc, executeChangeIx, frameAsProgramLogs } from "@ghostlink/service-kit";
import { OUTBOX_CAPACITY, WatcherState } from "../src/state.js";
import { info, stateWorld } from "./state-fixture.js";
import { world } from "./fixture.js";
import { confirmed, payer } from "./transaction-fixture.js";

const clean: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); for (const fn of clean.reverse()) fn(); clean.length = 0; vi.restoreAllMocks(); });
const setup = () => { const w = stateWorld(); clean.push(w.cleanup); return w; };
const [refused, other] = [Keypair.generate().publicKey, Keypair.generate().publicKey];
const executed = (signature: string, slot: number, pocket: PublicKey) => confirmed(signature, slot, [executeChangeIx(payer, pocket)],
  frameAsProgramLogs(POCKET.toBase58(), ["Program data: " + Buffer.concat([eventDisc("ChangeExecuted"), pocket.toBuffer()]).toString("base64")]));
/** History in chain order; the provider lists it newest first. */
function history(w: ReturnType<typeof stateWorld>, pockets: PublicKey[]) {
  w.chain.getSlot.mockResolvedValue(pockets.length);
  w.chain.getSignaturesForAddress.mockImplementation(async (_: unknown, c: any) => {
    const rows = pockets.map((_, n) => info(`T${n + 1}`, n + 1)).reverse(), start = c.before ? rows.findIndex(row => row.signature === c.before) + 1 : 0;
    return rows.slice(start, start + c.limit);
  });
  w.chain.getTransaction.mockImplementation(async (signature: string) => executed(signature, Number(signature.slice(1)), pockets[Number(signature.slice(1)) - 1]!));
}

describe("undeliverable alerts", () => {
  it("does not hold back other pockets, and retries with a growing delay in the pocket's own order", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const w = setup(), db = w.open(), tries: string[] = [], bodies = new Map<string, string>(); let accept = false; history(w, [refused, other, refused, other]);
    const watcher = w.watcher(db, { notify: async (subject, body) => {
      const signature = String(body.signature), text = JSON.stringify([subject, body]); tries.push(signature);
      expect(bodies.get(signature) ?? text).toBe(text); bodies.set(signature, text);
      if (body.pocket === refused.toBase58() && !accept) throw new Error("refused");
    } });
    await expect(watcher.tick()).rejects.toThrow(/delivery failed for 1 alert/);
    expect([...tries].sort()).toEqual(["T1", "T2", "T4"]); expect(db.snapshot().cursor).toBe("T4");
    expect(watcher.status).toMatchObject({ catchingUp: false, lastError: null, undeliveredAlerts: 2 }); expect(watcher.ready()).toBe(true);
    for (const delay of [5, 10, 20, 40, 80, 160, 300, 300]) {
      tries.length = 0; vi.advanceTimersByTime(delay * 1000 - 1); await watcher.tick(); expect(tries, `before ${delay} s`).toEqual([]);
      vi.advanceTimersByTime(1); await expect(watcher.tick()).rejects.toThrow(/delivery failed/); expect(tries, `after ${delay} s`).toEqual(["T1"]);
    }
    expect(db.undelivered()).toBe(2); accept = true; tries.length = 0; vi.advanceTimersByTime(300_000); await watcher.tick();
    expect(tries).toEqual(["T1", "T3"]); expect(db.undelivered()).toBe(0); expect(watcher.status.oldestUndeliveredAt).toBeNull();
  });
  it("turns unready once an alert has waited five minutes, and tries again at once after a restart", async () => {
    const w = setup(), db = w.open(); history(w, [refused]); w.advance(-299_000);
    const down = { notify: vi.fn(async () => { throw new Error("down"); }) }, watcher = w.watcher(db, down); await expect(watcher.tick()).rejects.toThrow(/delivery failed/);
    expect(watcher.ready()).toBe(true); watcher.status.oldestUndeliveredAt = new Date(Date.now() - 300_000).toISOString(); expect(watcher.ready()).toBe(false);
    watcher.close(); w.advance(299_000); const resumed = w.watcher(w.open(), down); expect(resumed.status.undeliveredAlerts).toBe(1);
    await expect(resumed.tick()).rejects.toThrow(/delivery failed/); expect(down.notify).toHaveBeenCalledTimes(2);
  });
  it("sends saved alerts while the chain cannot be read", async () => {
    const w = setup(), db = w.open(); history(w, [refused]); let up = false; const notify = vi.fn(async () => { if (!up) throw new Error("down"); });
    await expect(w.watcher(db, { notify }).tick()).rejects.toThrow(/delivery failed/);
    up = true; w.chain.getSlot.mockRejectedValue(new Error("outage")); await expect(w.watcher(db, { notify }).tick()).rejects.toThrow(/outage/); expect(db.undelivered()).toBe(0);
  });
  it("stops reading at capacity instead of dropping an alert, and continues once there is room", async () => {
    const w = setup(), db = w.open(); let accept = false; history(w, Array.from({ length: 41 }, () => other)); db.begin(41);
    db.page(undefined, await w.chain.getSignaturesForAddress(undefined, { limit: 1000 }), 1000);
    const alerts = Array.from({ length: OUTBOX_CAPACITY / 40 }, () => ({ subject: "x", body: { pocket: refused.toBase58() } }));
    db.record(db.next(40).map(observation => ({ observation, pending: [], alerts }))); expect(db.undelivered()).toBe(OUTBOX_CAPACITY);
    expect(() => db.record([{ observation: db.next(1)[0]!, pending: [], alerts }])).toThrow(/capacity/);
    const watcher = w.watcher(db, { notify: async () => { if (!accept) throw new Error("down"); } }, { maximumDeliveries: 5 });
    await expect(watcher.tick()).rejects.toThrow(/delivery failed/); expect(db.snapshot().cursor).toBe("T40"); expect(watcher.status.lastError).toMatch(/capacity/); expect(watcher.ready()).toBe(false);
    accept = true; const resumed = w.watcher(db, { notify: async () => {} }, { maximumDeliveries: 5 }); await resumed.tick(); expect(db.snapshot().cursor).toBe("T40");
    await resumed.tick(); expect(db.snapshot().cursor).toBe("T41"); expect(resumed.status.lastError).toBeNull();
  });
  it("does not execute a change whose alert was not delivered", async () => {
    const w = world(); clean.push(w.cleanup); let up = false;
    const watcher = w.watcher(); (watcher as any).notifier = { notify: async () => { if (!up) throw new Error("down"); } };
    vi.useFakeTimers({ toFake: ["Date"] });
    await expect(watcher.tick()).rejects.toThrow(/delivery failed/); expect(w.chain.sendRawTransaction).not.toHaveBeenCalled(); expect(watcher.pending.size).toBe(1);
    up = true; vi.advanceTimersByTime(5000); await watcher.tick(); expect(w.chain.sendRawTransaction).toHaveBeenCalledOnce();
  });
  it("refuses an outbox with a removed or restored row", async () => {
    const w = setup(), db = w.open(); db.begin(1); db.page(undefined, [info("A")], 1000);
    db.record([{ observation: db.next(1)[0]!, pending: [], alerts: [{ subject: "one", body: {} }, { subject: "two", body: {} }] }]);
    const raw = new EncryptedSqlite(w.path, w.key, namespaceOf(w.scope), { existing: true }); clean.push(() => raw.close());
    const row = raw.db.prepare("SELECT * FROM outbox WHERE sequence=0").get()!; db.acknowledge(db.outbox()[0]!);
    raw.db.prepare("INSERT INTO outbox VALUES (?,?)").run(row.sequence!, row.data!); expect(() => db.outbox()).toThrow(/missing or changed/);
    raw.db.prepare("DELETE FROM outbox WHERE sequence=1").run(); expect(() => db.outbox()).toThrow(/missing or changed/);
  });
});

const namespaceOf = (scope: object) => "ghostlink:watcher-state:v1:" + createHash("sha256").update(JSON.stringify(scope)).digest("hex");
describe("state saved before the outbox existed", () => {
  /** The earlier format: one `delivery` record that blocked its transaction until every alert was acknowledged. */
  function earlier(w: ReturnType<typeof stateWorld>, delivery?: object) {
    const ns = namespaceOf(w.scope), raw = new EncryptedSqlite(w.path, w.key, ns), id = randomBytes(32).toString("hex");
    const put = (name: string, value: unknown) => raw.db.prepare("INSERT INTO state VALUES (?,?)").run(name, raw.seal(Buffer.from(JSON.stringify(value)), `${ns}:${name}`));
    raw.db.exec(`CREATE TABLE state (name TEXT PRIMARY KEY, data BLOB NOT NULL) STRICT; CREATE TABLE scanned (signature TEXT PRIMARY KEY) STRICT;
      CREATE TABLE observations (sequence INTEGER PRIMARY KEY, signature TEXT NOT NULL UNIQUE, slot INTEGER NOT NULL, failed INTEGER NOT NULL, data BLOB NOT NULL) STRICT;`);
    raw.db.prepare("INSERT INTO metadata VALUES ('watcher-instance-v1', ?)").run(raw.seal(Buffer.from(id), ns + ":instance:v1"));
    put("snapshot", { cursor: "Z", pending: [[other.toBase58(), "9"]] }); put("through", 0);
    if (delivery) {
      put("scan", { upperSlot: 2, until: "Z", before: "A", previousSlot: 1, done: true, remaining: 2 }); put("delivery", delivery);
      for (const [n, signature] of ["B", "A"].entries()) raw.db.prepare("INSERT INTO observations VALUES (?,?,?,0,?)").run(n, signature, 2 - n,
        raw.seal(Buffer.from(JSON.stringify({ signature, slot: 2 - n, failed: false })), `${ns}:observation:${n}:${signature}`));
    }
    raw.close(); return id;
  }
  const alert = (eventId: string) => ({ subject: eventId, body: { pocket: refused.toBase58(), eventId, signature: "A", observedSlot: 1 } });
  it("keeps unacknowledged alerts with their IDs and continues after them", async () => {
    const w = setup(), id = earlier(w, { signature: "A", pending: [[refused.toBase58(), "7"]], alerts: [alert("first"), alert("second"), alert("third")], next: 1 });
    const db = WatcherState.openExisting(w.path, w.key, w.scope, id); expect(db.instanceId).toBe(id);
    expect(db.outbox().map(({ subject, body }) => ({ subject, body }))).toEqual([alert("second"), alert("third")]);
    expect(db.snapshot()).toEqual({ cursor: "A", pending: [[refused.toBase58(), "7"]] }); expect(db.next(9).map(o => o.signature)).toEqual(["B"]); db.close();
    const again = WatcherState.openExisting(w.path, w.key, w.scope, id); clean.push(() => again.close()); expect(again.undelivered()).toBe(2);
  });
  it("carries an idle state over, and leaves it unchanged for a wrong identity", () => {
    const w = setup(), id = earlier(w); expect(() => WatcherState.openExisting(w.path, w.key, w.scope, "ab".repeat(32))).toThrow(/identity/);
    const db = WatcherState.openExisting(w.path, w.key, w.scope, id); clean.push(() => db.close());
    expect(db.snapshot()).toEqual({ cursor: "Z", pending: [[other.toBase58(), "9"]] }); expect(db.undelivered()).toBe(0);
  });
});

describe("reading a backlog", () => {
  it("reads transactions in parallel, saves them in order and keeps what was read before a failure", async () => {
    const w = setup(), db = w.open(), seen: string[] = []; history(w, Array.from({ length: 24 }, () => other));
    const read = w.chain.getTransaction.getMockImplementation()!; let active = 0, peak = 0, broken = true;
    w.chain.getTransaction.mockImplementation(async signature => {
      peak = Math.max(peak, ++active); await new Promise(resolve => setTimeout(resolve, 30 - Number(signature.slice(1)))); active--;
      if (signature === "T6" && broken) throw new Error("outage"); return read(signature);
    });
    const watcher = w.watcher(db, { notify: async (_, body) => { seen.push(String(body.signature)); } }, { fetchConcurrency: 8 });
    await expect(watcher.tick()).rejects.toThrow(/outage/); expect(peak).toBe(8); expect(db.snapshot().cursor).toBe("T5"); expect(db.count()).toBe(19);
    broken = false; await watcher.tick(); expect(seen).toEqual(Array.from({ length: 24 }, (_, n) => `T${n + 1}`)); expect(watcher.status.catchingUp).toBe(false);
  });
  it("continues straight away while history remains, whatever the polling interval, until stopped", async () => {
    const w = setup(), db = w.open(); history(w, Array.from({ length: 30 }, () => other)); const notify = vi.fn(async () => {});
    const watcher = w.watcher(db, { notify }, { maximumTransactions: 2, pageSize: 5, maximumPages: 1 }), polling = watcher.start(30_000); clean.push(() => polling.stop());
    await vi.waitFor(() => expect(watcher.status.catchingUp).toBe(false), { timeout: 5000 }); await vi.waitFor(() => expect(watcher.idle).toBe(true));
    expect(notify).toHaveBeenCalledTimes(30); const reads = w.chain.getSlot.mock.calls.length; await new Promise(resolve => setTimeout(resolve, 50)); expect(w.chain.getSlot).toHaveBeenCalledTimes(reads);
  });
});
