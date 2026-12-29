import {
  assertSecureUrl, bytesToHex, joinUrl, relayerRequestDigest, requestJson,
  type JsonAnswer, type RelayerReceipt, type RelayerRequests, type RelayerRoute,
} from "@ghostlink/common";
import { SUBMIT_TIMEOUT_MS, unboundFetch } from "./transport.js";

export interface PreparedRelayerOperation<R extends RelayerRoute = RelayerRoute> {
  route: R; requestIdHex: string; digestHex: string; request: RelayerRequests[R];
}
/** Save this complete object in the caller's encrypted durable store BEFORE sending. Never regenerate it to retry. */
export function prepareRelayerOperation<R extends RelayerRoute>(route: R, request: RelayerRequests[R], requestIdHex?: string): PreparedRelayerOperation<R> {
  const digestHex = relayerRequestDigest(route, request);
  const id = requestIdHex ?? bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("invalid relayer request ID");
  return { route, requestIdHex: id, digestHex, request: JSON.parse(JSON.stringify(request)) as RelayerRequests[R] };
}

/**
 * The stable machine-readable `code` of a relayer error response. Codes
 * are part of the API: messages may be reworded, codes are not. A response
 * without a code (from the HTTP layer, or an older relayer) is mapped from
 * its status: 400 `bad_request`, 403 `partner_only`, 404 `not_found`, 409
 * `request_conflict`, 413 `body_too_large`, 422 `simulation_failed`, 429
 * `rate_limited`, 500 `internal`, 503 `unavailable`, anything else `unknown`.
 */
export type RelayerErrorCode =
  | "bad_request" | "partner_only" | "not_found" | "request_conflict" | "duplicate_request" | "already_served" | "body_too_large" | "simulation_failed"
  | "rate_limited" | "snapshot_cooldown" | "internal"
  | "draining" | "not_ready" | "budget_exhausted" | "reserve_unavailable" | "journal_full" | "simulation_unavailable"
  | "chain_unavailable" | "census_fee_unavailable" | "snapshot_fee_too_high" | "unavailable" | "unknown";

const RELAYER_ERROR_CODES: ReadonlySet<string> = new Set<RelayerErrorCode>([
  "bad_request", "partner_only", "not_found", "request_conflict", "duplicate_request", "already_served", "body_too_large", "simulation_failed", "rate_limited",
  "snapshot_cooldown", "internal", "draining", "not_ready", "budget_exhausted", "reserve_unavailable", "journal_full",
  "simulation_unavailable", "chain_unavailable", "census_fee_unavailable", "snapshot_fee_too_high", "unavailable", "unknown",
]);
const STATUS_CODES: Readonly<Record<number, RelayerErrorCode>> = {
  400: "bad_request", 403: "partner_only", 404: "not_found", 409: "request_conflict", 413: "body_too_large",
  422: "simulation_failed", 429: "rate_limited", 500: "internal", 503: "unavailable",
};

interface RelayerHttpFailure { status: number; code: RelayerErrorCode; serverMessage: string }

function httpFailure(answer: JsonAnswer): RelayerHttpFailure {
  const body = answer.body as { error?: unknown; code?: unknown } | null | undefined;
  const code = typeof body?.code === "string" && RELAYER_ERROR_CODES.has(body.code) ? body.code as RelayerErrorCode
    : STATUS_CODES[answer.status] ?? "unknown";
  const serverMessage = typeof body?.error === "string" ? body.error.slice(0, 500) : "";
  return { status: answer.status, code, serverMessage };
}

/**
 * The relayer refused the request (HTTP 4xx): nothing was reserved or
 * sent. `code` says why. `rate_limited` and `snapshot_cooldown` succeed
 * later with the same operation, as does `duplicate_request`, once the other
 * request for the same thing is settled; `already_served` means this sweep was
 * already carried out for the same token accounts, so make a new proof to sweep
 * them again; `simulation_failed` means the chain would reject it (a stale or
 * expired proof, a used nonce, a spent registration); the others mean
 * the request itself must change. `settle` throws it only for the first
 * send: once something may have been sent, a refusal proves nothing. From
 * `status`, `not_found` says only that this relayer does not know the ID.
 */
export class RelayerRequestError extends Error {
  readonly status: number;
  readonly code: RelayerErrorCode;
  /** The relayer's own message, for logs. Branch on `code`, not on this text. */
  readonly serverMessage: string;
  constructor(failure: RelayerHttpFailure, readonly operation?: PreparedRelayerOperation) {
    super(`relayer ${operation ? `refused ${operation.route}` : "request failed"}: HTTP ${failure.status} ${failure.code}` +
      (failure.serverMessage ? `: ${failure.serverMessage}` : ""));
    this.name = "RelayerRequestError";
    this.status = failure.status;
    this.code = failure.code;
    this.serverMessage = failure.serverMessage;
  }
}

/**
 * The outcome is unknown (transport failure, no answer in time, an unavailable relayer, a bad
 * receipt, or not yet confirmed): keep the operation and reconcile it with
 * `RelayerClient.settle`. When the relayer answered with an error, `status`,
 * `code` (for example `budget_exhausted` or `not_ready`) and `serverMessage`
 * say which.
 */
export class RelayerOperationPendingError extends Error {
  readonly status?: number;
  readonly code?: RelayerErrorCode;
  readonly serverMessage?: string;
  constructor(readonly operation: PreparedRelayerOperation, readonly receipt?: RelayerReceipt, failure?: RelayerHttpFailure) {
    super("Relayer operation is not confirmed; retain this operation and reconcile before retrying" +
      (failure ? ` (HTTP ${failure.status} ${failure.code})` : ""));
    this.name = "RelayerOperationPendingError";
    if (failure) { this.status = failure.status; this.code = failure.code; this.serverMessage = failure.serverMessage; }
  }
}

/**
 * The relayer reports a confirmed/finalized execution error for this exact
 * operation. Retrying it reuses the same request ID and saved transaction,
 * so it can only return the same failure: inspect `receipt`, fix the cause,
 * then prepare a new operation (for a session, a new authorization).
 */
export class RelayerOperationFailedError extends Error {
  constructor(readonly operation: PreparedRelayerOperation, readonly receipt: RelayerReceipt) {
    super("Relayer operation failed on-chain; resubmitting it returns the same failure, so prepare a new operation after fixing the cause");
    this.name = "RelayerOperationFailedError";
  }
}

/**
 * The relayer proved that this operation never landed and never can: its
 * transaction expired, and the finalized chain does not hold it. Nothing
 * changed on chain, so the same request may be sent again, but only under a
 * new request ID (`prepareRelayerOperation(operation.route, operation.request)`):
 * this one is spent, and asking for it again returns this same answer.
 */
export class RelayerOperationExpiredError extends Error {
  /**
   * `alreadyExpired`: the relayer knew it on the first answer, so this call sent nothing.
   * False when the operation expired while this call was waiting for it.
   */
  constructor(readonly operation: PreparedRelayerOperation, readonly receipt: RelayerReceipt, readonly alreadyExpired: boolean) {
    super("Relayer operation expired without landing: nothing changed on chain; send the request again under a new request ID");
    this.name = "RelayerOperationExpiredError";
  }
}

/** The one `unknown` receipt that is final. Any other reason means the packet may still land, or may have landed. */
const neverLanded = (receipt: RelayerReceipt) => receipt.state === "unknown" && receipt.reason === "expired_without_landing";

export interface SettleOptions {
  /**
   * How long to keep reconciling a pending operation, in milliseconds.
   * Default 60 000. Zero submits once and never polls.
   */
  timeoutMs?: number;
  /**
   * A fixed delay between status checks, in milliseconds. By default the
   * first check comes after 500 ms and later ones up to 6 seconds apart, so
   * that a minute of waiting stays below the 30 requests a minute that the
   * reference relayer allows one address. One check can take two requests:
   * keep that in mind when you set this.
   */
  pollMs?: number;
}

/** The first default delay between status checks, how it grows, and its limit. */
const FIRST_POLL_MS = 500, POLL_GROWTH = 1.6, LONGEST_POLL_MS = 6_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Receipts are provider evidence; independently verify chain effects before granting bot authority. */
export class RelayerClient {
  readonly #fetch: typeof fetch;
  /** `endpoint` must be https, or http on this machine. */
  constructor(private readonly endpoint: string, fetchFn?: typeof fetch) {
    assertSecureUrl(endpoint, "relayer");
    this.#fetch = unboundFetch(fetchFn);
  }
  #check(value: unknown, id: string): RelayerReceipt {
    const receipt = value as RelayerReceipt;
    if (!receipt || receipt.requestIdHex !== id || !["preparing", "pending", "confirmed", "finalized", "failed", "unknown"].includes(receipt.state)) throw new Error("invalid relayer receipt");
    if ((!['preparing', 'unknown'].includes(receipt.state) || receipt.signature !== undefined) &&
      (typeof receipt.signature !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(receipt.signature))) throw new Error("missing relayer transaction identity");
    if (["confirmed", "finalized", "failed"].includes(receipt.state) && (!Number.isSafeInteger(receipt.slot) || receipt.slot! < 0 ||
      !["confirmed", "finalized"].includes(receipt.confirmationStatus ?? ""))) throw new Error("missing relayer confirmation evidence");
    if (["confirmed", "finalized"].includes(receipt.state) && receipt.state !== receipt.confirmationStatus) throw new Error("inconsistent relayer confirmation evidence");
    return receipt;
  }
  /**
   * Sends the operation once and returns the relayer's receipt, which may
   * be pending. Throws `RelayerRequestError` for a refusal (HTTP 4xx) and
   * `RelayerOperationPendingError` when the outcome is unknown.
   */
  async submit(operation: PreparedRelayerOperation): Promise<RelayerReceipt> {
    if (!/^[0-9a-f]{64}$/.test(operation.requestIdHex) || relayerRequestDigest(operation.route, operation.request) !== operation.digestHex) throw new Error("relayer operation was mutated");
    // Snapshot mutable caller data before yielding so a later mutation cannot replace the submitted request.
    const saved = JSON.parse(JSON.stringify(operation)) as PreparedRelayerOperation;
    const id = saved.requestIdHex, url = joinUrl(this.endpoint, saved.route);
    const body = JSON.stringify({ ...saved.request, requestIdHex: id });
    let answer: JsonAnswer;
    try { answer = await requestJson(this.#fetch, url, { method: "POST", headers: { "content-type": "application/json" }, body }, SUBMIT_TIMEOUT_MS); }
    catch { throw new RelayerOperationPendingError(saved); }
    if (answer.status >= 500 && answer.status !== 502) throw new RelayerOperationPendingError(saved, undefined, httpFailure(answer));
    if (!answer.ok && answer.status !== 502) throw new RelayerRequestError(httpFailure(answer), saved);
    try { return this.#check(answer.body, id); }
    catch { throw new RelayerOperationPendingError(saved); }
  }
  /** Asks once what the relayer knows about a request ID. */
  async status(requestIdHex: string): Promise<RelayerReceipt> {
    if (!/^[0-9a-f]{64}$/.test(requestIdHex)) throw new Error("invalid relayer request ID");
    const answer = await requestJson(this.#fetch, joinUrl(this.endpoint, `/submissions/${requestIdHex}`));
    if (!answer.ok) throw new RelayerRequestError(httpFailure(answer));
    return this.#check(answer.body, requestIdHex);
  }
  /**
   * Submits the operation and reconciles it until it is confirmed or
   * finalized, it fails, or `timeoutMs` passes. Returns the confirmed
   * receipt. Throws `RelayerOperationFailedError` for a final on-chain
   * failure, `RelayerOperationExpiredError` when the relayer proved that it
   * never landed, `RelayerRequestError` when the relayer refuses the first send,
   * and `RelayerOperationPendingError` (keep `error.operation`, call
   * `settle` again later) when the deadline passes first. After the first
   * send, a lost, refused or "not found" status check leaves the outcome
   * unknown, so it is asked again until the deadline. Safe to call again
   * with the same operation after a crash or a lost reply.
   */
  async settle(operation: PreparedRelayerOperation, options: SettleOptions = {}): Promise<RelayerReceipt> {
    const timeoutMs = options.timeoutMs ?? 60_000;
    let pollMs = options.pollMs ?? FIRST_POLL_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || !Number.isFinite(pollMs) || pollMs < 0) throw new Error("invalid settle timing");
    const deadline = Date.now() + timeoutMs;
    const saved = JSON.parse(JSON.stringify(operation)) as PreparedRelayerOperation;
    let receipt = await this.submit(saved);
    let failure: RelayerHttpFailure | undefined;
    if (neverLanded(receipt)) throw new RelayerOperationExpiredError(saved, receipt, true);
    while (!["confirmed", "finalized", "failed"].includes(receipt.state)) {
      if (neverLanded(receipt)) throw new RelayerOperationExpiredError(saved, receipt, false);
      if (Date.now() >= deadline) throw new RelayerOperationPendingError(saved, receipt, failure);
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
      if (options.pollMs === undefined) pollMs = Math.min(pollMs * POLL_GROWTH, LONGEST_POLL_MS);
      try {
        receipt = await this.status(saved.requestIdHex);
        failure = undefined;
        // The original call may have saved a packet but lacked evidence to broadcast it.
        // Retry only this immutable request after reconciliation permits pending/preparing work.
        if (receipt.state === "pending" || receipt.state === "preparing") receipt = await this.submit(saved);
      } catch (error) {
        // Something may already be on its way, so no failure here is an answer: remember it and ask again.
        failure = (error instanceof RelayerRequestError || error instanceof RelayerOperationPendingError) && error.status !== undefined
          ? { status: error.status, code: error.code ?? "unknown", serverMessage: error.serverMessage ?? "" } : undefined;
      }
    }
    if (receipt.state === "failed") throw new RelayerOperationFailedError(saved, receipt);
    return receipt;
  }
}
export type { RelayerReceipt, RelayerRoute, RelayerRequests };
