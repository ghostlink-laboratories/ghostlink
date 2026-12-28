import { afterEach, describe, expect, it, vi } from "vitest";
import { RequestTimeoutError, assertSecureUrl, getJson, joinUrl, requestJson, withDeadline } from "../src/index.js";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const never = () => new Promise<never>(() => undefined);
const fetchOf = (...answers: (Response | (() => Promise<Response>))[]) => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = answers[Math.min(calls.length, answers.length) - 1]!;
    return typeof next === "function" ? next() : next.clone();
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
};
const busy = (status: number, headers: Record<string, string> = {}) => Response.json({ error: "not now" }, { status, headers });

describe("joinUrl", () => {
  it("joins with exactly one slash however the base ends", () => {
    for (const base of ["https://i.example/api", "https://i.example/api/", "https://i.example/api///"]) {
      expect(joinUrl(base, "/roots/census")).toBe("https://i.example/api/roots/census");
    }
  });
});

describe("assertSecureUrl", () => {
  it("accepts https anywhere, and http only on this machine", () => {
    for (const url of ["https://i.example", "https://i.example:8443/api/", "http://localhost:8787", "http://site.localhost:3000",
      "http://127.0.0.1:8787", "http://127.0.0.2", "http://[::1]:8787", "/indexer"]) {
      expect(() => assertSecureUrl(url, "indexer")).not.toThrow();
    }
    for (const url of ["http://i.example", "http://10.0.0.5:8787", "http://indexer:8787", "http://localhost.example", "http://127.0.0.1.example",
      "ws://localhost", "ftp://i.example", "//i.example", "/\\i.example", "i.example", "", undefined as never]) {
      expect(() => assertSecureUrl(url, "indexer")).toThrow(/^indexer must/);
    }
  });
  it("does not repeat the address, which may hold an access key", () => {
    expect(() => assertSecureUrl("http://rpc.example/?api-key=abc123", "RPC")).toThrow(/^(?!.*abc123)/);
  });
});

describe("withDeadline", () => {
  it("stops waiting and aborts work that never answers", async () => {
    vi.useFakeTimers();
    let aborted = false;
    const waiting = withDeadline((signal) => { signal.addEventListener("abort", () => { aborted = true; }); return never(); }, 1_000)
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await waiting).toBeInstanceOf(RequestTimeoutError);
    expect(aborted).toBe(true);
    await expect(withDeadline(async () => 7, 1_000)).resolves.toBe(7);
    await expect(withDeadline(async () => 7, 0)).rejects.toThrow(/timeoutMs/);
  });
  it("covers a body that never ends, not only the headers", async () => {
    vi.useFakeTimers();
    const { fetchFn } = fetchOf(async () => ({ ok: true, status: 200, headers: new Headers(), json: never }) as unknown as Response);
    const waiting = requestJson(fetchFn, "https://i.example/x", {}, 500).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(500);
    expect(await waiting).toBeInstanceOf(RequestTimeoutError);
  });
});

describe("getJson", () => {
  it("repeats after 503 and 429 with a growing, randomised pause", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(1);
    const { fetchFn, calls } = fetchOf(busy(503), busy(429), busy(503), Response.json({ fine: true }));
    const answer = getJson(fetchFn, "https://i.example/x", { retryDelayMs: 100, retryForMs: 5_000 });
    await vi.advanceTimersByTimeAsync(99);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    random.mockReturnValue(0); // the shortest pause is half the delay, now 200 ms
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(200);
    expect(await answer).toEqual({ ok: true, status: 200, body: { fine: true } });
    expect(calls).toHaveLength(4);
  });
  it("gives up at its deadline with the last answer, and honours Retry-After", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);
    const down = fetchOf(busy(503));
    const last = getJson(down.fetchFn, "https://i.example/x", { retryDelayMs: 100, retryForMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await last).toMatchObject({ ok: false, status: 503, body: { error: "not now" } });
    expect(down.calls).toHaveLength(4); // at 0, 100, 300 and 700 ms
    const asked = fetchOf(busy(429, { "retry-after": "2" }), Response.json(1));
    const answer = getJson(asked.fetchFn, "https://i.example/x", { retryDelayMs: 100, retryForMs: 5_000 });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(asked.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await answer).toMatchObject({ body: 1 });
    // A wait longer than the deadline is not worth starting.
    const long = fetchOf(busy(503, { "retry-after": "60" }));
    expect(await getJson(long.fetchFn, "https://i.example/x", { retryForMs: 1_000 })).toMatchObject({ status: 503 });
    expect(long.calls).toHaveLength(1);
  });
  it("never repeats other answers, transport failures or a disabled retry", async () => {
    for (const status of [400, 404, 500, 502]) {
      const one = fetchOf(busy(status));
      expect(await getJson(one.fetchFn, "https://i.example/x")).toMatchObject({ status });
      expect(one.calls).toHaveLength(1);
    }
    const off = fetchOf(busy(503));
    await getJson(off.fetchFn, "https://i.example/x", { retryForMs: 0 });
    expect(off.calls).toHaveLength(1);
    const failing = fetchOf(async () => { throw new TypeError("fetch failed"); });
    await expect(getJson(failing.fetchFn, "https://i.example/x")).rejects.toThrow("fetch failed");
    expect(failing.calls).toHaveLength(1);
  });
});
