/** Spaces out requests to an RPC provider, and slows down for one that refuses them. */
import type { Connection } from "@solana/web3.js";

/** Least time between two reads unless the operator sets another: gentle enough for a free or shared provider. */
export const DEFAULT_PACE_MS = 120;
/** The same while a service is behind and the provider refuses nothing. */
export const CATCH_UP_PACE_MS = 40;
/** After a refusal a service that is behind keeps to its usual pace for this long. */
const QUIET_MS = 300_000;
/** After a refusal reads are at least this far apart, then twice as far each time, up to the maximum. */
const FIRST_SLOWDOWN_MS = 50, MAXIMUM_GAP_MS = 1000;

/** What reading one transaction asks of a provider. */
export type TransactionReader = Pick<Connection, "getTransaction" | "getAccountInfoAndContext">;

export class RequestPace {
  private gap: number;
  private nextAt = 0; // By a clock that never steps back.
  private line: Promise<unknown> = Promise.resolve();
  private behind = false;
  private refusedAt = -Infinity;
  /** Reads are `minimumMs` apart, or down to `catchUpMs` while the service is behind. */
  constructor(private readonly minimumMs: number, private readonly catchUpMs = minimumMs) {
    if (!Number.isSafeInteger(minimumMs) || minimumMs < 0 || minimumMs > 1000) throw new Error("request pace must be from 0 to 1000 ms");
    if (!Number.isSafeInteger(catchUpMs) || catchUpMs < 0 || catchUpMs > minimumMs) throw new Error("request pace for catching up must be from 0 ms to the usual pace");
    this.gap = minimumMs;
  }
  /** Says whether the service has more to read than it finished in one go. It gets faster little by little and returns to its usual pace at once. */
  catchUp(behind: boolean): void { this.behind = behind; this.gap = Math.max(this.gap, this.floor()); }
  private floor(): number { return this.behind && performance.now() - this.refusedAt >= QUIET_MS ? this.catchUpMs : this.minimumMs; }
  /** The present time between two reads. */
  get gapMs(): number { return this.gap; }

  /**
   * Waits until the next read may start, in the order of asking: work is saved up to the first read that is
   * missing. False, without using a turn, once `wanted` no longer holds.
   */
  turn(wanted: () => boolean): Promise<boolean> {
    const turn = this.line.then(() => this.wait(wanted)); this.line = turn.catch(() => {}); return turn;
  }
  private async wait(wanted: () => boolean): Promise<boolean> {
    for (;;) {
      if (!wanted()) return false;
      const now = performance.now(), wait = this.nextAt - now;
      if (wait <= 0) { this.nextAt = now + this.gap; return true; }
      await new Promise(resolve => setTimeout(resolve, Math.min(wait, 100)));
    }
  }
  /** One read that is made in any case: it waits for its turn, except once `hurry` holds. */
  async ask<T>(read: () => Promise<T>, hurry: () => boolean): Promise<T> {
    await this.turn(() => !hurry());
    const answer = await read(); this.answered(); return answer;
  }
  /** `chain` with its account reads waiting for their turns. The caller waits before the transaction itself. */
  reader(chain: Connection, hurry: () => boolean): TransactionReader {
    const getAccountInfoAndContext: Connection["getAccountInfoAndContext"] = (...args) => this.ask(() => chain.getAccountInfoAndContext(...args), hurry);
    return { getTransaction: chain.getTransaction?.bind(chain) as Connection["getTransaction"], getAccountInfoAndContext };
  }

  /** The provider answered: the gap shrinks a little, back towards the operator's setting. */
  answered(): void { const gap = this.gap * 0.97; this.gap = Math.max(this.floor(), gap < 1 ? 0 : gap); }
  /** The provider refused or failed. Call it once for a round of reads, not for each that failed with it. */
  refused(): void {
    this.refusedAt = performance.now();
    this.gap = Math.min(MAXIMUM_GAP_MS, Math.max(FIRST_SLOWDOWN_MS, Math.max(this.gap, this.minimumMs) * 2));
    this.nextAt = Math.max(this.nextAt, performance.now() + this.gap);
  }
}
