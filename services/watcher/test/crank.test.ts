import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Keypair, Transaction, SystemProgram, type PublicKey } from "@solana/web3.js";
import { TIMELOCK_MIN_SLOTS, TIMELOCK_SECS } from "@ghostlink/common";
import bs58 from "bs58";
import { CrankJournal } from "../src/journal.js";
import { DUE, PROPOSED_AT, clockAccount, world } from "./fixture.js";

const clean: (() => void)[] = [];
afterEach(() => { for (const fn of clean.reverse()) fn(); clean.length = 0; vi.restoreAllMocks(); });
const setup = (budget?: number) => { const w = world(budget); clean.push(w.cleanup); return w; };

describe("durable funded watcher", () => {
  it.each(["ack", "error"])("reuses one packet and charge after %s and watcher restart", async mode => {
    const w = setup(), j = w.open(), original = w.watcher(j), marker = "SYNTHETIC_CRANK_SECRET";
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    w.chain.sendRawTransaction.mockImplementation(async () => { if (mode === "error") throw new Error(marker); return bs58.encode(new Uint8Array(64).fill(8)); });
    await original.tick(); const saved = j.get(w.pocket.toBase58())!;
    expect(saved.state).toBe("pending"); expect(w.chain.confirmTransaction).not.toHaveBeenCalled();
    original.close(); j.close(); const reopened = w.open(), restored = w.watcher(reopened);
    await restored.tick();
    w.chain.sendRawTransaction.mockImplementation(async bytes => bs58.encode(Transaction.from(bytes).signature!));
    await restored.tick();
    expect(new Set(w.chain.sendRawTransaction.mock.calls.map(call => Buffer.from(call[0]).toString("base64"))).size).toBe(1);
    expect(w.chain.getLatestBlockhashAndContext).toHaveBeenCalledOnce();
    expect(reopened.spent()).toBe(5000); expect(reopened.get(w.pocket.toBase58())?.state).toBe("confirmed");
    expect(restored.pending.size).toBe(1); // Only the actual execution event clears pending/notifies.
    expect(JSON.stringify(log.mock.calls)).not.toContain(marker);
    expect(readFileSync(w.path).includes(saved.packet.rawBase64)).toBe(false);
  });

  it("commits before broadcast and recovers after a real child exits at that boundary", async () => {
    const w = setup(), j = w.open();
    // Obtain a valid packet, then use a separate child-owned journal for the crash boundary.
    await w.cranker(j).execute(w.pocket.toBase58());
    const record = j.get(w.pocket.toBase58())!, childPath = join(w.directory, "child.sqlite"), fixture = join(w.directory, "fixture.json");
    writeFileSync(fixture, JSON.stringify({ scope: w.scope, key: w.key.toString("hex"), record }));
    const module = pathToFileURL(join(process.cwd(), "dist/journal.js")).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { readFileSync } from 'node:fs'; import { CrankJournal } from ${JSON.stringify(module)};
      const f = JSON.parse(readFileSync(process.argv[1])); const j = new CrankJournal(process.argv[2], Buffer.from(f.key,'hex'), f.scope,
        {maximumFeeLamports:10000,totalBudgetLamports:20000});
      j.prepare(f.record.pocket,f.record.proposal,f.record.packet,5000); process.exit(23);
    `, fixture, childPath], { timeout: 5000, encoding: "utf8" });
    expect(child.status, child.stderr).toBe(23);
    const reopened = new CrankJournal(childPath, w.key, w.scope, { maximumFeeLamports: 10_000, totalBudgetLamports: 20_000 });
    clean.push(() => reopened.close());
    w.status(null); w.chain.sendRawTransaction.mockClear();
    await w.cranker(reopened).execute(w.pocket.toBase58());
    expect(Buffer.from(w.chain.sendRawTransaction.mock.calls[0]![0]).toString("base64")).toBe(record.packet.rawBase64);
    expect(reopened.spent()).toBe(5000);
  });

  it("atomically shares one packet and budget across competing journal handles", async () => {
    const w = setup(), a = w.open(), b = w.open();
    w.chain.confirmTransaction.mockRejectedValue(new Error("uncertain"));
    await Promise.allSettled([w.cranker(a).execute(w.pocket.toBase58()), w.cranker(b).execute(w.pocket.toBase58())]);
    expect(a.spent()).toBe(5000); expect(a.get(w.pocket.toBase58())?.packet).toEqual(b.get(w.pocket.toBase58())?.packet);
    expect(w.chain.sendRawTransaction.mock.calls.length).toBeGreaterThan(0);
    expect(new Set(w.chain.sendRawTransaction.mock.calls.map(call => Buffer.from(call[0]).toString("base64"))).size).toBe(1);
  });

  it("refuses a validly signed journal packet containing any instruction other than the expected crank", async () => {
    const w = setup(), j = w.open(), blockhash = Keypair.generate().publicKey.toBase58();
    const tx = new Transaction({ feePayer: w.payer.publicKey, recentBlockhash: blockhash }).add(
      SystemProgram.transfer({ fromPubkey: w.payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }));
    tx.sign(w.payer);
    j.prepare(w.pocket.toBase58(), "synthetic", { rawBase64: tx.serialize().toString("base64"), signature: bs58.encode(tx.signature!),
      blockhash, minContextSlot: DUE, lastValidBlockHeight: 200 }, 5000);
    await expect(w.cranker(j).execute(w.pocket.toBase58())).rejects.toThrow(/identity mismatch/);
    expect(w.chain.sendRawTransaction).not.toHaveBeenCalled();
  });

  it("drains the active tick without admitting new funded work", async () => {
    const w = setup(), watcher = w.watcher();
    let complete!: () => void;
    w.chain.confirmTransaction.mockImplementationOnce(() => new Promise(resolve => {
      complete = () => resolve({ value: { err: null }, context: { slot: DUE } });
    }));
    const active = watcher.tick();
    await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
    watcher.drain(); expect(watcher.idle).toBe(false);
    await watcher.tick(); complete(); await active;
    expect(watcher.idle).toBe(true); await watcher.tick();
    expect(w.chain.sendRawTransaction).toHaveBeenCalledOnce();
  });

  it("reserves again only after finalized expiry with the same pending proposal; cap survives restart", async () => {
    const w = setup(10_000), j = w.open();
    w.chain.sendRawTransaction.mockRejectedValue(new Error("lost"));
    await expect(w.cranker(j).execute(w.pocket.toBase58())).rejects.toThrow();
    const first = j.get(w.pocket.toBase58())!;
    w.expire(); await expect(w.cranker(j).execute(w.pocket.toBase58())).rejects.toThrow();
    expect(j.get(w.pocket.toBase58())!.packet.signature).not.toBe(first.packet.signature); expect(j.spent()).toBe(10_000);
    j.close(); const reopened = w.open();
    w.chain.getBlockHeight.mockResolvedValue(1000); w.slot(DUE + 1099);
    await expect(w.cranker(reopened).execute(w.pocket.toBase58())).rejects.toThrow(/budget/);
    expect(w.chain.sendRawTransaction).toHaveBeenCalledTimes(2); expect(reopened.spent()).toBe(10_000);
  });

  it("closes a moot attempt only after proven expiry, keeps its fee, and then cranks the replacing proposal", async () => {
    const w = setup(), j = w.open(), pocket = w.pocket.toBase58();
    w.chain.sendRawTransaction.mockRejectedValue(new Error("lost"));
    await expect(w.cranker(j).execute(pocket)).rejects.toThrow();
    const first = j.get(pocket)!;
    w.propose({ id: 2n }); // Cancelled by the owner, who then proposed the same change again.
    await w.cranker(j).execute(pocket); // Blockhash still valid: the old packet could land and keeps blocking.
    expect(j.get(pocket)).toMatchObject({ state: "pending", proposal: first.proposal }); expect(j.outstanding()).toEqual([pocket]);
    w.chain.isBlockhashValid.mockResolvedValueOnce({ context: { slot: DUE + 299 }, value: true });
    w.expire();
    await expect(w.cranker(j).execute(pocket)).rejects.toThrow(/conflicting/); // Contradictory expiry evidence still refuses.
    expect(j.get(pocket)!.state).toBe("pending");
    w.chain.sendRawTransaction.mockImplementation(async bytes => bs58.encode(Transaction.from(bytes).signature!));
    await w.cranker(j).execute(pocket);
    const next = j.get(pocket)!;
    expect(next.proposal).not.toBe(first.proposal); expect(next).toMatchObject({ attempt: 1, state: "confirmed" });
    expect(j.spent()).toBe(10_000); // The superseded attempt's fee is never refunded.
    expect(w.chain.sendRawTransaction).toHaveBeenCalledTimes(2);
    expect(new Set(w.chain.sendRawTransaction.mock.calls.map(call => Buffer.from(call[0]).toString("base64"))).size).toBe(2);
  });

  it("closes an attempt made moot by the owner as superseded without a send, refund or blocked admission", async () => {
    const w = setup(), j = w.open(), pocket = w.pocket.toBase58();
    w.chain.sendRawTransaction.mockRejectedValue(new Error("preflight: change already executed"));
    await expect(w.cranker(j).execute(pocket)).rejects.toThrow();
    const first = j.get(pocket)!;
    w.propose(undefined); w.expire(); // No proposal remains and the status history is absent.
    await w.cranker(j).execute(pocket);
    expect(j.get(pocket)).toMatchObject({ state: "superseded", proposal: first.proposal, packet: first.packet, fee: 5000 });
    expect(j.outstanding()).toEqual([]); expect(j.spent()).toBe(5000);
    await w.cranker(j).execute(pocket);
    expect(w.chain.sendRawTransaction).toHaveBeenCalledOnce(); expect(w.chain.getLatestBlockhashAndContext).toHaveBeenCalledOnce();
    const watcher = w.watcher(j); await watcher.tick(); // The funded tick no longer revisits the closed attempt.
    expect(j.get(pocket)!.state).toBe("superseded"); expect(w.chain.sendRawTransaction).toHaveBeenCalledOnce();
  });

  it.each(["time", "slots"])("signs, reserves and sends nothing while the %s of the timelock have not passed", async missing => {
    const w = setup(), j = w.open(), pocket = w.pocket.toBase58(), at = PROPOSED_AT + TIMELOCK_SECS, from = Number(TIMELOCK_MIN_SLOTS) + 1;
    w.time(missing === "time" ? at - 1n : at + 10n ** 6n); w.slot(missing === "slots" ? from - 1 : from + 10 ** 6);
    await w.cranker(j).execute(pocket); const watcher = w.watcher(j); await watcher.tick(); expect(watcher.pending.size).toBe(1);
    expect(w.chain.getLatestBlockhashAndContext).not.toHaveBeenCalled(); expect(w.chain.sendRawTransaction).not.toHaveBeenCalled(); expect(j.get(pocket)).toBeUndefined(); expect(j.spent()).toBe(0);
    w.time(at); w.slot(from); await w.cranker(j).execute(pocket); expect(w.chain.sendRawTransaction).toHaveBeenCalledOnce();
  });

  it("does not execute a change that was cancelled and proposed again before the new one's own waits are over", async () => {
    const w = setup(), j = w.open(); w.propose({ id: 2n, executableAt: PROPOSED_AT + TIMELOCK_SECS + 60n, proposedSlot: 150n }); // The watcher still expects change 1.
    const watcher = w.watcher(j); await watcher.tick(); expect(watcher.pending.snapshot()).toMatchObject([{ changeId: "1" }]);
    expect(w.chain.sendRawTransaction).not.toHaveBeenCalled(); expect(j.spent()).toBe(0);
  });

  it("asks the clock account for a state at least as new as the pocket it read, and waits if there is none", async () => {
    const w = setup(), j = w.open(), pocket = w.pocket.toBase58(), read = w.chain.getAccountInfoAndContext.getMockImplementation()!;
    w.chain.getAccountInfoAndContext.mockImplementation(async (address: PublicKey, config: any) => address.equals(w.pocket) ? read(address, config) : { context: { slot: DUE }, value: clockAccount(DUE - 1, PROPOSED_AT * 2n) });
    await expect(w.cranker(j).execute(pocket)).rejects.toThrow(/stale clock/); expect(j.spent()).toBe(0);
    expect(w.chain.getAccountInfoAndContext.mock.calls.at(-1)![1]).toEqual({ commitment: "confirmed", minContextSlot: DUE });
  });

  it("waits for open positions before a policy change, which the pocket would refuse", async () => {
    const w = setup(), j = w.open(), pocket = w.pocket.toBase58(); w.propose({ change: { policy: w.policy } }); w.positions(true);
    await w.cranker(j).execute(pocket); expect(w.chain.sendRawTransaction).not.toHaveBeenCalled(); expect(j.spent()).toBe(0);
    w.positions(false); await w.cranker(j).execute(pocket); expect(w.chain.sendRawTransaction).toHaveBeenCalledOnce();
  });

  it("refuses wrong genesis/payer, stale RPC and invalid or excessive fees before sending", async () => {
    const w = setup(), j = w.open();
    expect(() => new CrankJournal(w.path, w.key, { ...w.scope, payer: Keypair.generate().publicKey.toBase58() }, { maximumFeeLamports: 1, totalBudgetLamports: 1 })).toThrow();
    w.chain.getGenesisHash.mockResolvedValueOnce(Keypair.generate().publicKey.toBase58());
    await expect(w.cranker(j).execute(w.pocket.toBase58())).rejects.toThrow(/genesis/);
    for (const fee of [null, 10_001, -1, NaN]) {
      w.chain.getFeeForMessage.mockResolvedValueOnce({ context: { slot: DUE }, value: fee });
      await expect(w.cranker(j).execute(w.pocket.toBase58())).rejects.toThrow();
    }
    w.chain.getAccountInfoAndContext.mockResolvedValueOnce({ context: { slot: 0 }, value: null! });
    await expect(w.cranker(j).execute(w.pocket.toBase58())).rejects.toThrow(/stale/);
    expect(w.chain.sendRawTransaction).not.toHaveBeenCalled(); expect(j.spent()).toBe(0);
  });

  it("does not broadcast after journal persistence fails or confirmation was already observed", async () => {
    const w = setup(), j = w.open();
    const fault = new DatabaseSync(w.path);
    fault.exec("CREATE TRIGGER fail_crank BEFORE INSERT ON cranks BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await expect(w.cranker(j).execute(w.pocket.toBase58())).rejects.toThrow(/disk full/);
    expect(w.chain.sendRawTransaction).not.toHaveBeenCalled(); expect(j.spent()).toBe(0);
    fault.exec("DROP TRIGGER fail_crank"); fault.close();
    await w.cranker(j).execute(w.pocket.toBase58());
    w.status(null); await w.cranker(j).execute(w.pocket.toBase58());
    expect(j.get(w.pocket.toBase58())?.state).toBe("confirmed"); expect(w.chain.sendRawTransaction).toHaveBeenCalledOnce();
    w.status({ slot: DUE, confirmations: null, err: { InstructionError: [0, "Custom"] }, confirmationStatus: "finalized" });
    await w.cranker(j).execute(w.pocket.toBase58()); await w.cranker(j).execute(w.pocket.toBase58());
    expect(j.get(w.pocket.toBase58())?.state).toBe("failed"); expect(w.chain.sendRawTransaction).toHaveBeenCalledOnce();
  });
});
