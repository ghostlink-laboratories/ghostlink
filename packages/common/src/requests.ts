/**
 * HTTP requests with a time limit, and polite retries for reads.
 *
 * Every request ends: `withDeadline` stops waiting (and aborts the fetch)
 * after its time limit, headers and body included. `getJson` repeats a GET
 * that a service answered with 429 or 503, the two answers that mean "not
 * now", with a growing, randomised pause until its deadline. Nothing here
 * ever repeats a POST: only the caller knows whether that is safe.
 */

/** No answer within the time limit. For a request that changes something, the outcome is unknown. */
export class RequestTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`no answer within ${timeoutMs} ms`);
    this.name = "RequestTimeoutError";
  }
}

export interface RequestOptions {
  /** Longest wait for one answer, body included. Default 10 000 ms. */
  timeoutMs?: number;
  /** How long a read may keep repeating after a 429 or 503. Default 10 000 ms; 0 never repeats. */
  retryForMs?: number;
  /** The first pause between repeats; it doubles each time, up to 4 s. Default 250 ms. */
  retryDelayMs?: number;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_RETRY_FOR_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 250;
const LONGEST_RETRY_DELAY_MS = 4_000;

/** An HTTP answer with its JSON body, or undefined when the body is not JSON. */
export interface JsonAnswer { ok: boolean; status: number; body: unknown }

/** `${base}${path}` whether or not `base` ends with slashes. */
export function joinUrl(base: string, path: string): string {
  let end = base.length;
  while (end > 0 && base[end - 1] === "/") end--;
  return `${base.slice(0, end)}${path}`;
}

/** True for this machine itself: localhost, *.localhost, 127.0.0.0/8 and [::1], as `URL.hostname` spells them. */
export function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "[::1]" || /^127(\.[0-9]{1,3}){3}$/.test(hostname);
}

/**
 * Refuses a service address that would send requests in the clear: over
 * plain http anyone on the way can read a wallet lookup or answer with
 * invented roots. https is required; http is accepted only for this machine.
 * A path such as "/indexer" is accepted too: it is this page's own server.
 * The error names `what`, not the address, which may hold an access key.
 */
export function assertSecureUrl(url: string, what: string): void {
  if (typeof url === "string" && /^\/(?![/\\])/.test(url)) return;
  let parsed: URL;
  try { parsed = new URL(url); }
  catch { throw new Error(`${what} must be a full https URL`); }
  if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) return;
  throw new Error(`${what} must use https; plain http is accepted only for localhost`);
}

function milliseconds(value: number | undefined, fallback: number, name: string, least: number): number {
  const v = value ?? fallback;
  if (typeof v !== "number" || !Number.isFinite(v) || v < least) throw new Error(`${name} must be a number of milliseconds of at least ${least}`);
  return v;
}

/** Runs `work` with a signal that aborts after `timeoutMs`, and stops waiting then even if `work` ignores the signal. */
export async function withDeadline<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS): Promise<T> {
  const limit = milliseconds(timeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, "timeoutMs", 1);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(new RequestTimeoutError(limit)); controller.abort(); }, limit);
  });
  try { return await Promise.race([work(controller.signal), late]); }
  finally { clearTimeout(timer); }
}

/** One request and its JSON body, within one time limit. Never repeated. */
export async function requestJson(fetchFn: typeof fetch, url: string, init: RequestInit = {}, timeoutMs?: number): Promise<JsonAnswer> {
  return (await requestOnce(fetchFn, url, init, timeoutMs)).answer;
}

async function requestOnce(fetchFn: typeof fetch, url: string, init: RequestInit, timeoutMs?: number) {
  return withDeadline(async (signal) => {
    const response = await fetchFn(url, { ...init, signal });
    const answer: JsonAnswer = { ok: response.ok, status: response.status, body: await response.json().catch(() => undefined) };
    return { answer, retryAfter: response.headers?.get("retry-after") ?? null };
  }, timeoutMs);
}

/** A GET that repeats after 429 and 503 until its deadline, then returns the last answer. */
export async function getJson(fetchFn: typeof fetch, url: string, options: RequestOptions = {}): Promise<JsonAnswer> {
  const retryForMs = milliseconds(options.retryForMs, DEFAULT_RETRY_FOR_MS, "retryForMs", 0);
  let delay = milliseconds(options.retryDelayMs, DEFAULT_RETRY_DELAY_MS, "retryDelayMs", 0);
  const deadline = Date.now() + retryForMs;
  for (;;) {
    const { answer, retryAfter } = await requestOnce(fetchFn, url, {}, options.timeoutMs);
    if (answer.status !== 429 && answer.status !== 503) return answer;
    // Between half and all of the delay, so clients that failed together do not return together.
    const jittered = delay * (0.5 + Math.random() / 2);
    const asked = retryAfter !== null && /^[0-9]{1,5}$/.test(retryAfter) ? Number(retryAfter) * 1_000 : 0;
    const pause = Math.max(jittered, asked);
    if (Date.now() + pause >= deadline) return answer;
    await new Promise((resolve) => setTimeout(resolve, pause));
    delay = Math.min(Math.max(delay * 2, 1), LONGEST_RETRY_DELAY_MS);
  }
}
