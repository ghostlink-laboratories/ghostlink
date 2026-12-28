/** Node-only, operator-configured HTTP RPC failover. No wallet or key custody. */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, statSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Connection, type Commitment, type FetchFn, type TransactionConfirmationStrategy } from "@solana/web3.js";
import { decodeBase58 } from "./http.js";

type Level = "processed" | "confirmed" | "finalized";
type Reason = "transport" | "timeout" | "slow" | "http" | "malformed" | "genesis" | "stale" | "unhealthy" | "oversized" | "implausible";
type Request = { jsonrpc: "2.0"; id: string | number; method: string; params?: unknown[] };
type Reply = { jsonrpc: "2.0"; id: string | number; result?: unknown; error?: { code: number; message: string } };
export interface RpcEndpoint { url: string; headers?: Readonly<Record<string, string>> }

/** Operator-only file; never include its path, contents or parser diagnostics in errors. */
export function loadRpcEndpoints(path?: string, fallbackUrl = "http://127.0.0.1:8899"): RpcEndpoint[] {
  if (!path) return [{ url: fallbackUrl }];
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 16_384) throw new Error();
    const text = readFileSync(path, "utf8");
    if (Buffer.byteLength(text) > 16_384) throw new Error();
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value) || value.length < 1 || value.length > 4 ||
      value.some(endpoint => !object(endpoint) || typeof endpoint.url !== "string")) throw new Error();
    return value as RpcEndpoint[]; // createRpcPool validates URLs and headers before any request.
  } catch { throw new Error("RPC_ENDPOINTS_PATH must name a bounded valid endpoint configuration file"); }
}
export interface RpcPoolOptions {
  endpoints: readonly RpcEndpoint[];
  genesisHash: string;
  commitment?: Level;
  /** Covers genesis probe AND business request for one endpoint. */
  endpointTimeoutMs?: number;
  /** Whole HTTP operation; keep below the caller's operation deadline. */
  requestTimeoutMs?: number;
  /**
   * How long one endpoint may take for `getTransaction`, its genesis probe included; the whole operation then has
   * twice as long, enough for two endpoints. For services that must read every transaction and can wait for a large
   * one. An endpoint that passed the probe and only runs out of this time is not put into cooldown. Every other
   * method keeps the two limits above, and so does `getTransaction` when this is left out.
   */
  transactionTimeoutMs?: number;
  confirmationTimeoutMs?: number;
  pollIntervalMs?: number;
  maxResponseBytes?: number;
}
/** Runs work on one endpoint of a pool at a time, by the connection the pool handed out. */
const singles = new WeakMap<object, <T>(work: () => Promise<T | undefined>) => Promise<T | undefined>>();
/**
 * Runs `work` with every call it makes on `connection` going to the same endpoint, without
 * failover, and tries the next endpoint when it throws or returns undefined. For conclusions that
 * only hold if the same provider gave all of the evidence. On a plain connection it just runs.
 */
export async function onOneEndpoint<T>(connection: Connection, work: () => Promise<T | undefined>): Promise<T | undefined> {
  return (singles.get(connection) ?? (run => run()))(work);
}
export class RpcPoolError extends Error {
  /** `oversized`: the answer itself is larger than `maxResponseBytes`; the endpoints are healthy. */
  constructor(readonly code: "unavailable" | "aborted" | "closed" | "unsupported" | "capacity" | "confirmation-expired" | "oversized") {
    super(`RPC pool ${code}`); this.name = "RpcPoolError";
  }
}
/** Whether an operation failed only because its answer is larger than `maxResponseBytes`: asking for less can succeed. */
export const isOversized = (error: unknown): boolean => error instanceof RpcPoolError && error.code === "oversized";
class EndpointFailure extends Error {
  constructor(readonly reason: Reason) { super(reason); }
}
const contextual = new Set(["getAccountInfo", "getMultipleAccounts", "getBalance", "getLatestBlockhash",
  "getFeeForMessage", "getTokenAccountBalance", "getTokenSupply", "getSignatureStatuses", "isBlockhashValid", "simulateTransaction"]);
/** A slot this far past what elapsed time explains needs a second opinion: about a minute of slots. */
const MAX_SLOT_LEAD = 150;
/** Shorter than any cluster's slot, so an idle pool accepts the slots it missed. */
const MIN_SLOT_MS = 100;
/** The planned length of a slot. Slots that come faster than this are checked against another endpoint sooner. */
const PLANNED_SLOT_MS = 400;
/** How long the slots of one endpoint are used before another endpoint is asked about them. */
const SECOND_OPINION_MS = 30_000;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const slotNumber = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
function level(value: unknown): Level {
  if (value === "processed" || value === "confirmed" || value === "finalized") return value;
  throw new RpcPoolError("unsupported");
}
function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error("Invalid RPC pool limit");
  return n;
}

/**
 * A Connection-compatible HTTP transport for bot authorization and solver reads,
 * simulation, raw signed sends and confirmation. WebSocket subscriptions, batch
 * RPC and durable-nonce confirmation are deliberately unsupported. A successful
 * send is only an acknowledgment; durable outcome reconciliation belongs to the
 * caller. The pool never prepares, signs, or changes a serialized transaction.
 */
export function createRpcPool(options: RpcPoolOptions) {
  const approvedGenesis = options.genesisHash;
  try { decodeBase58(options.genesisHash, 32); } catch { throw new Error("Invalid approved RPC genesis"); }
  if (!Array.isArray(options.endpoints) || options.endpoints.length < 1 || options.endpoints.length > 4) throw new Error("RPC pool requires 1..4 endpoints");
  const endpoints = options.endpoints.map(endpoint => {
    let url: URL;
    try { url = new URL(endpoint.url); } catch { throw new Error("Invalid RPC endpoint configuration"); }
    if (url.username || url.password || url.hash || (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) {
      throw new Error("RPC endpoints require HTTPS or loopback HTTP, without userinfo or fragments");
    }
    const headers = new Headers({ "content-type": "application/json" });
    try {
      for (const [name, value] of Object.entries(endpoint.headers ?? {})) {
        if (!/^(authorization|x-[a-z0-9-]+)$/i.test(name) || typeof value !== "string") throw new Error();
        headers.set(name, value);
      }
    } catch { throw new Error("Invalid RPC authentication headers"); }
    return { url: url.href, headers, failures: 0, reason: undefined as Reason | undefined, retryAt: 0, quarantined: false };
  });
  const commitment = level(options.commitment ?? "confirmed");
  const endpointMs = bounded(options.endpointTimeoutMs, 1500, 25, 5000);
  const requestMs = bounded(options.requestTimeoutMs, 6000, endpointMs, 6000);
  const patient = options.transactionTimeoutMs !== undefined, transactionMs = bounded(options.transactionTimeoutMs, endpointMs, endpointMs, 12_000);
  const confirmMs = bounded(options.confirmationTimeoutMs, 60_000, 100, 120_000);
  const pollMs = bounded(options.pollIntervalMs, 400, 10, 5000);
  const maxBytes = bounded(options.maxResponseBytes, 4 * 1024 * 1024, 1024, 16 * 1024 * 1024);
  const shutdown = new AbortController();
  const confirmationScope = new AsyncLocalStorage<AbortSignal>();
  /** Index of the only endpoint that may answer, inside `onOneEndpoint`. */
  const single = new AsyncLocalStorage<number>();
  const floors: Record<Level, number> = { processed: 0, confirmed: 0, finalized: 0 };
  const floor = (l: Level) => Math.max(floors[l], floors.finalized, l === "processed" ? floors.confirmed : 0);
  /** The newest slot that elapsed time or another endpoint supports. Unsupported leads never add up. */
  let head: { slot: number; at: number } | undefined;
  /** The last slot put to the other endpoints that none of them contradicted. */
  let checked = { slot: 0, at: 0 };
  const expected = () => head ? head.slot + (Date.now() - head.at) / MIN_SLOT_MS : 0;
  let preferred = 0, active = 0;
  const usable = (endpoint: typeof endpoints[number]) => !endpoint.quarantined && endpoint.retryAt <= Date.now();
  const inOrder = () => endpoints.map((_, i) => (preferred + i) % endpoints.length);

  async function exchange(endpoint: typeof endpoints[number], request: Request, body: string, signal: AbortSignal): Promise<Reply> {
    let response: Response;
    try {
      response = await fetch(endpoint.url, { method: "POST", body, headers: endpoint.headers, signal, redirect: "error" });
    } catch { throw new EndpointFailure(signal.aborted ? "timeout" : "transport"); }
    if (!response.ok) {
      await response.body?.cancel();
      throw new EndpointFailure("http");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new EndpointFailure("malformed");
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) throw new EndpointFailure("oversized");
        chunks.push(value);
      }
    } catch (e) {
      await reader.cancel().catch(() => {});
      throw e instanceof EndpointFailure ? e : new EndpointFailure(signal.aborted ? "timeout" : "transport");
    } finally { reader.releaseLock(); }
    let reply: unknown;
    try { reply = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new EndpointFailure("malformed"); }
    if (!object(reply) || reply.jsonrpc !== "2.0" || reply.id !== request.id ||
      (Object.hasOwn(reply, "result") === Object.hasOwn(reply, "error"))) throw new EndpointFailure("malformed");
    if (Object.hasOwn(reply, "error")) {
      if (!object(reply.error) || typeof reply.error.code !== "number" || !Number.isSafeInteger(reply.error.code)) throw new EndpointFailure("malformed");
      if ([-32005, -32016].includes(reply.error.code)) throw new EndpointFailure("unhealthy");
      // Provider error text/data can echo credentials, headers or URLs. Preserve the
      // code, not arbitrary provider diagnostics; do not retry semantic errors.
      return { jsonrpc: "2.0", id: request.id, error: { code: reply.error.code, message: "RPC request rejected" } };
    }
    return { jsonrpc: "2.0", id: request.id, result: reply.result };
  }

  /** Checks the endpoint's chain on each operation, including after it changes backend, then asks. */
  async function ask(endpoint: typeof endpoints[number], request: Request, body: string, signal: AbortSignal): Promise<Reply> {
    const probe: Request = request.method === "getGenesisHash" ? request : { jsonrpc: "2.0", id: "genesis", method: "getGenesisHash" };
    const slow = patient && request.method === "getTransaction";
    const checked = await exchange(endpoint, probe, JSON.stringify(probe), slow ? AbortSignal.any([signal, AbortSignal.timeout(endpointMs)]) : signal);
    if (checked.error) throw new EndpointFailure("unhealthy");
    if (checked.result !== approvedGenesis) throw new EndpointFailure("genesis");
    if (request.method === "getGenesisHash") return checked;
    try { return await exchange(endpoint, request, body, signal); }
    // It answers, only not with this one transaction in time.
    catch (error) { throw slow && error instanceof EndpointFailure && error.reason === "timeout" ? new EndpointFailure("slow") : error; }
  }
  /** The slot an endpoint has processed, or undefined when it does not say. */
  async function slotOf(witness: typeof endpoints[number], signal: AbortSignal): Promise<number | undefined> {
    const request: Request = { jsonrpc: "2.0", id: "slot", method: "getSlot", params: [{ commitment: "processed" }] };
    try {
      const { result } = await ask(witness, request, JSON.stringify(request), AbortSignal.any([signal, AbortSignal.timeout(endpointMs)]));
      return slotNumber(result) ? result : undefined;
    } catch { return; }
  }
  /**
   * Whether the other endpoints speak against a slot that elapsed time could explain. One that
   * is close to it settles the question. One that is far behind counts only if it calls itself
   * healthy and is seen to advance: a node that has stopped or fallen behind is no reason to
   * give up the endpoint that has not.
   */
  async function contradicted(others: typeof endpoints, slot: number, signal: AbortSignal): Promise<boolean> {
    const done = new AbortController(), all = AbortSignal.any([signal, done.signal]);
    const health: Request = { jsonrpc: "2.0", id: "health", method: "getHealth" };
    const close = (seen: number) => seen + MAX_SLOT_LEAD >= slot;
    const views = others.map(async (witness): Promise<"supports" | "contradicts" | undefined> => {
      const first = await slotOf(witness, all);
      if (first === undefined || close(first)) return first === undefined ? undefined : "supports";
      try {
        const answer = await exchange(witness, health, JSON.stringify(health), AbortSignal.any([all, AbortSignal.timeout(endpointMs)]));
        if (answer.result !== "ok") return;
        await delay(endpointMs, undefined, { signal: all });
      } catch { return; }
      const second = await slotOf(witness, all);
      if (second === undefined || second <= first) return;
      return close(second) ? "supports" : "contradicts";
    });
    try {
      await Promise.any(views.map(async view => { if (await view !== "supports") throw new Error(); }));
      return false;
    } catch { return (await Promise.all(views)).includes("contradicts"); } finally { done.abort(); }
  }
  /**
   * Whether a slot can be believed. One false number, once accepted, would make every honest
   * reply look stale. A slot that neither the slots seen so far nor the time since explains must
   * be close to what another endpoint reports; without another usable endpoint, the same one is
   * asked again. The first slot of all is accepted when nobody can answer.
   *
   * An endpoint whose slots run a little too fast would never look unexplained, yet leave the
   * others further behind every minute. So the others are also asked from time to time, and
   * before a slot gets far ahead of what the planned speed explains.
   */
  async function believable(claimant: typeof endpoints[number], slot: number, signal: AbortSignal, except?: typeof endpoints[number]): Promise<boolean> {
    const rest = endpoints.filter(endpoint => endpoint !== claimant && endpoint !== except);
    if (head && slot <= expected() + MAX_SLOT_LEAD) {
      const elapsed = Date.now() - checked.at, others = rest.filter(endpoint => !endpoint.quarantined); // Cooling down is no reason not to be asked.
      if (others.length && (elapsed >= SECOND_OPINION_MS || slot > checked.slot + elapsed / PLANNED_SLOT_MS + MAX_SLOT_LEAD)) {
        if (await contradicted(others, slot, signal) || signal.aborted) return false;
        checked = { slot, at: Date.now() };
      }
      if (slot > head.slot) head = { slot: Math.min(slot, expected()), at: Date.now() };
      return true;
    }
    const others = rest.filter(usable);
    let refused = head !== undefined;
    for (const witness of others.length ? others : [claimant]) {
      const seen = await slotOf(witness, signal);
      if (seen === undefined) continue;
      refused = seen + MAX_SLOT_LEAD < slot;
      if (!refused) break;
    }
    if (!refused) head = checked = { slot, at: Date.now() };
    return !refused;
  }

  const poolFetch: FetchFn = async (_url, init) => {
    if (shutdown.signal.aborted) throw new RpcPoolError("closed");
    if (active >= 64) throw new RpcPoolError("capacity");
    if (typeof init?.body !== "string" || Buffer.byteLength(init.body) > 256 * 1024) throw new RpcPoolError("unsupported");
    // Copy once. Every retry includes identical signed bytes and send options.
    const body = init.body;
    let request: Request;
    try { request = JSON.parse(body); } catch { throw new RpcPoolError("unsupported"); }
    if (!object(request) || request.jsonrpc !== "2.0" || !["number", "string"].includes(typeof request.id) ||
      typeof request.method !== "string" || (request.params !== undefined && !Array.isArray(request.params)) ||
      !(/^(get[A-Z][A-Za-z]+|isBlockhashValid|simulateTransaction|sendTransaction)$/.test(request.method))) throw new RpcPoolError("unsupported");
    const config = request.params?.slice().reverse().find(object) ?? {};
    const requestLevel = request.method === "getSignatureStatuses" ? "processed" : level(config.commitment ?? config.preflightCommitment ?? commitment);
    const explicitFloor = config.minContextSlot ?? 0;
    if (!slotNumber(explicitFloor)) throw new RpcPoolError("unsupported");
    const budget = new AbortController();
    const slow = patient && request.method === "getTransaction";
    const timer = setTimeout(() => budget.abort(), slow ? Math.max(requestMs, 2 * transactionMs) : requestMs);
    const signals = [shutdown.signal, budget.signal, confirmationScope.getStore(), init.signal as AbortSignal | undefined].filter((s): s is AbortSignal => !!s);
    const signal = AbortSignal.any(signals);
    active++;
    try {
      const only = single.getStore(), order = only === undefined ? inOrder() : [only];
      const failed = (endpoint: typeof endpoints[number], reason: Reason) => {
        endpoint.failures++;
        endpoint.reason = reason;
        endpoint.quarantined ||= reason === "genesis";
        endpoint.retryAt = Date.now() + Math.min(10_000, 250 * 2 ** Math.min(endpoint.failures, 5));
      };
      let oversized: typeof endpoints[number] | undefined;
      for (const index of order) {
        if (signal.aborted) break;
        const endpoint = endpoints[index]!;
        if (!usable(endpoint)) continue;
        const attempt = new AbortController();
        const attemptTimer = setTimeout(() => attempt.abort(), slow ? transactionMs : endpointMs);
        const attemptSignal = AbortSignal.any([signal, attempt.signal]);
        try {
          const reply = await ask(endpoint, request, body, attemptSignal);
          if (!reply.error) {
            const result = reply.result;
            const context = request.method === "getSlot" ? result : object(result) && object(result.context) ? result.context.slot : undefined;
            if (context !== undefined || contextual.has(request.method) || request.method === "getSlot") {
              if (!slotNumber(context)) throw new EndpointFailure("malformed");
              if (!await believable(endpoint, context, signal, oversized)) throw new EndpointFailure("implausible");
              // Read the latest floor after I/O: a concurrent newer observation wins.
              if (context < Math.max(explicitFloor, floor(requestLevel))) throw new EndpointFailure("stale");
              floors[requestLevel] = context;
            }
          }
          if (oversized) failed(oversized, "oversized"); // This endpoint answered normally, so that one was at fault.
          if (only === undefined) preferred = index;
          endpoint.failures = 0; endpoint.reason = undefined; endpoint.retryAt = 0;
          return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
        } catch (e) {
          // A caller cancelling work is not evidence that the endpoint is sick.
          if (signal.aborted) {
            if (shutdown.signal.aborted) throw new RpcPoolError("closed");
            if (confirmationScope.getStore()?.aborted || init.signal?.aborted) throw new RpcPoolError("aborted");
            throw new RpcPoolError("unavailable");
          }
          const reason = e instanceof EndpointFailure ? e.reason : "transport";
          // Whoever asked chose the account, so its size says nothing about the endpoint. One other is asked.
          if (reason === "slow") continue;
          if (reason !== "oversized") failed(endpoint, reason);
          else if (oversized) throw new RpcPoolError("oversized");
          else oversized = endpoint;
        } finally { clearTimeout(attemptTimer); attempt.abort(); }
      }
      if (shutdown.signal.aborted) throw new RpcPoolError("closed");
      if (confirmationScope.getStore()?.aborted || init.signal?.aborted) throw new RpcPoolError("aborted");
      throw new RpcPoolError(oversized ? "oversized" : "unavailable");
    } finally { clearTimeout(timer); budget.abort(); active--; }
  };

  // The public endpoint is intentionally non-secret, including in web3 errors.
  const target = new Connection("https://ghostlink-rpc.invalid", { commitment, fetch: poolFetch, httpAgent: false, disableRetryOnRateLimit: true });
  async function confirm(strategy: TransactionConfirmationStrategy | string, requested?: Commitment) {
    if (typeof strategy !== "string" && (!("lastValidBlockHeight" in strategy) || !slotNumber(strategy.lastValidBlockHeight))) throw new RpcPoolError("unsupported");
    const signature = typeof strategy === "string" ? strategy : strategy.signature;
    try { decodeBase58(signature, 64); } catch { throw new RpcPoolError("unsupported"); }
    const desired = level(requested ?? commitment);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), confirmMs);
    const signal = AbortSignal.any([deadline.signal, shutdown.signal, ...(typeof strategy !== "string" && strategy.abortSignal ? [strategy.abortSignal] : [])]);
    try {
      return await confirmationScope.run(signal, async () => {
        while (!signal.aborted) {
          try {
            const statuses = await target.getSignatureStatuses([signature], { searchTransactionHistory: true });
            const status = statuses.value[0];
            if (status) {
              if (!slotNumber(status.slot) || status.slot > statuses.context.slot) throw new RpcPoolError("unavailable");
              const observed = status.confirmationStatus;
              if (observed === "finalized" || (desired === "confirmed" && observed === "confirmed") ||
                (desired === "processed" && ["processed", "confirmed"].includes(observed ?? ""))) {
                return { context: statuses.context, value: { err: status.err } };
              }
            } else if (typeof strategy !== "string" && "lastValidBlockHeight" in strategy &&
              await target.getBlockHeight({ commitment: "finalized", minContextSlot: floor("finalized") }) > strategy.lastValidBlockHeight) {
              // This is not evidence of an unsent/failed transaction. The durable
              // coordinator performs its independent finalized expiry checks.
              throw new RpcPoolError("confirmation-expired");
            }
          } catch (e) {
            if (!(e instanceof RpcPoolError) || e.code !== "unavailable") throw e;
          }
          await delay(pollMs, undefined, { signal });
        }
        throw new RpcPoolError("aborted");
      });
    } catch (e) {
      if (signal.aborted) throw new RpcPoolError(shutdown.signal.aborted ? "closed" : "aborted");
      throw e;
    } finally { clearTimeout(timer); deadline.abort(); }
  }
  const connection = new Proxy(target, {
    get(instance, property) {
      if (property === "confirmTransaction") return confirm;
      if (typeof property === "string" && (/^on[A-Z]/.test(property) || /^remove.*Listener$/.test(property))) {
        return () => { throw new RpcPoolError("unsupported"); };
      }
      const value = Reflect.get(instance, property);
      return typeof value === "function" ? value.bind(instance) : value;
    },
  });
  singles.set(connection, async work => {
    for (const index of inOrder()) {
      if (shutdown.signal.aborted) return;
      const result = await single.run(index, work).catch(() => undefined);
      if (result !== undefined) return result;
    }
    return undefined;
  });
  return {
    connection,
    close: () => shutdown.abort(),
    status: () => ({ active, closed: shutdown.signal.aborted, preferred, floors: { ...floors },
      endpoints: endpoints.map((e, index) => ({ index, failures: e.failures, reason: e.reason,
        state: e.quarantined ? "quarantined" : e.retryAt > Date.now() ? "cooldown" : "available" })) }),
  };
}
