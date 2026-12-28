import { createHash } from "node:crypto";
import { IncrementalTree, fieldToBytes32, ROOT_HISTORY_SIZE, TREE_DEPTH } from "@ghostlink/common";
import { REGISTRY } from "@ghostlink/service-kit";

export const rootsOffset = 16 + 32 * TREE_DEPTH;
const cursorOffset = rootsOffset + 32 * ROOT_HISTORY_SIZE;
const slotsOffset = cursorOffset + 8;
/**
 * A TreeState account whose ring received `entries` in order (one per
 * bucket, oldest first, wrapping like the program's ring); by default one
 * entry holding the tree's current root.
 */
export function account(tree: IncrementalTree, owner = REGISTRY, entries: { root: bigint; slot: number }[] = [{ root: tree.root, slot: 5 }]) {
  const data = Buffer.alloc(slotsOffset + 8 * ROOT_HISTORY_SIZE);
  createHash("sha256").update("account:TreeState").digest().copy(data, 0, 0, 8);
  data.writeBigUInt64LE(BigInt(tree.nextIndex), 8);
  entries.forEach(({ root, slot }, i) => {
    const position = i % ROOT_HISTORY_SIZE;
    Buffer.from(fieldToBytes32(root)).copy(data, rootsOffset + 32 * position);
    data.writeBigUInt64LE(BigInt(slot), slotsOffset + 8 * position);
  });
  data[cursorOffset] = (entries.length - 1) % ROOT_HISTORY_SIZE;
  return { owner, data, executable: false, lamports: 1, rentEpoch: 0 };
}
