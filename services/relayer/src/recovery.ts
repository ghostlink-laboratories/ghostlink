import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  type AccountInfo,
} from "@solana/web3.js";
import type { SkippedSource, SweepReceiptPair } from "@ghostlink/common";
import {
  POCKET_ACCOUNT_SIZE,
  TOKEN,
  ataAddress,
  badRequest,
  createAtaIdempotentIx,
  pocketPda,
  readPocketAccount,
} from "@ghostlink/service-kit";

export interface SweepPair {
  source: PublicKey;
  destination?: PublicKey;
  mint?: PublicKey;
}
/**
 * One requested token account. With a `destination` it goes into the sweep
 * instruction, a frozen one too: the program writes off its position. The
 * others are left out, and nothing is read, created or paid for them.
 */
export type PreparedPair =
  | { source: PublicKey; destination: PublicKey; mint: PublicKey; skipped?: "frozen" }
  | { source: PublicKey; destination?: undefined; mint?: PublicKey; skipped: Exclude<SkippedSource, "frozen"> };
type Info = AccountInfo<Buffer> | null;
/** One byte more than the account should hold: a caller may name any account, so a larger one is noticed, not downloaded. */
const POCKET_SLICE = { offset: 0, length: POCKET_ACCOUNT_SIZE + 1 },
  TOKEN_SLICE = { offset: 0, length: 165 + 1 };
const INITIALIZED = 1,
  FROZEN = 2;
function token(
  info: Info,
  owner: PublicKey,
  mint: PublicKey,
  destination: boolean,
): boolean {
  if (
    !info ||
    info.executable ||
    !info.owner.equals(TOKEN) ||
    info.data.length !== 165 ||
    // A frozen source is passed through for the program to skip; a
    // destination must be able to receive the transfer.
    !(info.data[108] === INITIALIZED || (!destination && info.data[108] === FROZEN)) ||
    !info.data.subarray(0, 32).equals(mint.toBuffer()) ||
    !info.data.subarray(32, 64).equals(owner.toBuffer())
  )
    return false;
  const delegate = info.data.readUInt32LE(72),
    close = info.data.readUInt32LE(129);
  if (delegate > 1 || close > 1) return false;
  return (
    !destination ||
    (delegate === 0 &&
      (close === 0 || info.data.subarray(133, 165).equals(owner.toBuffer())))
  );
}
/** Solana's limit for one transaction, signatures included. */
export const MAX_TRANSACTION_BYTES = 1232;
/** The most pairs that can ever fit: all into one existing home account. Others are limited by `signedSize`. */
export const MAX_TOKEN_PAIRS = 15;
/** Size once signed. web3.js cannot encode a message far past the limit; that is Infinity here. */
export function signedSize(
  payer: PublicKey,
  instructions: TransactionInstruction[],
): number {
  try {
    const message = new Transaction({
      feePayer: payer,
      blockhash: SystemProgram.programId.toBase58(),
      lastValidBlockHeight: 0,
    })
      .add(...instructions)
      .compileMessage();
    return 1 + 64 * message.header.numRequiredSignatures + message.serialize().length;
  } catch {
    return Infinity;
  }
}
const absent = (info: Info) =>
  !info ||
  (!info.executable &&
    info.owner.equals(SystemProgram.programId) &&
    info.data.length === 0);
/** Whether the pocket can still be swept out of this account, and which mint it holds. */
function readSource(info: Info, pocket: PublicKey, named?: PublicKey):
  | { mint: PublicKey; frozen: boolean; holdsValue: boolean }
  | { mint?: PublicKey; skipped: "closed" | "not_pocket_account" | "other_mint" } {
  if (absent(info)) return { mint: named, skipped: "closed" };
  const mint = info!.data.length === 165 ? new PublicKey(info!.data.subarray(0, 32)) : undefined;
  if (!mint || !token(info, pocket, mint, false)) return { mint: named, skipped: "not_pocket_account" };
  if (named && !named.equals(mint)) return { mint: named, skipped: "other_mint" };
  const frozen = info!.data[108] === FROZEN;
  return { mint, frozen, holdsValue: !frozen && info!.data.readBigUInt64LE(64) > 0n };
}
/** What the caller is told about a pair: where it was sent, or why it was not. */
export function receiptPair(pair: PreparedPair): SweepReceiptPair {
  const source = pair.source.toBase58(), mint = pair.mint?.toBase58();
  return pair.skipped ? { source, ...(mint ? { mint } : {}), skipped: pair.skipped }
    : { source, destination: pair.destination.toBase58(), mint: mint! };
}

/**
 * Omitted destination explicitly asks for a safe home account, including a fresh auxiliary account if needed.
 * Rent is paid only for an account that will receive tokens: closing an empty source returns its own
 * rent to the home, so paying for a new home account as well would hand out the relayer's money.
 * A source that is gone, was replaced or cannot be swept is marked and left out; it never stops the
 * sweep of the others, because whoever holds the session key can close or empty an account at any time.
 * `ends[i]` is how many of `instructions` the first i + 1 pairs need.
 */
export async function prepareRecoverySweep(
  connection: Connection,
  payer: PublicKey,
  pocket: PublicKey,
  home: PublicKey,
  pairs: readonly SweepPair[],
) {
  if (
    pairs.length > MAX_TOKEN_PAIRS ||
    new Set(pairs.map((p) => p.source.toBase58())).size !== pairs.length ||
    home.equals(pocket)
  )
    throw badRequest("invalid recovery sources or home");
  let floor = await connection.getSlot("confirmed");
  const accept = (slot: number) => {
    if (!Number.isSafeInteger(slot) || slot < 0 || slot < floor)
      throw new Error("stale recovery accounts");
    floor = slot;
  };
  accept(floor);
  const state = await connection.getAccountInfoAndContext(pocket, {
    commitment: "confirmed",
    minContextSlot: floor,
    dataSlice: POCKET_SLICE,
  });
  accept(state.context.slot);
  if (!state.value) throw badRequest("recovery pocket missing");
  const decoded = readPocketAccount(state.value);
  if (!decoded.home.equals(home) || !pocketPda(decoded.appId).equals(pocket))
    throw badRequest("recovery home mismatch");
  const instructions: TransactionInstruction[] = [],
    ends: number[] = [],
    signers: Keypair[] = [],
    created = new Set<string>();
  const resolved: PreparedPair[] = [];
  let rent = 0n;
  if (!pairs.length) return { instructions, ends, signers, rent, pairs: resolved };
  const sources = await connection.getMultipleAccountsInfoAndContext(
    pairs.map((p) => p.source),
    { commitment: "confirmed", minContextSlot: floor, dataSlice: TOKEN_SLICE },
  );
  accept(sources.context.slot);
  if (sources.value.length !== pairs.length)
    throw new Error("incomplete recovery sources");
  const read = pairs.map((p, i) => readSource(sources.value[i]!, pocket, p.mint));
  const destinations = pairs.map((p, i) => {
    const source = read[i]!;
    return "skipped" in source ? undefined : p.destination ?? ataAddress(home, source.mint);
  });
  // Only what a transfer could use: the program never reads a skipped source's destination.
  const wanted = read.flatMap((source, i) => ("skipped" in source || source.frozen ? [] : [destinations[i]!]));
  const infos = new Map<string, Info>();
  if (wanted.length) {
    const accounts = await connection.getMultipleAccountsInfoAndContext(
      wanted,
      { commitment: "confirmed", minContextSlot: floor, dataSlice: TOKEN_SLICE },
    );
    accept(accounts.context.slot);
    if (accounts.value.length !== wanted.length)
      throw new Error("incomplete recovery destinations");
    wanted.forEach((d, i) => infos.set(d.toBase58(), accounts.value[i]!));
  }
  let accountRent: number | undefined;
  const cost = async () => {
    accountRent ??= await connection.getMinimumBalanceForRentExemption(
      165,
      "confirmed",
    );
    if (!Number.isSafeInteger(accountRent) || accountRent <= 0)
      throw new Error("invalid recovery rent");
    return accountRent;
  };
  const automatic = new Map<string, PublicKey>();
  const receiving = new Set<string>();
  read.forEach((source, i) => {
    if (!("skipped" in source) && source.holdsValue) receiving.add(destinations[i]!.toBase58());
  });
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i]!,
      source = read[i]!;
    if ("skipped" in source) {
      resolved.push({ source: pair.source, mint: source.mint, skipped: source.skipped });
      ends.push(instructions.length);
      continue;
    }
    const { mint } = source,
      canonical = ataAddress(home, mint);
    let destination = destinations[i]!;
    if (source.frozen) {
      // Nothing can leave a frozen account: the program skips this pair and
      // never reads its destination, so nothing is created or paid for.
      resolved.push({ source: pair.source, destination, mint, skipped: "frozen" });
      ends.push(instructions.length);
      continue;
    }
    const info = infos.get(destination.toBase58()) ?? null;
    if (!pair.destination && automatic.has(mint.toBase58()))
      destination = automatic.get(mint.toBase58())!;
    else if (token(info, home, mint, true)) {
      /* Use an existing exclusively home-controlled account. */
    } else if (!source.holdsValue && !receiving.has(destination.toBase58())) {
      resolved.push({ source: pair.source, mint, skipped: "empty" });
      ends.push(instructions.length);
      continue;
    } else if (absent(info) && destination.equals(canonical)) {
      if (!created.has(destination.toBase58())) {
        rent += BigInt(await cost());
        instructions.push(createAtaIdempotentIx(payer, home, mint));
        created.add(destination.toBase58());
      }
    } else {
      if (pair.destination)
        throw badRequest(
          "recovery destination unavailable; omit destination for automatic home recovery",
        );
      const account = Keypair.generate(),
        lamports = await cost();
      destination = account.publicKey;
      signers.push(account);
      rent += BigInt(lamports);
      instructions.push(
        SystemProgram.createAccount({
          fromPubkey: payer,
          newAccountPubkey: destination,
          lamports,
          space: 165,
          programId: TOKEN,
        }),
        new TransactionInstruction({
          programId: TOKEN,
          keys: [
            { pubkey: destination, isSigner: false, isWritable: true },
            { pubkey: mint, isSigner: false, isWritable: false },
          ],
          data: Buffer.concat([Buffer.from([18]), home.toBuffer()]),
        }),
      ); // InitializeAccount3: owner is always the confirmed home.
    }
    if (!pair.destination) automatic.set(mint.toBase58(), destination);
    resolved.push({ source: pair.source, destination, mint });
    ends.push(instructions.length);
  }
  return { instructions, ends, signers, rent, pairs: resolved };
}
