/** What a confirmed transaction did to pockets, whether or not its log is complete. */
import { PublicKey, type Connection } from "@solana/web3.js";
import {
  DEPLOYMENT, UnreadableTransactionError, instructionFacts, isUnsupportedVersion, readListedTransaction, readPocketAccount,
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
    if (facts?.kind === "ChangeProposed") out.push({ ...facts, executableAfterSlot: await proposedSlot(chain, facts.pocket, slot) });
    else if (facts) out.push(facts);
  }
  return out;
}

/** When the pocket's pending change can run; undefined once nothing is pending any more. */
async function proposedSlot(chain: Connection, pocket: string, slot: number): Promise<bigint | undefined> {
  const { context, value } = await chain.getAccountInfoAndContext(new PublicKey(pocket), { commitment: "confirmed", minContextSlot: slot });
  if (!Number.isSafeInteger(context.slot) || context.slot < slot) throw new Error("stale pocket context");
  try { return value ? readPocketAccount(value).pending?.executableAfterSlot : undefined; } catch { return undefined; }
}
