/**
 * A tiny HTTP router over node:http — no framework, no magic.
 *
 * Hardening that every service inherits: bounded request bodies, generic
 * CORS preflight (browser apps call the relayer and solver directly),
 * 4xx for client mistakes, opaque 5xx for everything else, per-client
 * limits on connections and unfinished bodies, a deadline for each body,
 * room for newcomers when others hold everything without finishing,
 * and `/health` and `/ready` answers that no other request can hold up.
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { isIPv6, type Socket } from "node:net";
import bs58 from "bs58";

export type Handler = (req: {
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  raw: IncomingMessage;
}) => Promise<{ status?: number; json?: unknown; text?: string; headers?: Record<string, string> }>;

/** Throw from a handler to answer with a specific status and message. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers: Readonly<Record<string, string>> = {},
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const badRequest = (message: string) => new HttpError(400, message);
const busy = () => new HttpError(503, "service busy; retry the same request", { "retry-after": "1" });
/** Cheap, body-free answers that monitors and proxies rely on: never refused for lack of capacity. */
const HEALTH_PATHS: readonly string[] = ["/health", "/ready"];

/**
 * Decodes base58 text from a request into exactly `size` bytes. Decoding time grows with the
 * square of the length, so text longer than `size` bytes can ever need is refused undecoded.
 */
export function decodeBase58(value: unknown, size: number): Uint8Array {
  if (typeof value === "string" && value.length <= Math.ceil((size * 8) / Math.log2(58))) {
    let bytes: Uint8Array | undefined;
    try { bytes = bs58.decode(value); } catch { /* Not base58. */ }
    if (bytes?.length === size) return bytes;
  }
  throw new Error("invalid base58 value");
}

interface Route {
  method: string;
  parts: string[];
  handler: Handler;
}

export interface RouterOptions {
  /** Actions clients require { message }; existing services retain { error }. */
  errorProperty?: "error" | "message";
  /** Largest accepted request body; default 64 KiB. */
  maxBodyBytes?: number;
  /**
   * Handlers running at once, including those whose client disconnected; default 64. As many
   * request bodies may be arriving at once, counted separately; one more takes the place of the
   * one that has been arriving longest from whoever holds the most. `/health` and `/ready` are exempt.
   */
  maxInFlight?: number;
  /**
   * Bound idle/slow connections as well as dispatched requests; default 512. One more takes the
   * place of the oldest one that waits for no answer, from whoever holds the most. With
   * `trustProxy` it is refused instead.
   */
  maxConnections?: number;
  /** Open connections from one client address; default 64. Not applied with `trustProxy`, where every connection is the proxy's. */
  maxConnectionsPerClient?: number;
  /** Unfinished request bodies from one client (`clientIp`); default 8. */
  maxBodiesPerClient?: number;
  /** Time a whole request body may take to arrive; default 10 seconds. */
  bodyTimeoutMs?: number;
  /** Take client addresses from X-Forwarded-For (only behind a proxy you control). */
  trustProxy?: boolean;
  /** `access-control-allow-origin`; default "*" (public read APIs). */
  allowOrigin?: string;
  /** Explicit local-debug opt-in only; provider errors can contain secrets. Default false in every environment. */
  exposeErrors?: boolean;
  /** Called for every unexpected (non-HttpError) failure. */
  onError?: (error: unknown, req: IncomingMessage) => void;
}

interface Held { client: string; network: string; drop: () => void; busy: () => boolean }
/**
 * Open things per client, with an overall limit. At that limit a newcomer takes the place of the
 * oldest thing held by the network that holds the most, so that a few clients that open things
 * and never finish them cannot keep others out. A newcomer whose own network holds as many as
 * any other is refused: nobody gets a place at the expense of someone who holds less.
 */
class ClientSlots {
  private readonly open = new Set<Held>(); // Oldest first.

  constructor(private readonly perClient: number, private readonly overall: number) {}

  /**
   * Takes a slot and returns its release, or says which limit is reached. `drop` ends the thing to
   * make room, and is never called while `busy`; its slot is free from then on.
   */
  take(client: string, drop: () => void, busy: () => boolean = () => false): (() => void) | "client" | "overall" {
    const held: Held = { client, network: networkOf(client), drop, busy };
    let own = 0; for (const one of this.open) if (one.client === client) own++;
    if (own >= this.perClient) return "client";
    if (this.open.size >= this.overall && !this.makeRoom(held.network)) return "overall";
    this.open.add(held);
    return () => { this.open.delete(held); };
  }
  private makeRoom(network: string): boolean {
    const holds = new Map<string, number>(); for (const one of this.open) holds.set(one.network, (holds.get(one.network) ?? 0) + 1);
    let most = holds.get(network) ?? 0, oldest: Held | undefined;
    for (const one of this.open) if (holds.get(one.network)! > most && !one.busy()) { oldest = one; most = holds.get(one.network)!; }
    if (!oldest) return false;
    this.open.delete(oldest); oldest.drop();
    return true;
  }
}
interface Load { handling: number; bodies: ClientSlots; /** Connections with an answer on its way. */ answering: WeakSet<Socket> }

export class Router {
  private readonly errorProperty: "error" | "message";
  private routes: Route[] = [];
  private readonly maxBodyBytes: number;
  private readonly allowOrigin: string;
  private readonly exposeErrors: boolean;
  private readonly onError: (error: unknown, req: IncomingMessage) => void;
  private readonly maxInFlight: number;
  private readonly maxConnections: number;
  private readonly maxConnectionsPerClient: number;
  private readonly maxBodiesPerClient: number;
  private readonly bodyTimeoutMs: number;
  private readonly trustProxy: boolean;

  constructor(options: RouterOptions = {}) {
    this.errorProperty = options.errorProperty ?? "error";
    this.maxBodyBytes = options.maxBodyBytes ?? 64 * 1024;
    this.maxInFlight = options.maxInFlight ?? 64;
    this.maxConnections = options.maxConnections ?? 512;
    this.maxConnectionsPerClient = options.maxConnectionsPerClient ?? 64;
    this.maxBodiesPerClient = options.maxBodiesPerClient ?? 8;
    this.bodyTimeoutMs = options.bodyTimeoutMs ?? 10_000;
    this.trustProxy = options.trustProxy ?? false;
    for (const n of [this.maxBodyBytes, this.maxInFlight, this.maxConnections, this.maxConnectionsPerClient, this.maxBodiesPerClient, this.bodyTimeoutMs]) {
      if (!Number.isSafeInteger(n) || n < 1) throw new RangeError("HTTP limits must be positive integers");
    }
    this.allowOrigin = options.allowOrigin ?? "*";
    this.exposeErrors = options.exposeErrors ?? false;
    this.onError =
      options.onError ??
      (() => console.error("HTTP request failed")); // Never log request URLs, headers, bodies or provider error text.
  }

  get(path: string, handler: Handler): this {
    return this.add("GET", path, handler);
  }

  post(path: string, handler: Handler): this {
    return this.add("POST", path, handler);
  }

  options(path: string, handler: Handler): this {
    return this.add("OPTIONS", path, handler);
  }

  private add(method: string, path: string, handler: Handler): this {
    this.routes.push({ method, parts: path.split("/").filter(Boolean), handler });
    return this;
  }

  private corsHeaders(): Record<string, string> {
    return {
      "access-control-allow-origin": this.allowOrigin,
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers":
        "content-type,authorization,accept-encoding,x-action-version,x-blockchain-ids,x-accept-action-version,x-accept-blockchain-ids",
      "access-control-max-age": "86400",
    };
  }

  server(): Server {
    const load: Load = { handling: 0, bodies: new ClientSlots(this.maxBodiesPerClient, this.maxInFlight), answering: new WeakSet() };
    const server = createServer((req, res) => {
      this.dispatch(req, res, load).catch((e) => {
        if (res.destroyed || res.writableEnded) return;
        if (!req.complete) {
          // The rest of a refused body is never read.
          res.setHeader("connection", "close");
          res.once("finish", () => req.destroy());
        }
        if (e instanceof HttpError) {
          send(res, e.status, { [this.errorProperty]: e.message }, { ...this.corsHeaders(), ...e.headers }, req.method === "HEAD");
          return;
        }
        this.onError(e, req);
        send(
          res,
          500,
          { [this.errorProperty]: this.exposeErrors ? (e instanceof Error ? e.message : String(e)) : "internal error" },
          this.corsHeaders(),
        );
      });
    });
    if (!this.trustProxy) {
      const connections = new ClientSlots(this.maxConnectionsPerClient, this.maxConnections);
      server.on("connection", (socket) => {
        const release = connections.take(clientKey(socket.remoteAddress ?? "unknown"), () => socket.destroy(), () => load.answering.has(socket));
        if (typeof release === "string") socket.destroy(); else socket.once("close", release);
      });
    }
    // Slow-client protection; JSON APIs never need long-lived requests.
    server.requestTimeout = 30_000;
    server.headersTimeout = 15_000;
    server.keepAliveTimeout = 5_000;
    server.maxConnections = this.trustProxy ? this.maxConnections : this.maxConnections + 1; // One more, to choose which one goes.
    return server;
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse, load: Load): Promise<void> {
    let url: URL;
    try { url = new URL(req.url ?? "/", "http://localhost"); } catch { throw badRequest("malformed path"); }
    const parts = url.pathname.split("/").filter(Boolean);
    const method = req.method === "HEAD" ? "GET" : (req.method ?? "GET");
    const cors = this.corsHeaders();

    let preflightMatch = false;
    for (const route of this.routes) {
      if (route.parts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < parts.length; i++) {
        const want = route.parts[i]!;
        if (want.startsWith(":")) {
          try {
            params[want.slice(1)] = decodeURIComponent(parts[i]!);
          } catch {
            throw badRequest("malformed path");
          }
        } else if (want !== parts[i]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      if (route.method !== method) {
        if (method === "OPTIONS") preflightMatch = true;
        continue;
      }
      const metered = method !== "GET" || !HEALTH_PATHS.includes(url.pathname);
      const checkCapacity = () => { if (metered && load.handling >= this.maxInFlight) throw busy(); };
      checkCapacity();
      let body: unknown;
      if (method === "POST") {
        const crowdedOut = new AbortController(), release = load.bodies.take(clientIp(req, this.trustProxy), () => crowdedOut.abort());
        if (release === "client") throw new HttpError(429, "too many unfinished requests from this address", { "retry-after": "1" });
        if (release === "overall") throw busy();
        try { body = await this.readJson(req, crowdedOut.signal); } finally { release(); }
        checkCapacity();
      }
      let out: Awaited<ReturnType<Handler>>;
      const { socket } = req;
      load.answering.add(socket); res.once("close", () => load.answering.delete(socket));
      if (metered) load.handling++;
      try { out = await route.handler({ params, query: url.searchParams, body, raw: req }); }
      finally { if (metered) load.handling--; }
      const headers = { ...cors, ...out.headers };
      if (out.text !== undefined) {
        res.writeHead(out.status ?? 200, { "content-type": "text/plain", ...headers });
        res.end(req.method === "HEAD" ? undefined : out.text);
      } else {
        send(res, out.status ?? 200, out.json ?? {}, headers, req.method === "HEAD");
      }
      return;
    }
    if (method === "OPTIONS" && preflightMatch) {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    send(res, 404, { [this.errorProperty]: "not found" }, cors);
  }

  private async readJson(req: IncomingMessage, crowdedOut: AbortSignal): Promise<unknown> {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > this.maxBodyBytes) throw new HttpError(413, "request body too large");
    const text = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const timer = setTimeout(() => { req.pause(); fail(new HttpError(408, "request body did not arrive in time")); }, this.bodyTimeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        req.off("data", data);
        req.off("end", end);
        req.off("error", fail);
        req.off("aborted", aborted);
        crowdedOut.removeEventListener("abort", crowded);
      };
      const fail = (error: Error) => { cleanup(); reject(error); };
      const aborted = () => fail(badRequest("request aborted"));
      const crowded = () => { req.pause(); fail(busy()); };
      const end = () => { cleanup(); resolve(Buffer.concat(chunks).toString("utf8")); };
      const data = (chunk: Buffer) => {
        total += chunk.length;
        if (total > this.maxBodyBytes) {
          req.pause();
          fail(new HttpError(413, "request body too large"));
        } else chunks.push(chunk);
      };
      req.on("data", data).once("end", end).once("error", fail).once("aborted", aborted);
      crowdedOut.addEventListener("abort", crowded);
    });
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw badRequest("invalid JSON body");
    }
  }
}

function send(
  res: ServerResponse,
  status: number,
  json: unknown,
  headers: Record<string, string> = {},
  headOnly = false,
) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(headOnly ? undefined : JSON.stringify(json, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

/**
 * In-memory fixed-window limiter. Never evict an unexpired quota to admit a
 * new identity; reject new keys when full. Expiry order bounds cleanup work.
 * The clients of one IPv6 /48 get at most a fortieth of the places; further
 * ones share a single quota, so that one network cannot fill it.
 */
export class RateLimiter {
  private hits = new Map<string, { count: number; windowStart: number }>();
  /** Places held by the clients of each IPv6 /48. */
  private readonly networks = new Map<string, number>();
  private latestTime = -Infinity;

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {
    for (const value of [max, windowMs, maxKeys]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("rate limits must be positive integers");
    }
  }

  allow(key: string, now = Date.now()): boolean {
    if (key.length > 256 || !Number.isFinite(now)) return false;
    now = this.latestTime = Math.max(now, this.latestTime);
    // Entries are inserted in window-start order; hits don't reorder them.
    for (const [oldKey, entry] of this.hits) {
      if (now - entry.windowStart < this.windowMs) break;
      this.hits.delete(oldKey); this.count(oldKey, -1);
    }
    let entry = this.hits.get(key);
    if (!entry && (this.networks.get(networkOf(key)) ?? 0) >= Math.ceil(this.maxKeys / 40)) {
      key = networkOf(key); entry = this.hits.get(key);
    }
    if (!entry) {
      if (this.hits.size >= this.maxKeys) return false;
      this.hits.set(key, { count: 1, windowStart: now }); this.count(key, 1);
      return true;
    }
    entry.count = Math.min(this.max + 1, entry.count + 1);
    return entry.count <= this.max;
  }
  private count(key: string, change: number): void {
    const network = networkOf(key); if (network === key) return; // Not an IPv6 client.
    const held = (this.networks.get(network) ?? 0) + change;
    if (held) this.networks.set(network, held); else this.networks.delete(network);
  }
}

/**
 * One client per IPv4 address or IPv6 /64: a /64 is the smallest block a
 * network hands out, so its holder can use any address inside it. A port
 * some proxies append is dropped, and an IPv4 address mapped into IPv6 is
 * the same client as the plain address. Other text is its own client.
 */
function clientKey(address: string): string {
  const ip = (/^\[([^\]]+)\](?::\d+)?$/.exec(address)?.[1] ?? address).split("%")[0]!;
  if (!isIPv6(ip)) return address.replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, "$1");
  // The URL parser writes every spelling of an address the same way, without embedded IPv4.
  const [head = "", tail = ""] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split("::");
  const left = head.split(":").filter(Boolean), right = tail.split(":").filter(Boolean);
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right].map(g => parseInt(g, 16));
  if (groups[5] === 0xffff && groups.slice(0, 5).every(g => g === 0)) return [groups[6]!, groups[7]!].flatMap(g => [g >> 8, g & 255]).join(".");
  return groups.slice(0, 4).map(g => g.toString(16)).join(":") + "::/64";
}
/**
 * Who a client is counted with when room has to be made: an IPv6 /48, the largest block one site
 * is usually given, which holds 65,536 clients of its own. An IPv4 address stands alone.
 */
const networkOf = (client: string) => client.replace(/:[0-9a-f]+::\/64$/, "::/48");

/**
 * The caller, for rate limiting (`clientKey`). Only honours X-Forwarded-For
 * when the deployment says a trusted proxy sets it; otherwise anyone
 * could pick their own bucket. Uses the rightmost entry: the one the
 * trusted proxy wrote. Earlier entries are client-supplied whenever the
 * proxy appends instead of overwriting, so they cannot choose a bucket.
 */
export function clientIp(req: IncomingMessage, trustProxy = false): string {
  if (trustProxy) {
    const xff = req.headers["x-forwarded-for"];
    const header = Array.isArray(xff) ? xff.join(",") : xff;
    const last = header?.split(",").at(-1)?.trim();
    if (last) return clientKey(last);
  }
  return clientKey(req.socket.remoteAddress ?? "unknown");
}

/** Limits how many of something run at once (e.g. transactions in flight). */
export class Semaphore {
  private active = 0;
  private waiting: (() => void)[] = [];

  constructor(private readonly limit: number, private readonly maxQueued = 64) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("concurrency must be a positive integer");
    if (!Number.isSafeInteger(maxQueued) || maxQueued < 0) throw new RangeError("queue capacity must be a nonnegative integer");
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      if (this.waiting.length >= this.maxQueued) throw new HttpError(503, "service busy; retry later");
      await new Promise<void>((r) => this.waiting.push(r));
    }
    else this.active += 1;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next(); // hand the occupied slot directly to the next waiter
      else this.active -= 1;
    }
  }
}
