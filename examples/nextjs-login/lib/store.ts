/**
 * Sign-in challenges and signed-in sessions. Enough for one `next start` or
 * `next dev` process; a site with several server instances needs one
 * challenge key for all of them, and a shared store for the used challenges
 * and the sessions (Redis SET NX with an expiry, or a database row with a
 * unique key).
 */
import { createHmac, randomBytes } from "node:crypto";

export const CHALLENGE_TTL_MS = 120_000;
const MAX_USED_CHALLENGES = 100_000;
const MAX_SESSIONS = 10_000;
/** Signed-in browsers one user may have; signing in once more ends the oldest. */
const MAX_SESSIONS_PER_USER = 5;

/** The store cannot take more for now; the routes answer 503. */
export class BusyError extends Error {}

export interface Session {
  appId: string;
  /** The holdings claim the sign-in proved, when the site gates on one. */
  gate?: { mint: string; threshold: string };
  expiresAt: number;
}

export class SignInStore {
  /** Challenges made with it end when this process does. */
  readonly #key = randomBytes(32);
  readonly #used = new Map<string, { expiresAt: number }>();
  readonly #sessions = new Map<string, Session>();

  /**
   * A fresh 32-byte nonce under an ID. Nothing is stored: the ID carries the
   * expiry and a random part, and the nonce is derived from it with this
   * server's key. So nobody can fill a table by asking for challenges, and an
   * ID this server did not make has a nonce nobody knows.
   */
  issue(now = Date.now()): { challengeId: string; nonce: Uint8Array } {
    const challengeId = (now + CHALLENGE_TTL_MS).toString(16).padStart(12, "0") + randomBytes(32).toString("hex");
    return { challengeId, nonce: this.#nonce(challengeId) };
  }

  /** The nonce of a challenge that is still open; undefined once it expired or was used. */
  nonce(challengeId: string, now = Date.now()): Uint8Array | undefined {
    if (!/^[0-9a-f]{76}$/.test(challengeId)) return undefined;
    const expiresAt = Number.parseInt(challengeId.slice(0, 12), 16);
    if (expiresAt <= now || expiresAt > now + CHALLENGE_TTL_MS || this.#used.has(challengeId)) return undefined;
    return this.#nonce(challengeId);
  }

  /** Marks a challenge as used, once: false when it already was. Call it before anything that waits. */
  use(challengeId: string, now = Date.now()): boolean {
    if (this.nonce(challengeId, now) === undefined) return false;
    prune(this.#used, now);
    if (this.#used.size >= MAX_USED_CHALLENGES) throw new BusyError("too many sign-ins");
    this.#used.set(challengeId, { expiresAt: Number.parseInt(challengeId.slice(0, 12), 16) });
    return true;
  }

  createSession(session: Session, now = Date.now()): string {
    prune(this.#sessions, now);
    const own = [...this.#sessions].filter(([, s]) => s.appId === session.appId);
    for (const [id] of own.slice(0, Math.max(0, own.length - MAX_SESSIONS_PER_USER + 1))) this.#sessions.delete(id);
    if (this.#sessions.size >= MAX_SESSIONS) throw new BusyError("too many sessions");
    const id = randomBytes(32).toString("hex");
    this.#sessions.set(id, session);
    return id;
  }

  session(id: string | undefined, now = Date.now()): Session | undefined {
    if (!id) return undefined;
    const session = this.#sessions.get(id);
    if (session && session.expiresAt <= now) this.#sessions.delete(id);
    return session && session.expiresAt > now ? session : undefined;
  }

  endSession(id: string | undefined): void {
    if (id) this.#sessions.delete(id);
  }

  #nonce(challengeId: string): Uint8Array {
    return new Uint8Array(createHmac("sha256", this.#key).update(challengeId).digest());
  }
}

function prune(map: Map<string, { expiresAt: number }>, now: number) {
  for (const [key, value] of map) if (value.expiresAt <= now) map.delete(key);
}

/** One store per server process, kept across development hot reloads. */
export function store(): SignInStore {
  const g = globalThis as { __ghostlinkStarterStore?: SignInStore };
  return (g.__ghostlinkStarterStore ??= new SignInStore());
}

export const SESSION_COOKIE = "starter_session";

export function sessionCookieId(cookieHeader: string | null): string | undefined {
  for (const part of (cookieHeader ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === SESSION_COOKIE) return value.join("=") || undefined;
  }
  return undefined;
}
