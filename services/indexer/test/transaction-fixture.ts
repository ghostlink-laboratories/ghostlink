/** Finalized transactions as `getTransaction` returns them, holding real GhostLink instructions. */
import { Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { REGISTRY, eventDisc, frameAsProgramLogs } from "@ghostlink/service-kit";

export const payer = Keypair.generate().publicKey;
export const programData = (event: string, ...fields: Uint8Array[]) => `Program data: ${Buffer.concat([eventDisc(event), ...fields]).toString("base64")}`;
export const frame = (program: PublicKey, ...lines: string[]) => frameAsProgramLogs(program.toBase58(), lines);
/** A plain transfer that also lists `program` as an account, as anyone can. */
export function naming(program: PublicKey = REGISTRY): TransactionInstruction {
  const instruction = SystemProgram.transfer({ fromPubkey: payer, toPubkey: PublicKey.default, lamports: 1 });
  instruction.keys.push({ pubkey: program, isSigner: false, isWritable: false }); return instruction;
}
export function finalized(signature: string, slot = 1, instructions: TransactionInstruction[] = [naming()], logMessages: unknown = [], meta: Record<string, unknown> = {}): any {
  const message = new Transaction({ feePayer: payer, recentBlockhash: PublicKey.default.toBase58() }).add(...instructions).compileMessage();
  return { slot, transaction: { signatures: [signature], message }, meta: { err: null, fee: 5000, logMessages, ...meta } };
}
/** `finalized` with the balances of its accounts, by address; every other account holds nothing. */
export function withBalances(tx: any, before: Record<string, number>, after: Record<string, number>, tokens: { account: PublicKey; mint: PublicKey; owner: PublicKey; amount: string }[] = []) {
  const keys: string[] = tx.transaction.message.staticAccountKeys.map((key: PublicKey) => key.toBase58()), of = (map: Record<string, number>) => keys.map(key => map[key] ?? 0);
  Object.assign(tx.meta, { preBalances: of(before), postBalances: of(after), postTokenBalances: tokens.map(t => ({ accountIndex: keys.indexOf(t.account.toBase58()),
    mint: t.mint.toBase58(), owner: t.owner.toBase58(), uiTokenAmount: { amount: t.amount, decimals: 0, uiAmount: null, uiAmountString: t.amount } })) });
  return tx;
}
