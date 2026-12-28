/** Transactions whose log is cut short, or that only name the program, must not stop alerts. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { Keypair, type TransactionInstruction } from "@solana/web3.js";
import { conservativePolicy } from "@ghostlink/common";
import { POCKET, REGISTRY, cancelChangeIx, encodePocketAccount, eventDisc, executeChangeIx, fillEndIx, frameAsProgramLogs, parseLogOverrides } from "@ghostlink/service-kit";
import bs58 from "bs58";
import { info, pocket, proposalLog, proposalLogs, stateWorld } from "./state-fixture.js";
import { confirmed, naming, payer, propose } from "./transaction-fixture.js";

/** The policies below need price feeds to be able to trade. */
const FEEDS = [1, 2].map(b => ({ mint: new Uint8Array(32).fill(b), feedId: new Uint8Array(32).fill(b + 2), decimals: 6 }));

const clean: (() => void)[] = [];
afterEach(() => { for (const fn of clean.reverse()) fn(); clean.length = 0; vi.restoreAllMocks(); });
function setup(instructions: TransactionInstruction[], logs: string[] | null, signature = "A") {
  const w = stateWorld(); clean.push(w.cleanup);
  w.chain.getSignaturesForAddress.mockResolvedValue([info(signature)]);
  w.chain.getTransaction.mockResolvedValue(confirmed(signature, 1, instructions, logs));
  const alerts: { subject: string; body: Record<string, unknown> }[] = [], db = w.open();
  return { ...w, db, alerts, start: (options = {}) => w.watcher(db, { notify: async (subject, body) => { alerts.push({ subject, body }); } }, options) };
}
const cut = [`Program ${POCKET.toBase58()} invoke [1]`, "Log truncated"], address = pocket.toBase58();
const account = (pending: { id: bigint; proposedSlot: bigint } | undefined, slot = 1) => ({ context: { slot }, value: { owner: POCKET, executable: false, lamports: 1,
  data: encodePocketAccount({ appId: randomBytes(32), home: payer, policy: conservativePolicy({ oracleFeeds: FEEDS }), pending: pending && { change: { home: payer }, executableAt: 777n, ...pending } }) } });
const waits = { changeId: "3", executableAt: "100", executableFromSlot: "216001" };

describe("transactions the watcher skips", () => {
  it.each([[["Log truncated"]], [["Program log: Memo (len 13): \"log truncated\""]], [null], [["x".repeat(70_000)]], [proposalLogs]])(
    "ignores one that never calls the pocket program, whatever its log holds", async logs => {
      const w = setup([naming(POCKET), naming(REGISTRY)], logs), watcher = w.start(); await watcher.tick();
      expect(w.db.snapshot()).toEqual({ cursor: "A", pending: [] }); expect(w.alerts).toEqual([]); expect(watcher.ready()).toBe(true);
    });
  it("does not take a program's own text for the runtime's truncation marker", async () => {
    const logs = [proposalLogs[0]!, "Program log: Log truncated", ...proposalLogs.slice(1)], w = setup([propose(pocket)], logs); await w.start().tick();
    expect(w.alerts[0]!.body).toMatchObject({ pocket: address, ...waits }); expect(w.chain.getAccountInfoAndContext).not.toHaveBeenCalled();
  });
});

describe("the same change, cancelled and proposed again", () => {
  it("raises an alert of its own, and is scheduled by its own waits", async () => {
    const w = setup([naming(POCKET)], []), canceled = frameAsProgramLogs(POCKET.toBase58(), ["Program data: " + Buffer.concat([eventDisc("ChangeCanceled"), pocket.toBytes()]).toString("base64")]);
    const cancel = cancelChangeIx({ payer, pocket, proof: { proofA: new Uint8Array(64), proofB: new Uint8Array(128), proofC: new Uint8Array(64), registryRoot: new Uint8Array(32), validUntil: 1n } });
    const history: Record<string, any> = { A: confirmed("A", 1, [propose(pocket)], proposalLog(3n, 100n)), B: confirmed("B", 2, [cancel], canceled), C: confirmed("C", 3, [propose(pocket)], proposalLog(4n, 900n)) };
    w.chain.getSlot.mockResolvedValue(3); w.chain.getSignaturesForAddress.mockResolvedValue([info("C", 3), info("B", 2), info("A", 1)]); w.chain.getTransaction.mockImplementation(async signature => history[signature]);
    const watcher = w.start(); await watcher.tick();
    expect(w.alerts.map(({ body }) => [body.changeId, body.executableAt, body.executableFromSlot])).toEqual([["3", "100", "216001"], ["4", "900", "216003"]]); expect(new Set(w.alerts.map(a => a.body.eventId)).size).toBe(2);
    expect(watcher.pending.snapshot()).toEqual([{ pocket: address, changeId: "4", executableAt: "900", proposedSlot: "3" }]);
  });
});

describe("pocket transactions with a cut log", () => {
  it("still announces a proposal, with its id and time from the pocket account", async () => {
    const w = setup([propose(pocket)], cut); w.chain.getAccountInfoAndContext.mockResolvedValue(account({ id: 6n, proposedSlot: 1n }));
    const watcher = w.start(); await watcher.tick();
    expect(w.alerts).toHaveLength(1); expect(w.alerts[0]!.subject).toContain("proposed"); expect(w.alerts[0]!.body).toMatchObject({ pocket: address, changeId: "6", executableAt: "777", executableFromSlot: "216001" });
    expect(watcher.pending.snapshot()).toEqual([{ pocket: address, changeId: "6", executableAt: "777", proposedSlot: "1" }]); expect(w.db.snapshot().cursor).toBe("A");
    expect(w.chain.getAccountInfoAndContext.mock.calls[0]![1]).toEqual({ commitment: "confirmed", minContextSlot: 1 });
  });
  it.each([["nothing", undefined], ["the same change, proposed again later", { id: 7n, proposedSlot: 5n }]])("announces a proposal without a time, and does not schedule it, when the pocket holds %s", async (_, held) => {
    const w = setup([propose(pocket)], cut); w.chain.getAccountInfoAndContext.mockResolvedValue(account(held, 9));
    const watcher = w.start(); await watcher.tick();
    expect(w.alerts).toHaveLength(1); expect(w.alerts[0]!.body).toMatchObject({ pocket: address, executableFromSlot: "216001", hint: expect.stringContaining("could not be read") });
    expect(w.alerts[0]!.body).not.toHaveProperty("changeId"); expect(w.alerts[0]!.body).not.toHaveProperty("executableAt"); expect(watcher.pending.size).toBe(0);
  });
  it("reports executions and fills it can only partly read, and keeps the events logged before the cut", async () => {
    const other = Keypair.generate().publicKey, intent = { nonce: 1n, inMint: payer, inMax: 5n, outMint: other, outMin: 1n, deadlineSlot: 9n, policyHash: new Uint8Array(32) };
    const w = setup([propose(pocket), executeChangeIx(payer, pocket), fillEndIx({ solver: payer, pocket: other, pocketOut: payer, intent })], [...proposalLogs, "Log truncated"]);
    const watcher = w.start(); await watcher.tick();
    const about = (key: string) => w.alerts.filter(a => a.body.pocket === key);
    expect(about(address).map(a => a.subject)).toEqual([expect.stringContaining("proposed"), expect.stringContaining("executed")]);
    expect(about(other.toBase58())).toEqual([{ subject: expect.stringContaining("unknown value"), body: expect.objectContaining({ inMint: payer.toBase58(), inMax: "5" }) }]); expect(watcher.pending.size).toBe(0);
    expect(w.chain.getAccountInfoAndContext).not.toHaveBeenCalled();
  });
  it("keeps the transaction queued while the pocket account cannot be read", async () => {
    const w = setup([propose(pocket)], cut); w.chain.getAccountInfoAndContext.mockRejectedValueOnce(new Error("outage")).mockResolvedValue(account({ id: 6n, proposedSlot: 1n }));
    const watcher = w.start(); await expect(watcher.tick()).rejects.toThrow(/outage/); expect(w.db.count()).toBe(1); expect(w.alerts).toEqual([]);
    await watcher.tick(); expect(w.alerts).toHaveLength(1);
  });
});

describe("transactions no provider returns whole", () => {
  const unknown = executeChangeIx(payer, pocket); unknown.data = Buffer.from(eventDisc("not an instruction"));
  it("stops, names the transaction, and continues once the operator supplies its log", async () => {
    const w = setup([unknown], cut), warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const watcher = w.start(); await expect(watcher.tick()).rejects.toThrow(/transaction A cannot be read: transaction calls an unknown/);
    expect(watcher.status.lastError).toContain("transaction A"); expect(w.db.count()).toBe(1); expect(watcher.ready()).toBe(false);
    const resumed = w.start({ logOverrides: new Map([["A", [{ kind: "ChangeExecuted", pocket: address }]]]) }); await resumed.tick();
    expect(w.alerts.map(a => a.body.pocket)).toEqual([address]); expect(w.db.snapshot().cursor).toBe("A"); expect(warn.mock.calls[0]![0]).toContain("transaction A");
  });
  it("takes a proposal's slot from the transaction when its log was supplied", async () => {
    const signature = bs58.encode(randomBytes(64)), w = setup([naming(POCKET)], []), events = parseLogOverrides(JSON.stringify({ [signature]: proposalLogs })).get(signature)!; vi.spyOn(console, "warn").mockImplementation(() => {});
    const watcher = w.start({ logOverrides: new Map([["A", events]]) }); await watcher.tick(); expect(w.alerts[0]!.body).toMatchObject(waits); expect(watcher.pending.snapshot()).toMatchObject([{ changeId: "3", proposedSlot: "1" }]);
  });
  it("names a transaction whose version the RPC client cannot parse", async () => {
    const w = setup([naming(POCKET)], []); w.chain.getTransaction.mockRejectedValue(Object.assign(new Error("RPC request rejected"), { code: -32015 }));
    await expect(w.start().tick()).rejects.toThrow(/transaction A cannot be read: its version/);
  });
  it("refuses a log that says the pocket program failed in a successful transaction", async () => {
    const w = setup([propose(pocket)], [`Program ${POCKET.toBase58()} invoke [1]`, `Program ${POCKET.toBase58()} failed: custom program error: 0x1`]);
    await expect(w.start().tick()).rejects.toThrow(/inconsistent/); expect(w.db.count()).toBe(1);
  });
});
