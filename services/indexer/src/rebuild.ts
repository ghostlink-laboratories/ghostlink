/**
 * What one transaction did to the GhostLink programs. When the runtime cut its log, the missing
 * events are read back from the instructions, the balances recorded with the transaction and the
 * registry's binding accounts. A value that cannot be established is refused, never guessed: the
 * scan then stops at that transaction and names it.
 */
import { PublicKey, type VersionedTransactionResponse } from "@solana/web3.js";
import { bytes32ToField, censusLeaf, fieldToBytes32, registryLeaf } from "@ghostlink/common";
import {
  UnreadableTransactionError, bindingPda, instructionFacts, isUnsupportedVersion, proposedChange, readBindingAccount, readListedTransaction,
  type GhostLinkEvent, type InstructionFacts, type TransactionReader,
} from "@ghostlink/service-kit";
import type { IndexedEvent } from "./store.js";

/** A native-SOL snapshot records the holding under the wrapped SOL mint. */
const NATIVE_MINT = "So11111111111111111111111111111111111111112";
type SnapshotFacts = Extract<InstructionFacts, { kind: "SnapshotTaken" }>;
type SweepFacts = Extract<InstructionFacts, { kind: "SweptHome" }>;
export interface IndexedTransaction { events: IndexedEvent[]; rebuilt: boolean }

/** A proposal's event does not name its own slot, which its second wait counts from. */
export const placed = (events: GhostLinkEvent[], slot: number): IndexedEvent[] =>
  events.map(event => event.kind === "ChangeProposed" ? { ...event, proposedSlot: BigInt(slot) } : event);

export async function indexTransaction(chain: TransactionReader, listed: { signature: string; slot: number }, commitment: "confirmed" | "finalized"): Promise<IndexedTransaction> {
  const { signature, slot } = listed, refuse = (reason: string) => new UnreadableTransactionError(signature, reason);
  let tx: VersionedTransactionResponse | null;
  try { tx = await chain.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment }); }
  catch (error) { throw isUnsupportedVersion(error) ? refuse("its version is newer than this service can read") : error; }
  const records = readListedTransaction(signature, slot, tx);
  const known = <T>(read: () => T): T => { try { return read(); } catch (error) { throw refuse((error as Error).message); } };
  const logged = ({ instruction, events }: typeof records[number]) => placed(events!, slot).map(event => event.kind !== "SweptHome" ? event :
    { ...event, ...notSwept(tx!, known(() => instructionFacts(instruction)) as SweepFacts) });
  if (records.every(record => record.events)) return { events: records.flatMap(logged), rebuilt: false };
  const facts = records.map(record => known(() => instructionFacts(record.instruction)));
  const snapshots = facts.filter((fact): fact is SnapshotFacts => fact?.kind === "SnapshotTaken");
  const holdings = known(() => snapshotHoldings(tx!, snapshots));
  const events: IndexedEvent[] = [];
  let taken = 0;
  for (const [n, record] of records.entries()) {
    const fact = facts[n]!, holding = fact?.kind === "SnapshotTaken" ? holdings[taken++]! : undefined;
    if (record.events) {
      // The part of the log that survived must agree with the method used for the part that did not.
      if (holding && record.events.some(event => event.kind === "SnapshotTaken" && (event.mint !== holding.mint || event.amount !== holding.amount))) throw refuse("its snapshots contradict its balances");
      events.push(...logged(record)); continue;
    }
    if (!fact) continue;
    if (fact.kind === "Registered") events.push(await registration(chain, fact, slot, commitment, refuse));
    else if (fact.kind === "SnapshotTaken") {
      const { mint, amount } = holding!;
      events.push({ kind: "SnapshotTaken", wallet: fact.wallet, mint, amount, slot: BigInt(slot),
        leaf: fieldToBytes32(censusLeaf(new PublicKey(fact.wallet).toBytes(), new PublicKey(mint).toBytes(), amount, BigInt(slot))) });
    } else if (fact.kind === "ChangeProposed") {
      const change = await proposedChange(chain, fact.pocket, fact.args, commitment, slot);
      events.push({ kind: fact.kind, pocket: fact.pocket, proposedSlot: BigInt(slot), changeId: change?.id, executableAt: change?.executableAt });
    } else if (fact.kind === "SweptHome") events.push({ ...fact, ...notSwept(tx!, fact) });
    else events.push(fact);
  }
  return { events, rebuilt: true };
}

/** The binding account keeps the leaf index and slot the event would have carried; the program never changes or closes it. */
async function registration(chain: TransactionReader, fact: Extract<InstructionFacts, { kind: "Registered" }>, slot: number, commitment: "confirmed" | "finalized", refuse: (reason: string) => Error): Promise<IndexedEvent> {
  const wallet = new PublicKey(fact.wallet), address = bindingPda(wallet);
  const { context, value } = await chain.getAccountInfoAndContext(address, { commitment, minContextSlot: slot });
  if (!Number.isSafeInteger(context.slot) || context.slot < slot) throw new Error("stale binding context");
  let binding: ReturnType<typeof readBindingAccount>;
  try { binding = readBindingAccount(value); } catch (error) { throw refuse((error as Error).message); }
  if (address.toBase58() !== fact.binding || binding.slot !== BigInt(slot) || !Buffer.from(binding.commitment).equals(Buffer.from(fact.commitment))) throw refuse("its registration contradicts the binding account");
  return { kind: "Registered", wallet: fact.wallet, commitment: fact.commitment, leafIndex: binding.leafIndex, slot: binding.slot,
    leaf: fieldToBytes32(registryLeaf(wallet.toBytes(), bytes32ToField(fact.commitment))) };
}

/**
 * The accounts a sweep named that still held the pocket's tokens when the transaction ended. The program skips
 * a frozen source, among others, without an error. Nothing is said when the RPC left the balances out.
 */
function notSwept(tx: VersionedTransactionResponse, { pocket, sources }: SweepFacts): { notSwept?: string[] } {
  const balances = tx.meta!.postTokenBalances; if (!Array.isArray(balances)) return {};
  const keys = accountKeys(tx), left = new Set(balances.filter(entry => entry.owner === pocket && /^[1-9][0-9]*$/.test(entry.uiTokenAmount?.amount ?? "")).map(entry => keys[entry.accountIndex]));
  const named = [...new Set(sources)].filter(source => left.has(source)); return named.length ? { notSwept: named } : {};
}

function accountKeys(tx: VersionedTransactionResponse): string[] {
  const { loadedAddresses } = tx.meta!;
  return [...tx.transaction.message.staticAccountKeys, ...(loadedAddresses?.writable ?? []), ...(loadedAddresses?.readonly ?? [])].map(key => key.toBase58());
}

/**
 * The mint and amount each snapshot recorded. A snapshot transaction may hold nothing else that moves
 * funds, so token balances are the same before and after it. A native holding is read after that
 * snapshot's fee, so the fees are replayed in order from the balances before the transaction and must
 * end at the balances after it.
 */
function snapshotHoldings(tx: VersionedTransactionResponse, snapshots: SnapshotFacts[]): { mint: string; amount: bigint }[] {
  if (!snapshots.length) return [];
  const meta = tx.meta!, keys = accountKeys(tx);
  const lamports = (balances: unknown): Map<string, bigint> => {
    if (!Array.isArray(balances) || balances.length !== keys.length || balances.some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error("the RPC did not return its balances");
    return new Map(keys.map((key, i) => [key, BigInt(balances[i] as number)]));
  };
  const balance = lamports(meta.preBalances), after = lamports(meta.postBalances), vault = snapshots[0]!.feeVault, count = BigInt(snapshots.length);
  if (!Number.isSafeInteger(meta.fee) || meta.fee < 0) throw new Error("the RPC did not return its fee");
  const paid = after.get(vault)! - balance.get(vault)!, fee = paid / count;
  if (paid < 0n || paid % count !== 0n || snapshots.some(s => s.feeVault !== vault)) throw new Error("its snapshot fees do not add up");
  balance.set(keys[0]!, balance.get(keys[0]!)! - BigInt(meta.fee));
  const holdings = snapshots.map(({ payer, wallet, holding }) => {
    balance.set(payer, balance.get(payer)! - fee); balance.set(vault, balance.get(vault)! + fee);
    if (holding === wallet) return { mint: NATIVE_MINT, amount: balance.get(wallet)! };
    const token = meta.postTokenBalances?.find(entry => keys[entry.accountIndex] === holding);
    if (!token || !/^(0|[1-9][0-9]{0,19})$/.test(token.uiTokenAmount?.amount ?? "") || (token.owner !== undefined && token.owner !== wallet)) throw new Error("the RPC did not return its token balances");
    return { mint: token.mint, amount: BigInt(token.uiTokenAmount.amount) };
  });
  if (keys.some(key => balance.get(key) !== after.get(key))) throw new Error("its balances do not follow from its snapshots");
  return holdings;
}
