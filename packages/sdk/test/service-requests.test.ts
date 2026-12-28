/** Requests to the indexer, solver and RPC: retries, time limits, https, and errors that name nobody. */
import { describe, expect, it, vi } from "vitest";
import { RequestTimeoutError, bytesToHex, fieldToBytes32, toBase58 } from "@ghostlink/common";
import {
  GhostLink, IndexerRequestError, IntentSubmissionError, RelayerClient, WitnessPendingError, derivePocket, jsonRpcChainReader, softwareSession,
  type GhostLinkConfig,
} from "../src/index.js";
import { fixturePolicy } from "./fixture-policy.js";

const wallet = new Uint8Array(32).fill(3), walletText = toBase58(wallet);
const identity = { commitment: 5n };
const init = (config: Partial<GhostLinkConfig>) => GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin: "https://app.test",
  requests: { retryDelayMs: 1 }, ...config });
const never = () => new Promise<Response>(() => undefined);
/** Answers in turn; the last one repeats. */
const answers = (...list: (() => Response | Promise<Response>)[]) => {
  let n = 0;
  return vi.fn(async (_url: unknown, _init?: RequestInit) => list[Math.min(n++, list.length - 1)]!());
};
const roots = () => Response.json({ tree: "registry", roots: ["1"] });
const scanning = (status = 503) => () => Response.json({ error: `reconciling, asked for ${walletText}` }, { status });

describe("indexer reads", () => {
  it("repeats after a 503 or 429, the indexer's routine answers while it checks its history", async () => {
    const fetchFn = answers(scanning(503), scanning(429), roots);
    await expect((await init({ fetchFn })).roots("registry")).resolves.toMatchObject({ roots: ["1"] });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("gives up at its deadline, and does not repeat other answers", async () => {
    const busy = answers(scanning());
    await expect((await init({ fetchFn: busy, requests: { retryDelayMs: 1, retryForMs: 15 } })).roots("census")).rejects.toMatchObject({ status: 503 });
    expect(busy.mock.calls.length).toBeGreaterThan(1);
    for (const status of [400, 404, 500]) {
      const fetchFn = answers(scanning(status));
      await expect((await init({ fetchFn })).roots("census")).rejects.toMatchObject({ status });
      expect(fetchFn).toHaveBeenCalledOnce();
    }
  });

  it("limits how long one answer may take", async () => {
    const client = await init({ fetchFn: never as unknown as typeof fetch, requests: { timeoutMs: 10 } });
    await expect(client.roots("registry")).rejects.toBeInstanceOf(RequestTimeoutError);
    await expect(client.localWitness("registry", 1n)).rejects.toBeInstanceOf(RequestTimeoutError);
    await expect(jsonRpcChainReader("https://rpc.test", { fetchFn: never as unknown as typeof fetch, timeoutMs: 10 }).getSlot()).rejects.toBeInstanceOf(RequestTimeoutError);
  });

  it("waits through outages, not only through pending buckets", async () => {
    const binding = () => Response.json({ error: "not yet", completesAfterSlot: "300" }, { status: 404 });
    const other = () => Response.json({ commitment: bytesToHex(fieldToBytes32(6n)), leafIndex: 0 });
    const fetchFn = answers(() => { throw new TypeError("fetch failed"); }, scanning(500), binding, other);
    const client = await init({ fetchFn });
    // The final answer is a real one, so it ends the wait.
    await expect(client.witness({ identity, wallet, wait: { timeoutMs: 5_000, pollMs: 1 } })).rejects.toThrow(/different identity/);
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it("says which commitment a wallet registered, and none only when the indexer knows of none", async () => {
    const ask = async (answer: () => Response) => (await init({ fetchFn: answers(answer), requests: { retryDelayMs: 1, retryForMs: 5 } })).registeredCommitment(wallet);
    await expect(ask(() => Response.json({ commitment: bytesToHex(fieldToBytes32(6n)), leafIndex: 0 }))).resolves.toBe(6n);
    await expect(ask(scanning(404))).resolves.toBeNull();
    await expect(ask(scanning(503))).rejects.toMatchObject({ status: 503 });
    await expect(ask(() => Response.json({ commitment: "yes" }))).rejects.toThrow(/invalid registration/);
  });

  it("accepts a base address with a trailing slash", async () => {
    const fetchFn = answers(roots);
    await (await init({ indexer: "https://indexer.test/api/", fetchFn })).roots("registry");
    expect(fetchFn.mock.calls[0]![0]).toBe("https://indexer.test/api/roots/registry");
  });

  it("names neither the wallet, the path nor the server's text in an error message", async () => {
    const pending = () => Response.json({ completesAfterSlot: "300", error: walletText }, { status: 404 });
    for (const [answer, type] of [[scanning(500), IndexerRequestError], [scanning(404), IndexerRequestError], [pending, WitnessPendingError]] as const) {
      const client = await init({ fetchFn: answers(answer) });
      for (const call of [client.witness({ identity, wallet }), client.latestCensus(wallet, wallet)]) {
        const error = await call.catch((e: unknown) => e) as IndexerRequestError;
        expect(error).toBeInstanceOf(type);
        expect(error.path).toContain(walletText); // kept as a field, for the user's own screen
        expect(String(error)).not.toContain(walletText);
        expect(String(error)).not.toContain("/");
      }
    }
  });
});

describe("solver requests", () => {
  const signed = async (fetchFn: unknown) => {
    const client = await init({ solver: "https://solver.test/", fetchFn: fetchFn as typeof fetch });
    const pocket = derivePocket(23n, new Uint8Array(32).fill(1), fixturePolicy());
    return client.submitIntent(pocket, softwareSession(), { nonce: 1n, inMint: wallet, inMax: 10n, outMint: new Uint8Array(32).fill(4), outMin: 9n, deadlineSlot: 500n })
      .catch((e: unknown) => e) as Promise<IntentSubmissionError>;
  };

  it("tells a refusal from an answer that never came, and never repeats the order by itself", async () => {
    const refused = answers(() => Response.json({ error: "deadline passed" }, { status: 422 }));
    const refusal = await signed(refused);
    expect(refusal).toBeInstanceOf(IntentSubmissionError);
    expect(refusal).toMatchObject({ status: 422, serverMessage: "deadline passed" });
    expect(refusal.message).toMatch(/refused/);
    for (const [answer, status] of [[scanning(503), 503], [() => { throw new TypeError("fetch failed"); }, undefined]] as const) {
      const fetchFn = answers(answer);
      const lost = await signed(fetchFn);
      expect(lost).toMatchObject({ name: "IntentSubmissionError", status, intentHashHex: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(lost.message).toMatch(/may still go through.*intentStatus/);
      expect(fetchFn).toHaveBeenCalledOnce();
      expect(fetchFn.mock.calls[0]![0]).toBe("https://solver.test/intent");
    }
  });
});

describe("service addresses", () => {
  it("refuses plain http except on this machine, without repeating the address", async () => {
    const plain = "http://service.example/?key=abc123";
    for (const service of ["indexer", "relayer", "solver", "actions"] as const) {
      const error = await init({ [service]: plain }).catch((e: unknown) => e as Error);
      expect(String(error)).toMatch(new RegExp(`${service} must use https`));
      expect(String(error)).not.toContain("abc123");
      await expect(init({ [service]: "http://127.0.0.1:8787" })).resolves.toBeInstanceOf(GhostLink);
    }
    expect(() => jsonRpcChainReader(plain)).toThrow(/must use https/);
    expect(() => new RelayerClient(plain)).toThrow(/must use https/);
    expect(() => jsonRpcChainReader("http://localhost:8899")).not.toThrow();
  });
});
