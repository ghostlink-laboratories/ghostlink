/** One owner's change that keeps failing must not hold up another owner's. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { Transaction, type Connection, type PublicKey } from "@solana/web3.js";
import { TIMELOCK_SECS } from "@ghostlink/common";
import { encodePocketAccount, pocketPda, POCKET } from "@ghostlink/service-kit";
import bs58 from "bs58";
import { DurableCranker } from "../src/crank.js";
import { Watcher } from "../src/index.js";
import { CrankJournal } from "../src/journal.js";
import { WatcherState } from "../src/state.js";
import { PROPOSED_AT, clockAccount, world } from "./fixture.js";
import { info } from "./state-fixture.js";

const clean: (() => void)[] = [];
afterEach(() => { for (const fn of clean.reverse()) fn(); clean.length = 0; vi.restoreAllMocks(); });

/** `broken` pockets whose due change always fails, then one whose change works, in the order the watcher tracks them. */
function owners(broken: number, maximumAttempts: number) {
  const w = world(); clean.push(w.cleanup);
  const pending = { id: 0n, change: { home: w.payer.publicKey }, executableAt: PROPOSED_AT + TIMELOCK_SECS, proposedSlot: 1n };
  const pockets = Array.from({ length: broken + 1 }, () => { const appId = randomBytes(32); return { appId, address: pocketPda(appId).toBase58() }; }), good = pockets.at(-1)!.address;
  const landed = new Set<string>(), tried: string[] = [];
  w.chain.getAccountInfoAndContext.mockImplementation(async (address: PublicKey) => {
    const slot = await w.chain.getSlot(), pocket = pockets.find(p => p.address === address.toBase58()); if (!pocket) return { context: { slot }, value: clockAccount(slot, PROPOSED_AT + TIMELOCK_SECS) };
    tried.push(pocket.address); return { context: { slot }, value: { owner: POCKET, executable: false, lamports: 1, data: encodePocketAccount({ appId: pocket.appId, home: address, policy: w.policy, pending }) } };
  });
  w.chain.getSignatureStatuses.mockImplementation((async ([signature]: string[]) => ({ context: { slot: await w.chain.getSlot() }, value: [landed.has(signature!) ? { slot: await w.chain.getSlot(), confirmations: 1, err: null, confirmationStatus: "confirmed" } : null] })) as any);
  w.chain.sendRawTransaction.mockImplementation(async bytes => {
    const tx = Transaction.from(bytes); if (tx.instructions[0]!.keys[1]!.pubkey.toBase58() !== good) throw new Error("the program refuses this change");
    const signature = bs58.encode(tx.signature!); landed.add(signature); return signature;
  });
  const journal = new CrankJournal(w.path, w.key, w.scope, { maximumFeeLamports: 10_000, totalBudgetLamports: 10_000_000, maximumAttempts }); clean.push(() => journal.close());
  const start = (maximumTransactions: number) => {
    const db = new WatcherState(w.state, w.key, { ...w.scope, receiver: "fixture", threshold: "1" }); clean.push(() => db.close());
    db.begin(1); db.page(undefined, [info("A")], 1000); w.chain.getSignaturesForAddress.mockResolvedValue([{ ...info("A"), err: null }]);
    db.record([{ observation: db.next(1)[0]!, alerts: [], pending: pockets.map(({ address }) => ({ pocket: address, changeId: "0", executableAt: pending.executableAt.toString(), proposedSlot: "1" })) }]); db.finish();
    return new Watcher(w.chain as unknown as Connection, { notify: async () => {} }, 1n, w.payer, db, journal, { maximumTransactions });
  };
  return { ...w, pockets, good, tried, landed, journal, start, cranker: new DurableCranker(w.chain as unknown as Connection, w.payer, journal) };
}

describe("a crank with changes that never work", () => {
  it("spends no turn on the ones whose attempts are used up, and reports each once", async () => {
    const o = owners(20, 1), log = vi.spyOn(console, "error").mockImplementation(() => {}), broken = o.pockets.slice(0, -1).map(p => p.address);
    for (const pocket of broken) await expect(o.cranker.execute(pocket)).rejects.toThrow(/refuses/);
    o.expire(); for (const pocket of broken) await expect(o.cranker.execute(pocket)).rejects.toThrow(/attempt limit/);
    const watcher = o.start(1); o.tried.length = 0; await watcher.tick();
    expect(o.landed.size).toBe(1); expect(new Set(o.tried)).toEqual(new Set([o.good])); expect(o.journal.get(o.good)!.state).toBe("confirmed");
    const reported = () => log.mock.calls.map(call => String(call[0])).filter(line => line.includes("watcher_crank_given_up")).map(line => JSON.parse(line).pocket);
    expect(reported()).toEqual(broken); await watcher.tick(); expect(reported()).toHaveLength(20);
  });
  it("gives every pocket its turn while others keep failing", async () => {
    const o = owners(5, 3), watcher = o.start(2); vi.spyOn(console, "error").mockImplementation(() => {});
    for (let tick = 0; tick < 3; tick++) { expect(o.landed.size).toBe(0); await watcher.tick(); }
    expect(o.landed.size).toBe(1); expect(new Set(o.tried).size).toBe(6);
  });
});
