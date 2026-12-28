"use client";
/**
 * The identity session of one page: the GhostLink client, the connected
 * wallet and the derived identity. The identity (whose secret derives every
 * site's ID) lives in React state only. It is never stored, never sent and
 * forgotten when the page closes or the user locks it, so every page load
 * asks the wallet to sign the identity message again.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { GhostLink, jsonRpcChainReader, type DerivedIdentity } from "@ghostlink/sdk";
import type { FieldElement } from "@ghostlink/common";
import { createWorkerProver } from "@ghostlink/prover-wasm";
import { WrongPasskeyError, browserPasskeyIds, passkeyStillAnswers, unlockIdentity, type UnlockChoice } from "../lib/passkey";
import type { PublicConfig } from "../lib/public-config";
import { connectWallet, developmentWallet, usable, watchWallets, type ConnectedWallet, type StandardWallet } from "../lib/wallets";

export interface IdentityContextValue {
  config: PublicConfig;
  /** Null until created on first use, or when the configuration is unusable. */
  client: () => Promise<GhostLink>;
  wallets: StandardWallet[];
  wallet: ConnectedWallet | null;
  identity: DerivedIdentity | null;
  /** What the connected wallet registered: null for nothing yet, undefined while that is not known. */
  registered: FieldElement | null | undefined;
  /** Asks again what the wallet registered. */
  checkRegistered: () => Promise<void>;
  setRegistered: (commitment: FieldElement) => void;
  /** True when this browser knows which passkey the connected wallet's identity uses. */
  savedPasskey: boolean;
  /** True after a passkey answered that does not open the connected wallet's identity, until one does. */
  wrongPasskey: boolean;
  /** Whether the passkey still gives the answer the open identity was made with. */
  confirmPasskey: () => Promise<boolean>;
  /** The host shown in the identity message wallets sign. */
  identityDomain: string;
  busy: string | null;
  error: string | null;
  setError: (message: string | null) => void;
  connect: (wallet: StandardWallet | "development") => Promise<void>;
  unlock: (choice: UnlockChoice) => Promise<void>;
  lock: () => void;
  /** Runs `task` with a busy label, keeping its error visible. Resolves undefined on failure. */
  run: <T>(label: string, task: () => Promise<T>) => Promise<T | undefined>;
}

export const IdentityContext = createContext<IdentityContextValue | null>(null);

export function useIdentity(): IdentityContextValue {
  const value = useContext(IdentityContext);
  if (!value) throw new Error("useIdentity must be used inside <IdentityProvider>");
  return value;
}

const passkeyIds = () => browserPasskeyIds(window.localStorage);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function IdentityProvider({ config, children }: { config: PublicConfig; children: ReactNode }) {
  const [wallets, setWallets] = useState<StandardWallet[]>([]);
  const [wallet, setWallet] = useState<ConnectedWallet | null>(null);
  const [identity, setIdentity] = useState<DerivedIdentity | null>(null);
  const [registered, setRegistered] = useState<FieldElement | null | undefined>(undefined);
  const [savedPasskey, setSavedPasskey] = useState(false);
  const [wrongPasskey, setWrongPasskey] = useState(false);
  const factor = useRef<Uint8Array | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [host, setHost] = useState("");
  const clientRef = useRef<Promise<GhostLink> | null>(null);

  useEffect(() => {
    setHost(window.location.host);
    return watchWallets((all) => setWallets(all.filter(usable)));
  }, []);

  const client = useCallback(() => {
    clientRef.current ??= GhostLink.init({
      cluster: config.deployment.cluster,
      deployment: config.deployment,
      indexer: config.indexer,
      relayer: config.relayer,
      chain: jsonRpcChainReader(config.rpc),
      // Proofs run in a Web Worker on this device, from artifacts pinned by SHA-256.
      prover: config.login ? createWorkerProver({ login: config.login, ...(config.owner ? { owner: config.owner } : {}), timeoutMs: 180_000 }) : undefined,
    }).catch((e: unknown) => { clientRef.current = null; throw e; });
    return clientRef.current;
  }, [config]);

  const run = useCallback(async <T,>(label: string, task: () => Promise<T>): Promise<T | undefined> => {
    setBusy(label);
    setError(null);
    try {
      return await task();
    } catch (e) {
      setError(message(e));
      return undefined;
    } finally {
      setBusy(null);
    }
  }, []);

  const lookUp = useCallback(async (of: ConnectedWallet) => {
    setRegistered(undefined);
    const commitment = await run("Checking whether this wallet has an identity…", async () => (await client()).registeredCommitment(of.publicKey));
    if (commitment !== undefined) setRegistered(commitment);
  }, [run, client]);

  const connect = useCallback(async (choice: StandardWallet | "development") => {
    const connected = await run("Connecting the wallet…", async () => choice === "development" ? developmentWallet() : await connectWallet(choice));
    if (!connected) return;
    setIdentity(null);
    setWallet(connected);
    setSavedPasskey(passkeyIds().load(connected.address) !== undefined);
    setWrongPasskey(false);
    await lookUp(connected);
  }, [run, lookUp]);

  const checkRegistered = useCallback(async () => { if (wallet) await lookUp(wallet); }, [wallet, lookUp]);

  const identityDomain = config.identityDomain ?? host;

  const unlock = useCallback(async (choice: UnlockChoice) => {
    if (!wallet || registered === undefined) return;
    const label = choice === "wallet" ? "Waiting for the wallet to sign the identity message (twice)…"
      : "Waiting for your passkey, then for the wallet to sign the identity message (twice)…";
    const unlocked = await run(label, () => unlockIdentity({
      wallet, choice, registered, cluster: config.deployment.cluster, domain: identityDomain, ids: passkeyIds(),
    }).catch((error: unknown) => {
      if (error instanceof WrongPasskeyError) setWrongPasskey(true);
      throw error;
    }));
    setSavedPasskey(passkeyIds().load(wallet.address) !== undefined);
    if (!unlocked) return;
    setWrongPasskey(false);
    factor.current = unlocked.factor;
    setIdentity(unlocked.identity);
  }, [wallet, registered, run, config.deployment.cluster, identityDomain]);

  const confirmPasskey = useCallback(async () =>
    Boolean(wallet && factor.current) && passkeyStillAnswers(wallet!.address, factor.current!, passkeyIds()), [wallet]);

  const lock = useCallback(() => {
    // Overwrite the secret's bytes too; other references (a finished proof's input) were already dropped.
    identity?.secret.fill(0);
    factor.current?.fill(0);
    factor.current = null;
    setIdentity(null);
  }, [identity]);

  const value = useMemo<IdentityContextValue>(() => ({
    config, client, wallets, wallet, identity, registered, checkRegistered, setRegistered, savedPasskey, wrongPasskey, confirmPasskey,
    identityDomain, busy, error, setError, connect, unlock, lock, run,
  }), [config, client, wallets, wallet, identity, registered, checkRegistered, savedPasskey, wrongPasskey, confirmPasskey, identityDomain,
    busy, error, connect, unlock, lock, run]);
  return <IdentityContext.Provider value={value}>{children}</IdentityContext.Provider>;
}
