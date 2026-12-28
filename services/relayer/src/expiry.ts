import type { Connection } from "@solana/web3.js";
import { onOneEndpoint } from "@ghostlink/service-kit/rpc";
import type { RelayerPacket } from "./journal.js";

/**
 * Whether a saved packet without a signature record is proven never to have landed.
 *
 * Every block that could hold it has a height up to its last valid block height. Once the
 * finalized chain is past that height those blocks can no longer change, so a signature lookup
 * made after that is final, provided the provider still holds history from before the packet was
 * signed. That holds only if one provider gives all of it: how far back one reaches says nothing
 * about the lookup of another. Returns the slot of that lookup, or undefined when no provider has
 * the whole evidence.
 */
export async function neverLanded(chain: Connection, packet: RelayerPacket): Promise<number | undefined> {
  return onOneEndpoint(chain, () => absentAt(chain, packet));
}
async function absentAt(chain: Connection, packet: RelayerPacket): Promise<number | undefined> {
  try {
    const minContextSlot = packet.minContextSlot;
    const height = await chain.getBlockHeight({ commitment: "finalized", minContextSlot });
    if (!Number.isSafeInteger(height) || height <= packet.lastValidBlockHeight) return;
    const valid = await chain.isBlockhashValid(packet.blockhash, { commitment: "finalized", minContextSlot });
    if (valid.value !== false || !Number.isSafeInteger(valid.context.slot) || valid.context.slot < minContextSlot) return;
    const history = await chain.getFirstAvailableBlock();
    if (!Number.isSafeInteger(history) || history < 0 || history > minContextSlot) return;
    const { context, value } = await chain.getSignatureStatuses([packet.signature], { searchTransactionHistory: true });
    if (!Number.isSafeInteger(context.slot) || context.slot < valid.context.slot || value.length !== 1 || value[0] !== null) return;
    return context.slot;
  } catch { return; }
}
