/** How many signatures to ask an RPC provider for at a time, and how far back. */

/** A page of this many entries fits into one answer whatever the transactions hold. */
export const DEFAULT_PAGE_SIZE = 250;
/**
 * How far behind its saved place a service lists transactions again, for those a provider listed late. A node calls
 * itself behind at 128 slots unless its operator changed that; this is more than twice as far, about two minutes.
 */
export const LATE_SLOTS = 300;
/** Pages answered at a reduced size before a larger one is tried again. */
const GROW_AFTER = 4;

export class PageSize {
  private size: number;
  private answers = 0;
  constructor(private readonly maximum = DEFAULT_PAGE_SIZE) { this.size = maximum; }
  /**
   * The limit for the next request. A page shorter than its own limit ends the list, so judge
   * every page by the limit it was asked with, not by the one that holds afterwards.
   */
  get limit(): number { return this.size; }
  /** Halves the limit after an answer that was too large. False if a single entry was already too much. */
  shrink(): boolean {
    this.answers = 0; if (this.size === 1) return false;
    this.size = Math.floor(this.size / 2); return true;
  }
  /** A page arrived: after a few of them a reduced limit doubles, back up to the usual one. */
  answered(): void {
    if (this.size === this.maximum || ++this.answers < GROW_AFTER) return;
    this.answers = 0; this.size = Math.min(this.maximum, this.size * 2);
  }
}
