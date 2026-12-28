/** A transaction that will not load is told apart from a provider that loads none. */
import { describe, expect, it, vi } from "vitest";
import { FailedReads, UnreadableTransactionError } from "../src/index.js";

function setup() {
  const getTransaction = vi.fn(async (_signature: string): Promise<any> => null), getSlot = vi.fn(async () => 1), outage = new Error("RPC pool unavailable");
  const reads = new FailedReads({ getTransaction, getSlot } as any, "finalized"), fail = (signature: string, times: number) => { for (let n = 0; n < times; n++) expect(reads.failed(signature, outage)).toBe(outage); };
  return { reads, getTransaction, getSlot, outage, fail };
}

describe("failed reads", () => {
  it("suspects a transaction only after three failures in a row", () => {
    const { reads, fail } = setup(); fail("A", 2); expect(reads.suspects("A")).toBe(false); fail("A", 1); expect(reads.suspects("A")).toBe(true); expect(reads.suspects("B")).toBe(false);
    fail("B", 1); expect(reads.suspects("A")).toBe(false); // The one before it loaded, or the provider lists others now.
  });
  it("names the transaction once the provider answered for the last one that loaded", async () => {
    const { reads, getTransaction, outage, fail } = setup(); reads.loaded("good"); fail("A", 3); reads.suspects("A"); await reads.test("saved");
    expect(getTransaction).toHaveBeenCalledExactlyOnceWith("good", { maxSupportedTransactionVersion: 0, commitment: "finalized" });
    expect(reads.failed("A", outage)).toEqual(new UnreadableTransactionError("A", "reading it failed 4 times in a row, although the RPC answers requests for others"));
    reads.suspects("A"); expect(reads.failed("A", outage)).toBe(outage); // Every time anew: an outage may have begun since.
  });
  it("blames no transaction while the provider answers for none", async () => {
    const { reads, getTransaction, outage, fail } = setup(); fail("A", 3); getTransaction.mockRejectedValue(outage);
    for (let n = 0; n < 5; n++) { reads.suspects("A"); await expect(reads.test("saved")).rejects.toBe(outage); fail("A", 1); }
  });
  it("asks for the current slot when no other transaction is known", async () => {
    const { reads, getTransaction, getSlot, outage, fail } = setup(); fail("A", 3); reads.suspects("A"); await reads.test(); expect(getTransaction).not.toHaveBeenCalled(); expect(getSlot).toHaveBeenCalledWith("finalized");
    expect(reads.failed("A", outage)).toBeInstanceOf(UnreadableTransactionError);
  });
  it("takes a refused transaction version for an answer and keeps a reason that is already known", async () => {
    const { reads, getTransaction, outage, fail } = setup(); getTransaction.mockRejectedValue(Object.assign(new Error("RPC request rejected"), { code: -32015 }));
    fail("A", 3); reads.suspects("A"); await reads.test("saved"); expect(reads.failed("A", outage)).toBeInstanceOf(UnreadableTransactionError);
    const known = new UnreadableTransactionError("A", "its log is cut"); expect(reads.failed("A", known)).toBe(known);
  });
});
