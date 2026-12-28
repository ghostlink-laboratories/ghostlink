/** A transaction that never loads is named; an outage is not blamed on one. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { POCKET } from "@ghostlink/service-kit";
import { info, stateWorld } from "./state-fixture.js";
import { confirmed, naming } from "./transaction-fixture.js";

const clean: (() => void)[] = [];
afterEach(() => { for (const fn of clean.reverse()) fn(); clean.length = 0; });
const generic = "watcher progress failed; preserving durable work", named = /^transaction T3 cannot be read: reading it failed \d+ times in a row, although the RPC answers requests for others$/;
function setup(names: string[]) {
  const w = stateWorld(); clean.push(w.cleanup); const broken = new Set<string>(), slot = (signature: string) => Number(signature.slice(1)), rows = names.map(name => info(name, slot(name))).reverse();
  w.chain.getSlot.mockImplementation(async () => { if (broken.has("slot")) throw new Error("RPC pool unavailable"); return 9; }); w.chain.getSignaturesForAddress.mockImplementation(async () => rows);
  w.chain.getTransaction.mockImplementation(async (signature: string) => { if (broken.has(signature) || broken.has("all")) throw new Error("RPC pool unavailable"); return confirmed(signature, slot(signature), [naming(POCKET)], []); });
  return { w, broken, rows, reads: () => w.chain.getTransaction.mock.calls.map(call => call[0]) };
}

describe("a transaction the provider never returns", () => {
  it("is named after three failures while the ones beside it load, and is passed with its log or once it loads", async () => {
    const { w, broken, reads } = setup(["T1", "T2", "T3", "T4"]), db = w.open(), watcher = w.watcher(db); broken.add("T3");
    for (let n = 0; n < 3; n++) { await expect(watcher.tick()).rejects.toThrow(/unavailable/); expect(watcher.status.lastError).toBe(generic); }
    w.chain.getTransaction.mockClear(); await expect(watcher.tick()).rejects.toThrow(named); expect(watcher.health()).toMatchObject({ ready: false, lastError: expect.stringMatching(named), catchingUp: true, pendingTransactions: 2 }); expect(db.snapshot().cursor).toBe("T2"); expect(reads()).toEqual(["T4", "T3", "T4"]);
    db.close(); const reopened = w.open(), supplied = w.watcher(reopened, undefined, { logOverrides: new Map([["T3", []]]) }); vi.spyOn(console, "warn").mockImplementation(() => {});
    await supplied.tick(); expect(supplied.status).toMatchObject({ lastError: null, catchingUp: false }); expect(reopened.snapshot().cursor).toBe("T4");
  });
  it("is named when it is the only one waiting, after another transaction was read as a test", async () => {
    const { w, broken, rows, reads } = setup(["T1", "T2"]), db = w.open(), watcher = w.watcher(db); await watcher.tick(); rows.unshift(info("T3", 3)); broken.add("T3"); w.chain.getTransaction.mockClear();
    for (let n = 0; n < 3; n++) await expect(watcher.tick()).rejects.toThrow(/unavailable/); await expect(watcher.tick()).rejects.toThrow(named); expect(reads()).toEqual(["T3", "T3", "T3", "T2", "T3"]);
    broken.clear(); await watcher.tick(); expect(watcher.status.lastError).toBeNull(); expect(db.snapshot().cursor).toBe("T3");
  });
  it("is not blamed for an outage", async () => {
    const { w, broken, rows } = setup(["T1", "T2"]), db = w.open(), watcher = w.watcher(db); await watcher.tick(); rows.unshift(info("T4", 4), info("T3", 3)); broken.add("all");
    for (let n = 0; n < 8; n++) { await expect(watcher.tick()).rejects.toThrow(/unavailable/); expect(watcher.status.lastError).toBe(generic); }
    broken.clear(); await watcher.tick(); expect(db.snapshot().cursor).toBe("T4");
  });
  it("is not blamed for an outage that began before anything loaded", async () => {
    const { w, broken } = setup(["T3"]), watcher = w.watcher(); broken.add("all"); for (let n = 0; n < 3; n++) await expect(watcher.tick()).rejects.toThrow(/unavailable/);
    broken.add("slot"); await expect(watcher.tick()).rejects.toThrow(/unavailable/); expect(watcher.status.lastError).toBe(generic);
  });
});
