/**
 * Which addresses may be the home of a new pocket. Everything a pocket
 * holds goes back to its home, so an address nobody can use would lose the
 * money. The user types it; a site never proposes one.
 */
import { bytesToHex, pk, toBase58 } from "@ghostlink/common";
import { SESSION_KIND_ED25519, sessionPublicKey, type ChainReader } from "@ghostlink/sdk";

const SYSTEM_PROGRAM = "11111111111111111111111111111111";

/** What a home must not be: the pocket it would empty into, and the site's key. */
export interface HomeContext {
  /** The pocket's own address, base58. */
  pocket: string;
  /** The key the site trades with. */
  sessionKey: Uint8Array;
  /** The wallet the identity is registered with. */
  wallet: Uint8Array;
}

/** A refusal, or a home that may be used, with what the user has to accept first. */
export type HomeCheck = { ok: false; problem: string } | { ok: true; home: Uint8Array; warnings: string[] };

/** The 32 bytes of an address as people copy it, or null while it is not a whole one. */
export function parseHome(text: string): Uint8Array | null {
  try {
    const typed = text.trim(), bytes = pk(typed);
    return bytes.length === 32 && toBase58(bytes) === typed ? bytes : null;
  } catch {
    return null;
  }
}

/** True for an address some private key can sign for. */
function hasKey(address: Uint8Array): boolean {
  try { sessionPublicKey(SESSION_KIND_ED25519, address); return true; } catch { return false; }
}

/**
 * Checks a home the user entered. Reads the account from the chain, and
 * throws when that fails: an address that could not be checked is not used.
 */
export async function checkHome(chain: Pick<ChainReader, "getAccount">, text: string, context: HomeContext): Promise<HomeCheck> {
  const refuse = (problem: string): HomeCheck => ({ ok: false, problem });
  const home = parseHome(text);
  if (!home) return refuse("This is not a Solana address. Copy the whole address from your wallet.");
  const address = toBase58(home), same = (other: Uint8Array) => bytesToHex(home) === bytesToHex(other);
  if (address === SYSTEM_PROGRAM) return refuse("This is Solana's empty address. Nobody can use it, so the money would be lost.");
  if (address === context.pocket) return refuse("This is the pocket itself. The home must be an address of your own.");
  if (same(context.sessionKey)) return refuse("This is the site's own key. The home must be an address of your own.");
  const account = await chain.getAccount(home);
  if (account && (toBase58(account.owner) !== SYSTEM_PROGRAM || account.data.length > 0)) {
    return refuse("This address is not a wallet. It belongs to a program or holds a single token. Use your wallet's own address.");
  }
  const signable = hasKey(home);
  if (!signable && !account) return refuse("No wallet can have this address, so money sent there could be lost. Use an address from a wallet you control.");
  const warnings: string[] = [];
  if (same(context.wallet)) {
    warnings.push("This is the wallet your identity is registered with. If you use it, anyone can see that this wallet and your ID at this site belong " +
      "to the same person. A new address keeps them apart.");
  }
  if (!signable) warnings.push("This address belongs to a shared or program-run wallet. Only use it if you are sure that you can move money out of it.");
  return { ok: true, home, warnings };
}
