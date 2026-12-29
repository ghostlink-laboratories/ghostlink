import { vi } from "vitest";
import { LOCALNET_DEPLOYMENT, bytesToHex, toBase58 } from "@ghostlink/common";
import { deriveIdentity, type DerivedIdentity } from "@ghostlink/sdk";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { IdentityContextValue } from "../components/identity";
import type { PublicConfig } from "../lib/public-config";
import { builtInTokens } from "../lib/tokens";
import type { ConnectedWallet } from "../lib/wallets";

const seed = new Uint8Array(32).fill(7);
const publicKey = ed25519.getPublicKey(seed);
export const wallet: ConnectedWallet = { name: "Test wallet", address: toBase58(publicKey), publicKey, development: false,
  signer: { signMessage: async (message) => ed25519.sign(message, seed) } };

export const config: PublicConfig = {
  appName: "Identity", identityDomain: "id.example.com", deployment: LOCALNET_DEPLOYMENT, indexer: "https://indexer.test", relayer: "https://relayer.test",
  rpc: "https://rpc.test", login: null, owner: { wasmUrl: "/circuits/owner.wasm", zkeyUrl: "/circuits/owner.zkey" },
  pinsFromServedFiles: false, maxSessionSlots: "9000", maxPocketSessionSlots: "216000", tokens: builtInTokens("mainnet-beta"), devWallet: false, problems: [],
};

export const derive = (secondFactor?: Uint8Array): Promise<DerivedIdentity> => deriveIdentity(wallet.signer,
  { cluster: "localnet", domain: "id.example.com", address: wallet.address, ...(secondFactor ? { secondFactor } : {}) });

/** What components read from the page; `errors` collects what the user would see. */
export function pageContext(over: Partial<IdentityContextValue> = {}): IdentityContextValue & { errors: string[] } {
  const errors: string[] = [];
  return {
    config, wallets: [], wallet, identity: null, registered: undefined, savedPasskey: false, wrongPasskey: false, identityDomain: "id.example.com", busy: null, error: null,
    client: vi.fn(async () => { throw new Error("no client in this test"); }),
    checkRegistered: vi.fn(async () => undefined), setRegistered: vi.fn(), confirmPasskey: vi.fn(async () => true), setError: vi.fn(),
    connect: vi.fn(async () => undefined), unlock: vi.fn(async () => undefined), lock: vi.fn(), errors,
    run: async (_label, task) => { try { return await task(); } catch (e) { errors.push((e as Error).message); return undefined; } },
    ...over,
  };
}

/** Everything that would tell a site who is signing in. */
export const secrets = [wallet.address, bytesToHex(publicKey), "indexer.test", "/registry", "/census", "http"];
