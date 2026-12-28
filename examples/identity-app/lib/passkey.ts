/**
 * Unlocking an identity, with or without a passkey.
 *
 * The identity comes from a wallet signature over a fixed message, so a page
 * that tricks the wallet into signing that message once would own the
 * identity for good. A passkey closes that: its answer is mixed into the
 * identity, and only the device or password manager that holds the passkey
 * can give it.
 *
 * The registry keeps one identity per wallet for ever. So a passkey can be
 * added only before registering, and losing it afterwards loses the
 * identity. Everything here follows from that: a passkey is created only for
 * a wallet with no registration, and an identity that is not the registered
 * one is refused at once instead of failing later.
 */
import { PasskeyFactorError, createPasskeyFactor, deriveIdentity, passkeyFactor, type DerivedIdentity } from "@ghostlink/sdk";
import { bytesToHex, hexToBytes, type Cluster, type FieldElement } from "@ghostlink/common";
import type { ConnectedWallet } from "./wallets";

/**
 * How the user chose to unlock: the wallet alone, the passkey this browser
 * remembers (or any, when it remembers none), any passkey they have, or one
 * to create now.
 */
export type UnlockChoice = "wallet" | "passkey" | "another-passkey" | "new-passkey";

/** The passkey answered, but it does not open the identity the wallet registered. The user may hold the right one elsewhere. */
export class WrongPasskeyError extends Error {
  constructor() {
    super("That is not the passkey this wallet registered with. Press “Use another passkey” and pick the one you chose then.");
    this.name = "WrongPasskeyError";
  }
}

export interface Unlocked {
  identity: DerivedIdentity;
  /** The passkey's answer, kept in memory to check the passkey again before registering. Secret. */
  factor: Uint8Array | null;
}

/** Which passkey belongs to which wallet. Credential IDs are public; without one, the platform offers every passkey of this site. */
export interface PasskeyIds {
  load(wallet: string): Uint8Array | undefined;
  save(wallet: string, credentialId: Uint8Array): void;
  forget(wallet: string): void;
}

const KEY = "identity-app:passkeys";

export function browserPasskeyIds(storage: Pick<Storage, "getItem" | "setItem">): PasskeyIds {
  const all = (): Record<string, unknown> => {
    try {
      const saved: unknown = JSON.parse(storage.getItem(KEY) ?? "{}");
      return saved && typeof saved === "object" && !Array.isArray(saved) ? saved as Record<string, unknown> : {};
    } catch { return {}; }
  };
  const write = (ids: Record<string, unknown>) => {
    try { storage.setItem(KEY, JSON.stringify(ids)); }
    catch { /* storage blocked: the platform asks which passkey to use instead */ }
  };
  return {
    load(wallet) {
      const id = Object.hasOwn(all(), wallet) ? all()[wallet] : undefined;
      return typeof id === "string" && /^([0-9a-f]{2})+$/.test(id) ? hexToBytes(id) : undefined;
    },
    save(wallet, credentialId) { write({ ...all(), [wallet]: bytesToHex(credentialId) }); },
    forget(wallet) {
      const { [wallet]: _forgotten, ...others } = all();
      write(others);
    },
  };
}

export interface UnlockParams {
  wallet: ConnectedWallet;
  choice: UnlockChoice;
  /** What the wallet registered (`client.registeredCommitment`), null for nothing. */
  registered: FieldElement | null;
  cluster: Cluster;
  domain: string;
  ids: PasskeyIds;
  /** The WebAuthn calls; replaced in tests. */
  passkeys?: { create: typeof createPasskeyFactor; read: typeof passkeyFactor };
}

const short = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`;

export async function unlockIdentity(params: UnlockParams): Promise<Unlocked> {
  const { wallet, choice, registered, ids } = params;
  const passkeys = params.passkeys ?? { create: createPasskeyFactor, read: passkeyFactor };
  // The passkey first: browsers show its prompt only right after a click, and the wallet's prompts take a while.
  let factor: Uint8Array | null = null;
  if (choice === "new-passkey") {
    if (registered !== null) throw new Error("This wallet has registered its identity already. A passkey can be added only before that.");
    const saved = ids.load(wallet.address);
    try {
      const created = await passkeys.create({ userName: `Identity of wallet ${short(wallet.address)}`, ...(saved ? { excludeCredentialIds: [saved] } : {}) });
      ids.save(wallet.address, created.credentialId);
      factor = created.factor;
    } catch (error) { throw passkeyProblem(error); }
  } else if (choice !== "wallet") {
    try { factor = await passkeys.read(undefined, choice === "passkey" ? ids.load(wallet.address) : undefined); }
    catch (error) { throw passkeyProblem(error); }
    // The user went past the remembered one, so it must not be the one checked again before registering.
    if (choice === "another-passkey") ids.forget(wallet.address);
  }
  const identity = await deriveIdentity(wallet.signer, {
    cluster: params.cluster, domain: params.domain, address: wallet.address, ...(factor ? { secondFactor: factor } : {}),
  });
  if (registered !== null && identity.commitment !== registered) {
    identity.secret.fill(0);
    factor?.fill(0);
    if (factor) {
      // Remembered, it would be the only one the browser ever asks for, and the right one could not be picked.
      ids.forget(wallet.address);
      throw new WrongPasskeyError();
    }
    throw new Error(`This is not the identity this wallet registered. If you protected it with a passkey, unlock it with the passkey. Otherwise it was made under another address than ${params.domain}.`);
  }
  return { identity, factor };
}

/** Reads the passkey once more and checks it answers the same: worth one prompt before a registration that is for ever. */
export async function passkeyStillAnswers(wallet: string, factor: Uint8Array, ids: PasskeyIds, read: typeof passkeyFactor = passkeyFactor): Promise<boolean> {
  let again: Uint8Array;
  try { again = await read(undefined, ids.load(wallet)); }
  catch (error) { throw passkeyProblem(error); }
  const same = bytesToHex(again) === bytesToHex(factor);
  again.fill(0);
  return same;
}

/** A passkey failure as the user should read it. */
function passkeyProblem(error: unknown): unknown {
  if (!(error instanceof PasskeyFactorError)) return error;
  switch (error.code) {
    case "exists": return new Error("This device already has a passkey for this wallet's identity. Unlock with it.");
    case "no-prf": return new Error("This passkey cannot protect an identity: the device or password manager does not support what it takes (the PRF extension). Nothing was registered.");
    case "unavailable": return new Error("This browser does not offer passkeys here.");
    default: return new Error("The passkey was not used: you cancelled, it took too long, or this device does not have it. Try again.");
  }
}
