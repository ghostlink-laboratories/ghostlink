/** Tells one transaction that cannot be loaded from a provider that cannot load any. */
import type { Connection } from "@solana/web3.js";
import { UnreadableTransactionError, isUnsupportedVersion } from "./events.js";

/** Failed reads in a row of one transaction before the provider is tested with another. */
const SUSPECT_AFTER = 3;

/**
 * A service reads transactions in order and cannot pass one that will not load. Seen from there, a
 * transaction that is too slow or too large looks like an outage. After three failed reads in a row of the same
 * transaction, the provider is first asked for one it returned before. If that fails too, it is an
 * outage, and no transaction is blamed. If it works and the next read of the first one fails
 * again, the service reports that transaction by its signature, like any other unreadable one.
 */
export class FailedReads {
  private suspect: string | undefined;
  private failures = 0;
  private tested = false;
  private known: string | undefined;
  constructor(private readonly chain: Pick<Connection, "getTransaction" | "getSlot">, private readonly commitment: "confirmed" | "finalized") {}

  /** The provider returned this transaction. */
  loaded(signature: string): void { this.known = signature; }
  /** Asked before a round of reads that starts with `signature`: whether `test` must come first. */
  suspects(signature: string): boolean { this.tested = false; return signature === this.suspect && this.failures >= SUSPECT_AFTER; }
  /**
   * Throws unless the provider answers a request for another transaction: the last one that loaded, else
   * `saved` from an earlier run. An empty answer is one, too: old history may be pruned.
   */
  async test(saved?: string): Promise<void> {
    const signature = this.known ?? saved;
    if (signature) await this.chain.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: this.commitment })
      .catch(error => { if (!isUnsupportedVersion(error)) throw error; });
    else await this.chain.getSlot(this.commitment);
    this.tested = true;
  }
  /** Notes that reading `signature` failed and returns the error to report for it. */
  failed(signature: string, error: unknown): unknown {
    if (error instanceof UnreadableTransactionError) return error;
    if (signature !== this.suspect) { this.suspect = signature; this.failures = 0; this.tested = false; }
    this.failures++;
    return this.tested ? new UnreadableTransactionError(signature, `reading it failed ${this.failures} times in a row, although the RPC answers requests for others`) : error;
  }
}
