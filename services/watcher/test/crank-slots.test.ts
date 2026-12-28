/**
 * The crank against a chain whose processed, confirmed and finalized slots run apart, as on a real
 * cluster: a read below its `minContextSlot` is refused, and a packet is only seen once it lands.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { DUE, world } from "./fixture.js";

const clean: (() => void)[] = [];
afterEach(() => { for (const fn of clean.reverse()) fn(); clean.length = 0; });

/** Slot and block height advance together here; `lag` is how far each level trails the processed one. */
function cluster(lag = { processed: 0, confirmed: 2, finalized: 32 }) {
  const w = world(), pocket = w.pocket.toBase58(), sent: string[] = [], landed = new Map<string, number>(), blockhashes = new Map<string, number>();
  let now = DUE + 900, drop = false; clean.push(w.cleanup);
  const at = (level: keyof typeof lag, minimum = 0) => {
    const slot = now - lag[level];
    if (slot < minimum) throw Object.assign(new Error("Minimum context slot has not been reached"), { code: -32016 });
    return slot;
  };
  const account = w.chain.getAccountInfoAndContext.getMockImplementation()!;
  w.chain.getSlot.mockImplementation((async (level: "confirmed") => at(level)) as any);
  w.chain.getAccountInfoAndContext.mockImplementation((async (address: any, c: any) => {
    const slot = at(c.commitment, c.minContextSlot); w.slot(slot); return { ...await account(address), context: { slot } }; // The clock account names that slot too.
  }) as any);
  w.chain.getLatestBlockhashAndContext.mockImplementation((async (c: any) => {
    const slot = at(c.commitment, c.minContextSlot), blockhash = bs58.encode(Buffer.alloc(32, blockhashes.size + 1));
    blockhashes.set(blockhash, slot + 150); return { context: { slot }, value: { blockhash, lastValidBlockHeight: slot + 150 } };
  }) as any);
  w.chain.getFeeForMessage.mockImplementation((async (_: unknown, level: "confirmed") => ({ context: { slot: at(level) }, value: 5000 })) as any);
  w.chain.getSignatureStatuses.mockImplementation((async ([signature]: string[]) => {
    const slot = landed.get(signature!), seen = slot !== undefined && slot <= at("processed");
    return { context: { slot: at("processed") }, value: [seen ? { slot, confirmations: 1, err: null, confirmationStatus: slot <= at("finalized") ? "finalized" : slot <= at("confirmed") ? "confirmed" : "processed" } : null] };
  }) as any);
  w.chain.getBlockHeight.mockImplementation((async (c: any) => at(c.commitment, c.minContextSlot)) as any);
  w.chain.isBlockhashValid.mockImplementation((async (hash: string, c: any) => { const slot = at(c.commitment, c.minContextSlot); return { context: { slot }, value: slot <= blockhashes.get(hash)! }; }) as any);
  w.chain.sendRawTransaction.mockImplementation((async (bytes: Uint8Array, c: any) => {
    at(c.preflightCommitment, c.minContextSlot); const signature = bs58.encode(Transaction.from(bytes).signature!);
    sent.push(Buffer.from(bytes).toString("base64")); if (!drop) landed.set(signature, now + 1); return signature;
  }) as any);
  w.chain.confirmTransaction.mockImplementation((async ({ signature }: { signature: string }) => {
    if (!landed.has(signature)) throw new Error("not confirmed in time");
    now = Math.max(now, landed.get(signature)! + lag.confirmed); return { value: { err: null }, context: { slot: at("confirmed") } };
  }) as any);
  return { ...w, address: pocket, sent, advance: (slots: number) => { now += slots; }, dropping: (value: boolean) => { drop = value; } };
}

describe("crank delivery with separate processed, confirmed and finalized slots", () => {
  it("sends a dropped packet again, byte for byte, until it lands", async () => {
    const c = cluster(), journal = c.open(), cranker = c.cranker(journal); c.dropping(true);
    await expect(cranker.execute(c.address)).rejects.toThrow(/not confirmed/); c.advance(25);
    await expect(cranker.execute(c.address)).rejects.toThrow(/not confirmed/); c.advance(25); c.dropping(false);
    await cranker.execute(c.address);
    expect(c.sent).toHaveLength(3); expect(new Set(c.sent).size).toBe(1);
    expect(journal.get(c.address)).toMatchObject({ state: "confirmed", attempt: 1 }); expect(journal.spent()).toBe(5000);
  });

  it("stops sending an expired packet, then replaces it once its expiry is final", async () => {
    const c = cluster(), journal = c.open(), cranker = c.cranker(journal); c.dropping(true);
    await expect(cranker.execute(c.address)).rejects.toThrow(/not confirmed/); const first = journal.get(c.address)!;
    c.advance(151); await cranker.execute(c.address); // Past expiry at confirmed, about 32 slots before that is final.
    expect(c.sent).toHaveLength(1); expect(journal.get(c.address)).toMatchObject({ state: "pending", attempt: 1 });
    c.advance(35); c.dropping(false); await cranker.execute(c.address);
    const second = journal.get(c.address)!; expect(second).toMatchObject({ state: "confirmed", attempt: 2 }); expect(second.packet.signature).not.toBe(first.packet.signature);
    expect(c.sent).toHaveLength(2); expect(journal.spent()).toBe(10_000);
  });

  it("follows a landed packet to finality without sending it again", async () => {
    const c = cluster(), journal = c.open(), cranker = c.cranker(journal); await cranker.execute(c.address);
    expect(journal.get(c.address)!.state).toBe("confirmed"); await cranker.execute(c.address); expect(journal.get(c.address)!.state).toBe("confirmed");
    c.advance(40); await cranker.execute(c.address); expect(journal.get(c.address)!.state).toBe("finalized"); expect(c.sent).toHaveLength(1);
  });

  it("keeps waiting while a provider's finalized view is far behind, without spending again", async () => {
    const c = cluster({ processed: 0, confirmed: 2, finalized: 120 }), journal = c.open(), cranker = c.cranker(journal); c.dropping(true);
    await expect(cranker.execute(c.address)).rejects.toThrow(/not confirmed/); c.advance(200); await cranker.execute(c.address); await cranker.execute(c.address);
    expect(c.sent).toHaveLength(1); expect(journal.spent()).toBe(5000); expect(vi.mocked(c.chain.isBlockhashValid)).not.toHaveBeenCalled();
  });
});
