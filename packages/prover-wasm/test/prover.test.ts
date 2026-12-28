import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createProver } from "../src/index.js";

const fullProve = vi.hoisted(() => vi.fn(async () => ({ proof: {}, publicSignals: [] })));
vi.mock("snarkjs", () => ({ groth16: { fullProve } }));

const bytes = new Uint8Array([1, 2, 3]);
const hash = createHash("sha256").update(bytes).digest("hex");
const artifacts = { wasmUrl: "https://artifacts.test/circuit.wasm", zkeyUrl: "https://artifacts.test/circuit.zkey" };
const fetchFn = vi.fn(async () => new Response(bytes));

beforeEach(() => { fullProve.mockClear(); fetchFn.mockClear(); });

describe("prover artifact integrity", () => {
  it("checks the configured hash even when another circuit cached the same URL", async () => {
    const prover = createProver({
      login: artifacts,
      owner: { ...artifacts, wasmSha256: "00".repeat(32), zkeySha256: hash },
      fetchFn: fetchFn as typeof fetch,
    });
    await prover.prove("login", {});
    await expect(prover.prove("owner", {})).rejects.toThrow(/integrity check failed/);
    expect(fullProve).toHaveBeenCalledTimes(1);
  });

  it("shares verified downloads, refuses malformed pins, and retries failed downloads", async () => {
    let fail = true;
    const fetchRetry = vi.fn(async () => {
      if (fail) throw new Error("offline");
      return new Response(bytes);
    });
    const pinned = { ...artifacts, wasmSha256: hash, zkeySha256: hash };
    const prover = createProver({ login: pinned, owner: { ...pinned, wasmSha256: "" }, fetchFn: fetchRetry as typeof fetch });
    await expect(prover.prove("login", {})).rejects.toThrow(/offline/);
    fail = false;
    await Promise.all([prover.prove("login", {}), prover.prove("login", {})]);
    expect(fetchRetry).toHaveBeenCalledTimes(4); // failed pair + one shared retry pair
    await expect(prover.prove("owner", {})).rejects.toThrow(/invalid SHA-256/);
    expect(fullProve).toHaveBeenCalledTimes(2);
  });
});

describe("downloads", () => {
  it("joins a body that arrives in pieces and checks the whole of it", async () => {
    const pieces = () => new Response(new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, 1)); c.enqueue(bytes.slice(1)); c.close(); } }));
    const pinned = { ...artifacts, wasmSha256: hash, zkeySha256: hash };
    await createProver({ login: pinned, fetchFn: (async () => pieces()) as unknown as typeof fetch }).prove("login", {});
    expect((fullProve.mock.calls as unknown[][])[0]![1]).toEqual(bytes);
  });

  it("gives up on a server that stops sending, before or during the body", async () => {
    vi.useFakeTimers();
    try {
      const silent = () => new Promise<Response>(() => undefined);
      const halfway = async () => new Response(new ReadableStream({ start(c) { c.enqueue(bytes); } }));
      for (const answer of [silent, halfway]) {
        const signals: AbortSignal[] = [];
        const fetchStalled = ((_url: string, init: RequestInit) => { signals.push(init.signal!); return answer(); }) as unknown as typeof fetch;
        const failed = createProver({ login: artifacts, fetchFn: fetchStalled }).prove("login", {}).catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(31_000);
        expect(String(await failed)).toMatch(/nothing received for 30 s/);
        expect(signals.every((s) => s.aborted)).toBe(true);
      }
      expect(fullProve).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});

describe("login-only configuration", () => {
  it("needs no owner artifacts, and refuses an owner proof clearly without downloading", async () => {
    const prover = createProver({ login: { ...artifacts, wasmSha256: hash, zkeySha256: hash }, fetchFn: fetchFn as typeof fetch });
    await prover.prove("login", {});
    expect(fetchFn).toHaveBeenCalledTimes(2);
    await expect(prover.prove("owner", {})).rejects.toThrow("no owner circuit artifacts configured");
    await expect(prover.prove("__proto__" as never, {})).rejects.toThrow("unknown circuit");
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fullProve).toHaveBeenCalledTimes(1);
  });
});
