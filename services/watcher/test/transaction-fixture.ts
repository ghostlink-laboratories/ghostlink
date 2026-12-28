/** Confirmed transactions as `getTransaction` returns them, holding real GhostLink instructions. */
import { Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { proposeChangeIx } from "@ghostlink/service-kit";

export const payer = Keypair.generate().publicKey;
const proof = { proofA: new Uint8Array(64), proofB: new Uint8Array(128), proofC: new Uint8Array(64), registryRoot: new Uint8Array(32), validUntil: 1_800_001_800n };
export const propose = (pocket: PublicKey) => proposeChangeIx({ payer, pocket, change: { home: payer }, proof });
/** A plain transfer that also lists `program` as an account, as anyone can. */
export function naming(program: PublicKey): TransactionInstruction {
  const instruction = SystemProgram.transfer({ fromPubkey: payer, toPubkey: Keypair.generate().publicKey, lamports: 1 });
  instruction.keys.push({ pubkey: program, isSigner: false, isWritable: false }); return instruction;
}
export function confirmed(signature: string, slot: number, instructions: TransactionInstruction[], logMessages: string[] | null, meta: Record<string, unknown> = {}): any {
  return { slot, transaction: { signatures: [signature], message: new Transaction({ feePayer: payer, recentBlockhash: PublicKey.default.toBase58() }).add(...instructions).compileMessage() },
    meta: { err: null, logMessages, ...meta } };
}
