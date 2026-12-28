/** What a confirmed transaction did to pockets, whether or not its log is complete. */
import type { Connection } from "@solana/web3.js";
import {
  DEPLOYMENT, UnreadableTransactionError, instructionFacts, isUnsupportedVersion, pendingChangeSlot, readListedTransaction,
  type GhostLinkEvent, type InstructionFacts,
} from "@ghostlink/service-kit";

/** Facts stand in for an event whose log line is missing; `executableAfterSlot` then comes from the pocket account. */
export type PocketObservation = GhostLinkEvent | InstructionFacts & { executableAfterSlot?: bigint };

export async function observeTransaction(chain: Connection, listed: { signature: string; slot: number }): Promise<PocketObservation[]> {
  const { signature, slot } = listed;
  let tx: Awaited<ReturnType<Connection["getTransaction"]>>;
  try { tx = await chain.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }); }
  catch (error) { throw isUnsupportedVersion(error) ? new UnreadableTransactionError(signature, "its version is newer than this service can read") : error; }
  const out: PocketObservation[] = [];
  for (const { instruction, events } of readListedTransaction(signature, slot, tx)) {
    if (instruction.program !== DEPLOYMENT.pocketProgram) continue;
    if (events) { out.push(...events); continue; }
    let facts: InstructionFacts | null;
    try { facts = instructionFacts(instruction); } catch (error) { throw new UnreadableTransactionError(signature, (error as Error).message); }
    if (facts?.kind === "ChangeProposed") out.push({ ...facts, executableAfterSlot: await pendingChangeSlot(chain, facts.pocket, "confirmed", slot) });
    else if (facts) out.push(facts);
  }
  return out;
}
