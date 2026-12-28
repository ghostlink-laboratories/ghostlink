"use client";
/** Small shared pieces: the page frame, buttons that stay focusable while busy, and the wallet panel. */
import { useState, type ReactNode } from "react";
import { prfAvailable } from "@ghostlink/sdk";
import { dimmed, s } from "../lib/styles";
import { requestLocalAirdrop } from "../lib/wallets";
import { useIdentity } from "./identity";

export function Frame({ title, children }: { title?: string; children: ReactNode }) {
  const { config, busy, error, setError } = useIdentity();
  return (
    <main style={s.main}>
      <header style={s.header}>
        <p style={s.appName}>{config.appName}</p>
        <span style={s.muted}>{config.deployment.cluster}</span>
      </header>
      {title && <h1 style={s.h1}>{title}</h1>}
      {config.problems.length > 0 && (
        <div role="alert" style={s.error}>
          <strong>This app is not fully configured.</strong>
          <ul style={s.list}>{config.problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </div>
      )}
      {children}
      <p role="status" aria-live="polite" style={s.status}>{busy ?? ""}</p>
      {error && (
        <div role="alert" style={s.error}>
          <p style={{ margin: 0 }}>{error}</p>
          <button type="button" style={{ ...s.secondary, marginTop: 8 }} onClick={() => setError(null)}>Dismiss</button>
        </div>
      )}
    </main>
  );
}

export function Button({ children, onClick, secondary, off }: { children: ReactNode; onClick: () => void; secondary?: boolean; off?: boolean }) {
  const { busy } = useIdentity();
  const disabled = Boolean(off || busy);
  return (
    <button type="button" aria-disabled={disabled} style={dimmed(secondary ? s.secondary : s.button, disabled)}
      onClick={() => { if (!disabled) onClick(); }}>
      {children}
    </button>
  );
}

/** What a passkey does and what losing it means, wherever the user chooses or registers one. */
export const PASSKEY_SENTENCE = "With a passkey, a page that tricks your wallet into signing the identity message still cannot use your identity: it would need your passkey too.";
export const PASSKEY_WARNING = "The passkey becomes part of the identity for good. If you lose it, you lose this identity: no more sign-ins with it, no control over its pockets, " +
  "and this wallet can never register another one. Use a passkey that your password manager or your devices back up.";

/** Choose a wallet, then derive the identity from it. `register` is false where the user cannot register, in the sign-in window. */
export function WalletPanel({ register = true }: { register?: boolean }) {
  const { config, wallets, wallet, identity, connect, lock, run } = useIdentity();
  const [funded, setFunded] = useState(false);
  if (!wallet) {
    return (
      <section style={s.section} aria-labelledby="wallet-heading">
        <h2 id="wallet-heading" style={s.h2}>Connect a wallet</h2>
        <p style={s.muted}>Your wallet only signs messages here. It is never asked to sign a transaction.</p>
        <div style={s.row}>
          {wallets.map((w) => <Button key={w.name} onClick={() => void connect(w)}>{w.name}</Button>)}
          {config.devWallet && <Button secondary onClick={() => void connect("development")}>Development wallet</Button>}
        </div>
        {wallets.length === 0 && (
          <p style={s.muted}>No Solana wallet found in this browser. Install one that supports the Wallet Standard
            {config.devWallet ? ", or use the development wallet." : "."}</p>
        )}
      </section>
    );
  }
  return (
    <section style={s.section} aria-labelledby="wallet-heading">
      <h2 id="wallet-heading" style={s.h2}>Wallet</h2>
      <p style={s.muted}>{wallet.name}</p>
      <p style={s.code}>{wallet.address}</p>
      {config.deployment.cluster === "localnet" && (
        <div style={s.row}>
          <Button secondary onClick={() => void run("Requesting 2 test SOL from the local validator…", async () => {
            await requestLocalAirdrop(config.rpc, wallet.address);
            setFunded(true);
          })}>Get 2 test SOL</Button>
          {funded && <span role="status">2 test SOL received.</span>}
        </div>
      )}
      {identity ? (
        <>
          <p>Identity unlocked for this page{identity.withFactor ? ", with your passkey" : ""}. It is kept in memory only.</p>
          <div style={s.row}><Button secondary onClick={lock}>Lock</Button></div>
        </>
      ) : <Unlock register={register} />}
    </section>
  );
}

/** The ways to open the identity that fit what the wallet has registered. */
export function Unlock({ register }: { register: boolean }) {
  const { config, busy, registered, savedPasskey, wrongPasskey, identityDomain, checkRegistered, unlock } = useIdentity();
  const again = <div style={s.row}><Button onClick={() => void checkRegistered()}>Check again</Button></div>;
  if (registered === undefined) return busy ? null : <><p>This app could not find out whether this wallet has an identity.</p>{again}</>;
  const signs = <p>To use your identity, the wallet signs a fixed sign-in message for <strong>{identityDomain}</strong> twice.
    The identity is computed from that signature on this device and never leaves it.</p>;
  if (registered !== null) {
    return (
      <>
        {signs}
        <div style={s.row}>
          {savedPasskey || wrongPasskey
            ? <>{savedPasskey && <Button onClick={() => void unlock("passkey")}>Unlock with your passkey</Button>}
              <Button secondary={savedPasskey} onClick={() => void unlock("another-passkey")}>Use another passkey</Button>
              <Button secondary onClick={() => void unlock("wallet")}>Unlock without a passkey</Button></>
            : <><Button onClick={() => void unlock("wallet")}>Unlock identity</Button>
              <Button secondary onClick={() => void unlock("passkey")}>I protected it with a passkey</Button></>}
        </div>
      </>
    );
  }
  if (!register) {
    return (
      <>
        <p>This wallet has no identity yet. <a href="/" target="_blank" rel="noopener">Open {config.appName}</a>, register one there, then come back to this window.</p>
        <p style={s.note}>Registering is public and shows your wallet address. If you sign in right after, this site may be able to
          tell which wallet is yours. It is safer to register now and sign in at another time.</p>
        {again}
      </>
    );
  }
  const passkeys = prfAvailable();
  return (
    <>
      <p>This wallet has no identity yet. Choose how to protect it now: a passkey cannot be added after registering.</p>
      {signs}
      {passkeys || savedPasskey ? <><p>{PASSKEY_SENTENCE}</p><p style={s.note}>{PASSKEY_WARNING}</p></>
        : <p style={s.note}>This browser does not offer passkeys, so the wallet&apos;s signature alone will protect the identity. Never sign the identity message on another site.</p>}
      <div style={s.row}>
        {savedPasskey ? <Button onClick={() => void unlock("passkey")}>Continue with your passkey</Button>
          : passkeys && <Button onClick={() => void unlock("new-passkey")}>Protect with a passkey</Button>}
        <Button secondary={passkeys || savedPasskey} onClick={() => void unlock("wallet")}>Continue without a passkey</Button>
      </div>
    </>
  );
}
