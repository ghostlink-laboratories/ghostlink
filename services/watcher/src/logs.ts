/** What a confirmed transaction did to pockets, whether or not its log is complete. */
import {
  DEPLOYMENT, UnreadableTransactionError, instructionFacts, isUnsupportedVersion, proposedChange, readListedTransaction,
  type GhostLinkEvent, type InstructionFacts, type TransactionReader,
} from "@ghostlink/service-kit";

/**
 * A proposal and its transaction's slot, which its second wait counts from. The id and the time are in no instruction:
 * without the event they come from the pocket, and are missing if it no longer holds this change.
 */
export interface ProposedChange { kind: "ChangeProposed"; pocket: string; proposedSlot: bigint; changeId?: bigint; executableAt?: bigint }
/** Facts stand in for an event whose log line is missing. */
export type PocketObservation = Exclude<GhostLinkEvent | InstructionFacts, { kind: "ChangeProposed" }> | ProposedChange;

export const placed = (events: GhostLinkEvent[], slot: number): PocketObservation[] =>
  events.map(event => event.kind === "ChangeProposed" ? { ...event, proposedSlot: BigInt(slot) } : event);

export async function observeTransaction(chain: TransactionReader, listed: { signature: string; slot: number }): Promise<PocketObservation[]> {
  const { signature, slot } = listed;
  let tx: Awaited<ReturnType<TransactionReader["getTransaction"]>>;
  try { tx = await chain.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }); }
  catch (error) { throw isUnsupportedVersion(error) ? new UnreadableTransactionError(signature, "its version is newer than this service can read") : error; }
  const out: PocketObservation[] = [];
  for (const { instruction, events } of readListedTransaction(signature, slot, tx)) {
    if (instruction.program !== DEPLOYMENT.pocketProgram) continue;
    if (events) { out.push(...placed(events, slot)); continue; }
    let facts: InstructionFacts | null;
    try { facts = instructionFacts(instruction); } catch (error) { throw new UnreadableTransactionError(signature, (error as Error).message); }
    if (facts?.kind === "ChangeProposed") {
      const change = await proposedChange(chain, facts.pocket, facts.args, "confirmed", slot);
      out.push({ kind: facts.kind, pocket: facts.pocket, proposedSlot: BigInt(slot), changeId: change?.id, executableAt: change?.executableAt });
    } else if (facts) out.push(facts);
  }
  return out;
}
