import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  type AccountInfo,
} from "@solana/web3.js";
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

/**
 * Omitted destination explicitly asks for a safe home account, including a fresh auxiliary account if needed.
 * Rent is paid only for an account that will receive tokens: closing an empty source returns its own
 * rent to the home, so paying for a new home account as well would hand out the relayer's money.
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
  const resolved: {
    source: PublicKey;
    destination: PublicKey;
    mint: PublicKey;
    frozen?: true;
  }[] = [];
  let rent = 0n;
  if (!pairs.length) return { instructions, ends, signers, rent, pairs: resolved };
  const sources = await connection.getMultipleAccountsInfoAndContext(
    pairs.map((p) => p.source),
    { commitment: "confirmed", minContextSlot: floor, dataSlice: TOKEN_SLICE },
  );
  accept(sources.context.slot);
  if (sources.value.length !== pairs.length)
    throw new Error("incomplete recovery sources");
  const mints = pairs.map((p, i) => {
    const info = sources.value[i];
    if (!info || info.data.length !== 165)
      throw badRequest("invalid recovery source");
    const mint = p.mint ?? new PublicKey(info.data.subarray(0, 32));
    if (!token(info, pocket, mint, false))
      throw badRequest("invalid recovery source or mint");
    return mint;
  });
  const destinations = pairs.map(
    (p, i) => p.destination ?? ataAddress(home, mints[i]!),
  );
  const accounts = await connection.getMultipleAccountsInfoAndContext(
    destinations,
    { commitment: "confirmed", minContextSlot: floor, dataSlice: TOKEN_SLICE },
  );
  accept(accounts.context.slot);
  if (accounts.value.length !== pairs.length)
    throw new Error("incomplete recovery destinations");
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
  const holdsValue = sources.value.map(
    (info) => info!.data[108] !== FROZEN && info!.data.readBigUInt64LE(64) > 0n,
  );
  const receiving = new Set(
    destinations.filter((_, i) => holdsValue[i]).map((d) => d.toBase58()),
  );
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i]!,
      mint = mints[i]!,
      info = accounts.value[i]!,
      canonical = ataAddress(home, mint);
    if (sources.value[i]!.data[108] === FROZEN) {
      // Nothing can leave a frozen account: the program skips this pair and
      // never reads its destination, so nothing is created or paid for.
      resolved.push({
        source: pair.source,
        destination: destinations[i]!,
        mint,
        frozen: true,
      });
      ends.push(instructions.length);
      continue;
    }
    let destination = destinations[i]!;
    if (!pair.destination && automatic.has(mint.toBase58()))
      destination = automatic.get(mint.toBase58())!;
    else if (token(info, home, mint, true)) {
      /* Use an existing exclusively home-controlled account. */
    } else if (!holdsValue[i] && !receiving.has(destination.toBase58())) {
      throw badRequest(
        `token source ${pair.source.toBase58()} is empty and the home has no account for it; leave it out`,
      );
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
