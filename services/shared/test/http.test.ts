/** The HTTP kit's hardening: bounded bodies, preflight, status mapping. */
import { describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { request, type ClientRequest } from "node:http";
import { connect } from "node:net";
import bs58 from "bs58";
import { HttpError, RateLimiter, Router, Semaphore, badRequest, clientIp, decodeBase58 } from "../src/index.js";
import type { IncomingMessage } from "node:http";

async function withRouter<T>(router: Router, fn: (base: string) => Promise<T>): Promise<T> {
  const server = router.server();
  server.listen(0);
  await once(server, "listening");
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

describe("router", () => {
  it.each(["development", "production"])("keeps unexpected errors and request values private by default in %s", async (mode) => {
    vi.stubEnv("NODE_ENV", mode);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const marker = "SYNTHETIC_PROVIDER_AND_REQUEST_SECRET";
    try {
      const guarded = new Router();
      guarded.get("/rpc/:value", async () => { throw new Error(`provider https://example.invalid/${marker}?api-key=${marker}`); });
      await withRouter(guarded, async (base) => {
        const response = await fetch(`${base}/rpc/${marker}?token=${marker}`, { headers: { authorization: marker } });
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: "internal error" });
        expect(log).toHaveBeenCalled();
        expect(JSON.stringify(log.mock.calls)).not.toContain(marker);
      });
    } finally { log.mockRestore(); vi.unstubAllEnvs(); }
  });

  it("bounds bodies before parsing and retains capacity until disconnected work actually finishes", async () => {
    let release!: () => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const router = new Router({ maxInFlight: 1 });
    router.post("/body", async () => ({ json: { ok: true } }));
    router.get("/hold", async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); return { json: {} }; });
    router.get("/ok", async () => ({ json: {} }));
    const server = router.server(); server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); if (!address || typeof address === "string") throw new Error();
    const url = `http://127.0.0.1:${address.port}`;
    const incoming = once(server, "request");
    const slow = request(`${url}/body`, { method: "POST", headers: { "content-length": "100" } });
    slow.on("error", () => {}); slow.flushHeaders();
    const [raw] = await incoming;
    try {
      expect((await fetch(`${url}/ok`)).status).toBe(200); // An unfinished body never holds a handler's slot.
      const closed = new Promise<void>(resolve => raw.once("close", resolve)); slow.destroy(); await closed;
      await new Promise(resolve => setImmediate(resolve));
      const controller = new AbortController();
      const held = fetch(`${url}/hold`, { signal: controller.signal }).catch(() => {});
      await started; controller.abort(); await held;
      expect((await fetch(`${url}/ok`)).status).toBe(503);
      release(); await new Promise(resolve => setImmediate(resolve));
      expect((await fetch(`${url}/ok`)).status).toBe(200);
    } finally { slow.destroy(); release?.(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  /** A POST whose body never finishes, from the client a trusted proxy names. */
  async function unfinished(url: string, client: string, open: ClientRequest[]): Promise<number | undefined> {
    const req = request(`${url}/body`, { method: "POST", headers: { "content-length": "100", "x-forwarded-for": client }, agent: false });
    req.on("error", () => {}); open.push(req); req.write("{");
    return Promise.race([once(req, "response").then(([response]) => { response.resume(); return response.statusCode as number; }),
      new Promise<undefined>(resolve => setTimeout(resolve, 150))]);
  }
  it("limits unfinished bodies per client and always answers health routes", async () => {
    const router = new Router({ maxInFlight: 4, maxBodiesPerClient: 2, trustProxy: true });
    let hold!: () => void; const held = new Promise<void>(resolve => { hold = resolve; });
    router.post("/body", async () => ({ json: {} })).post("/hold", async () => { await held; return { json: {} }; });
    router.get("/health", async () => ({ json: {} })).get("/ready", async () => ({ json: {} })).get("/other", async () => ({ json: {} }));
    const open: ClientRequest[] = [];
    await withRouter(router, async url => {
      const post = async (client: string, path = "/body") => (await fetch(url + path, { method: "POST", body: "{}", headers: { "x-forwarded-for": client } })).status;
      try {
        expect(await Promise.all([1, 2, 3].map(() => unfinished(url, "203.0.113.1", open)))).toEqual([undefined, undefined, 429]);
        expect(await post("203.0.113.1")).toBe(429); expect(await post("203.0.113.2")).toBe(200);
        // Four handlers busy: other work waits its turn, health does not.
        const busy = Array.from({ length: 4 }, () => post("203.0.113.3", "/hold"));
        await new Promise(resolve => setTimeout(resolve, 100));
        expect([await post("203.0.113.2"), (await fetch(`${url}/other`)).status]).toEqual([503, 503]);
        for (const path of ["/health", "/ready"]) expect((await fetch(url + path)).status, path).toBe(200);
        hold(); expect(await Promise.all(busy)).toEqual([200, 200, 200, 200]);
        for (const req of open) req.destroy();
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(await post("203.0.113.1")).toBe(200); // Closing them frees the slots.
      } finally { hold(); for (const req of open) req.destroy(); }
    });
  });
  it("gives up on a body that does not arrive in time", async () => {
    const router = new Router({ bodyTimeoutMs: 60 }); router.post("/body", async () => ({ json: {} }));
    const open: ClientRequest[] = [];
    await withRouter(router, async url => {
      const started = performance.now();
      expect(await unfinished(url, "ignored", open)).toBe(408); expect(performance.now() - started).toBeLessThan(150);
      if (!open[0]!.destroyed) await once(open[0]!, "close");
      expect((await fetch(`${url}/body`, { method: "POST", body: "{}" })).status).toBe(200);
    });
  });
  it.each([false, true])("caps open connections per address only where the address is the client's own (trusted proxy: %s)", async trustProxy => {
    const router = new Router({ maxConnectionsPerClient: 3, trustProxy }); router.get("/health", async () => ({ json: {} }));
    const server = router.server(); server.listen(0, "127.0.0.1"); await once(server, "listening");
    const { port } = server.address() as { port: number };
    const sockets = Array.from({ length: 5 }, () => connect(port, "127.0.0.1").on("error", () => {}));
    try {
      await new Promise(resolve => setTimeout(resolve, 150));
      const count = () => new Promise<number>(resolve => server.getConnections((_, n) => resolve(n)));
      expect(await count()).toBe(trustProxy ? 5 : 3);
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    } finally { for (const socket of sockets) socket.destroy(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  const router = new Router({ maxBodyBytes: 1024, exposeErrors: false, onError: () => undefined });
  router.post("/echo", async ({ body }) => ({ json: { body } }));
  router.get("/boom", async () => {
    throw new Error("secret internals");
  });
  router.get("/teapot", async () => {
    throw new HttpError(418, "short and stout");
  });
  router.get("/bad", async () => {
    throw badRequest("nope");
  });
  router.get("/item/:id", async ({ params }) => ({ json: { id: params.id } }));

  it("rejects oversized and malformed bodies with 4xx", async () => {
    await withRouter(router, async (base) => {
      const big = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pad: "x".repeat(2048) }),
      });
      expect(big.status).toBe(413);
      const bad = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      });
      expect(bad.status).toBe(400);
      const ok = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ a: 1 }),
      });
      expect(await ok.json()).toEqual({ body: { a: 1 } });
    });
  });

  it("answers preflight for any registered path and maps errors to statuses", async () => {
    await withRouter(router, async (base) => {
      const pre = await fetch(`${base}/echo`, { method: "OPTIONS" });
      expect(pre.status).toBe(204);
      expect(pre.headers.get("access-control-allow-headers")).toContain("content-type");
      expect((await fetch(`${base}/nowhere`, { method: "OPTIONS" })).status).toBe(404);

      const boom = await fetch(`${base}/boom`);
      expect(boom.status).toBe(500);
      expect(await boom.json()).toEqual({ error: "internal error" });
      expect((await fetch(`${base}/teapot`)).status).toBe(418);
      expect((await fetch(`${base}/bad`)).status).toBe(400);
      expect((await fetch(`${base}/item/%E0%A4%A`)).status).toBe(400);
      expect((await fetch(`${base}/item/abc`, { method: "HEAD" })).status).toBe(200);
    });
  });

  it("returns 413 for an oversized chunked body before closing the connection", async () => {
    await withRouter(router, async (base) => {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(`${base}/echo`, { method: "POST", headers: { "transfer-encoding": "chunked" } }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        });
        req.on("error", reject);
        req.write("x".repeat(2048));
        req.end();
      });
      expect(status).toBe(413);
    });
  });
});

describe("base58 input", () => {
  it("accepts exactly the wanted number of bytes, and refuses longer text before decoding it", () => {
    for (const size of [32, 64]) {
      for (const fill of [0, 1, 255]) {
        const bytes = new Uint8Array(size).fill(fill);
        expect(decodeBase58(bs58.encode(bytes), size)).toEqual(bytes);
      }
      for (const wrong of [size - 1, size + 1]) expect(() => decodeBase58(bs58.encode(new Uint8Array(wrong).fill(255)), size)).toThrow("invalid base58 value");
    }
    for (const value of [undefined, null, 5, {}, "", "0OIl", "z".repeat(44)]) expect(() => decodeBase58(value, 32)).toThrow("invalid base58 value");
    const decode = vi.spyOn(bs58, "decode");
    try {
      for (const [length, size] of [[45, 32], [60_000, 32], [89, 64]] as const) expect(() => decodeBase58("z".repeat(length), size)).toThrow("invalid base58 value");
      expect(decode).not.toHaveBeenCalled();
    } finally { decode.mockRestore(); }
  });
});

describe("rate limiter and semaphore", () => {
  it("refuses new identities at capacity without evicting existing rate limits", () => {
    const limiter = new RateLimiter(2, 1000, 2);
    expect(limiter.allow("a", 0)).toBe(true);
    expect(limiter.allow("b", 1)).toBe(true);
    expect(limiter.allow("c", 2)).toBe(false);
    expect(limiter.allow("a", 3)).toBe(true);
    expect(limiter.allow("a", 4)).toBe(false);
    expect(limiter.allow("c", 1000)).toBe(true);
    expect(limiter.allow("x".repeat(257), 1001)).toBe(false);
  });

  it("rejects excess queued work without executing it", async () => {
    const sem = new Semaphore(1, 1);
    let release!: () => void, ran = false;
    const active = sem.run(() => new Promise<void>(resolve => { release = resolve; }));
    const waiting = sem.run(async () => {});
    try { await expect(sem.run(async () => { ran = true; })).rejects.toThrow("busy"); }
    finally { release(); await Promise.all([active, waiting]); }
    expect(ran).toBe(false);
  });
  it("limits per key per window and forgets old windows", () => {
    const limiter = new RateLimiter(2, 1000);
    expect(limiter.allow("a", 0)).toBe(true);
    expect(limiter.allow("a", 1)).toBe(true);
    expect(limiter.allow("a", 2)).toBe(false);
    expect(limiter.allow("b", 2)).toBe(true);
    expect(limiter.allow("a", 1001)).toBe(true);
  });

  it("runs at most N jobs at once", async () => {
    const sem = new Semaphore(2);
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        sem.run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 5));
          active -= 1;
        }),
      ),
    );
    expect(peak).toBe(2);
  });

  it("reserves a released slot for a queued job before a new arrival can take it", async () => {
    const sem = new Semaphore(1);
    let release!: () => void;
    let active = 0;
    let peak = 0;
    const first = sem.run(async () => {});
    const second = sem.run(async () => {
      active += 1; peak = Math.max(peak, active);
      await new Promise<void>((resolve) => { release = resolve; });
      active -= 1;
    });
    // The first job releases in the preceding microtask; the queued job's
    // continuation is still behind this arrival.
    await Promise.resolve();
    const third = sem.run(async () => { active += 1; peak = Math.max(peak, active); active -= 1; });
    await first;
    release();
    await Promise.all([second, third]);
    expect(peak).toBe(1);
  });
});

describe("clientIp", () => {
  const req = (xff: string | string[] | undefined, remoteAddress = "10.0.0.9") =>
    ({ headers: xff === undefined ? {} : { "x-forwarded-for": xff }, socket: { remoteAddress } }) as unknown as IncomingMessage;

  it("ignores X-Forwarded-For unless a trusted proxy is configured", () => {
    expect(clientIp(req("203.0.113.7"))).toBe("10.0.0.9");
  });

  it("uses the entry the trusted proxy appended, not a client-chosen one", () => {
    expect(clientIp(req("203.0.113.7"), true)).toBe("203.0.113.7");
    // A proxy that appends keeps whatever the client sent in front of the real address.
    expect(clientIp(req("1.1.1.1, 2.2.2.2, 203.0.113.7"), true)).toBe("203.0.113.7");
    expect(clientIp(req(["1.1.1.1", "203.0.113.7"]), true)).toBe("203.0.113.7");
  });

  it("treats one IPv6 /64 as one client, and an IPv4 client the same however it is written", () => {
    const same = (...addresses: string[]) => new Set(addresses.map(a => clientIp(req(undefined, a)))).size;
    expect(same("2001:db8:1:2::1", "2001:db8:1:2:ffff:eeee:dddd:cccc", "2001:0DB8:0001:0002::9", "2001:db8:1:2::1%eth0")).toBe(1);
    expect(same("2001:db8:1:2::1", "2001:db8:1:3::1", "2001:db8::1", "::1", "fe80::1")).toBe(5);
    expect(same("198.51.100.4", "::ffff:198.51.100.4", "::ffff:c633:6404")).toBe(1);
    expect(same("198.51.100.4", "::ffff:198.51.100.5")).toBe(2);
    for (const forwarded of ["[2001:db8:1:2::7]:4711", "2001:db8:1:2::8"]) expect(clientIp(req(forwarded), true)).toBe(clientIp(req(undefined, "2001:db8:1:2::1")));
    expect(clientIp(req("203.0.113.7:4711"), true)).toBe("203.0.113.7");
    for (const odd of ["unknown", "_hidden", "1:2:3", "[bad]:1"]) expect(clientIp(req(odd), true)).toBe(odd);
  });

  it("falls back to the socket address when the header is empty", () => {
    expect(clientIp(req(" "), true)).toBe("10.0.0.9");
  });
});
