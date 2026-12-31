# @ghostlink/react

A React button for private sign-in with GhostLink. The button opens the user's identity app in a small window, the user approves there, and your page gets a login proof to send to your server. Your site never holds the user's identity. **Experimental: it runs on a local validator out of the box, and on other networks with your own [deployment](../../docs/DEPLOYMENTS.md). The maintainers run only a [devnet demo](../../docs/DEPLOYMENTS.md#the-public-devnet-demo).**

## Sign in to your site

```tsx
import { ContinueWithGhostLink } from "@ghostlink/react";
import { hexToBytes } from "@ghostlink/common";

/** Posts to your server. A refusal throws, so the button shows it and nobody looks signed in. */
async function post(path: string, body: unknown) {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`Sign-in refused by this site (${response.status}).`);
  return response.json();
}

export function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  return (
    <ContinueWithGhostLink
      identityOrigin="https://id.example.com"
      onSignIn={async (login) => {
        const { challengeId, nonce } = await post("/api/nonce", {});     // a single-use nonce from your server
        await post("/api/verify", { challengeId, ...await login.signChallenge(hexToBytes(nonce)) });
        onSignedIn();                                                    // only after your server said yes
      }}
    />
  );
}
```

`/api/verify` checks the proof with `verifyLogin` and the signature over your nonce with `verifyLoginChallenge`, both from [`@ghostlink/verify`](../verify/README.md), and only then starts a session. [`examples/nextjs-login`](../../examples/nextjs-login) is a complete site with both routes, and the [Next.js guide](../../docs/guides/nextjs-login.md) runs it from a fresh clone.

The button needs no provider and no prover. It opens the window inside the click, so pop-up blockers allow it, and shows "Waiting for approval…" until the user answers. A blocked window, a closed window, a refusal and any error from `onSignIn` appear below the button. When the identity app could not finish, your page learns only that it was not completed, or that a service was not available; the user read the reason in the other window. If the button leaves the page while the window is open, the request is cancelled.

To ask for a token balance as well, pass `claim`:

```tsx
import { ContinueWithGhostLink } from "@ghostlink/react";
import type { HandoffLogin } from "@ghostlink/sdk";

declare const sendToServer: (login: HandoffLogin) => Promise<void>; // as above

export const Members = () => (
  <ContinueWithGhostLink
    identityOrigin="https://id.example.com"
    claim={{ mint: "So11111111111111111111111111111111111111112", threshold: 1_000_000_000n, maxAgeSlots: 432_000n }} // at least 1 SOL, a day or so ago at most
    onSignIn={sendToServer}
  />
);
```

`threshold` is in base units and must be at least 1; `maxAgeSlots` must be at least 9,000 slots, about half an hour. Smaller values could single a user out, so both sides refuse them. Ask for a day (432,000 slots) or more if you can: taking a snapshot is public, and members who need a new one for every visit are easier to recognise. The balance can then be that old. Your server must check the same claim. The button also takes `sessionSlots`, `path` and `timeoutMs`; all are passed to `requestLogin` from `@ghostlink/sdk`, described in [identity handoff](../../docs/IDENTITY-HANDOFF.md).

## Ask for a budget

`<ApprovePocket>` opens the same window and asks the user to let your server's key trade from a **pocket**, an account on chain with spending rules:

```tsx
import { ApprovePocket } from "@ghostlink/react";
import { LOCALNET_DEPLOYMENT, type Policy } from "@ghostlink/common";
import type { HandoffPocketBody } from "@ghostlink/sdk";

declare const policy: Policy;                                                // the rules you propose
declare const openOnServer: (approval: HandoffPocketBody) => Promise<void>;  // your server verifies it and opens the pocket

/** `sessionKey` is the public half of a key your server made. Fetch it before you show the button. */
export const Budget = ({ sessionKey }: { sessionKey: Uint8Array }) => (
  <ApprovePocket
    identityOrigin="https://id.example.com"
    deployment={LOCALNET_DEPLOYMENT}
    sessionKey={sessionKey}
    sessionSlots={216_000n}
    policy={policy}
    onApproved={(pocket) => openOnServer(pocket.toBody())}
  />
);
```

The user chooses where the money can be withdrawn to and may lower the daily limit. Nothing is on chain when `onApproved` runs: your server checks the approval and opens the pocket, as the [budget guide](../../docs/guides/bot-budget.md) shows. Never make the key in the page, and never send its private half there. Trades inside the rules can still lose money.

## Building an identity app

Only an app that holds the user's identity itself needs the rest of this package: a provider that owns one GhostLink client and session, a hook, and the same button with `onLogin`. **Do not do this on an ordinary site.** Whoever controls the page that holds the identity can sign in as the user on every site, for good.

```tsx
import { ContinueWithGhostLink, GhostLinkProvider, useGhostLink } from "@ghostlink/react";
import { createWorkerProver } from "@ghostlink/prover-wasm";
import type { GhostLink, GhostLinkSession } from "@ghostlink/sdk";

declare const wasmUrl: string, zkeyUrl: string, wasmSha256: string, zkeySha256: string; // your proving files and their pins
declare function loginParams(client: GhostLink): Promise<Parameters<GhostLink["prove"]>[0]>; // your app's code
declare function sendToBackend(session: GhostLinkSession): Promise<void>;                    // your app's code

const config = {
  cluster: "localnet" as const,
  indexer: "http://127.0.0.1:8787",
  prover: createWorkerProver({ login: { wasmUrl, zkeyUrl, wasmSha256, zkeySha256 } }), // proves in a Web Worker
};

// Your login flow: derive the identity (deriveIdentity) and gather its witness (client.witness), prove on the device, then send the
// proof with a session-signed server challenge to your backend, which checks both with
// @ghostlink/verify. The SDK guide shows each call.
async function signIn(client: GhostLink): Promise<GhostLinkSession> {
  const session = await client.prove(await loginParams(client));
  await sendToBackend(session);
  return session;
}

export function App() {
  return (
    <GhostLinkProvider config={config}>
      <ContinueWithGhostLink onLogin={signIn} />
      <Status />
    </GhostLinkProvider>
  );
}

function Status() {
  const { status, session } = useGhostLink();
  if (status === "proving") return <p>Proving on this device…</p>;
  return session ? <p>Signed in as {session.appIdBase58}</p> : null;
}
```

[`examples/identity-app`](../../examples/identity-app) is a complete identity app.

## API

`<ContinueWithGhostLink identityOrigin onSignIn claim? sessionSlots? path? timeoutMs? label? busyLabel? className? style? />` asks an identity app for a login, as above. No provider is needed.

`<ApprovePocket identityOrigin deployment sessionKey sessionSlots policy onApproved currentSlot? path? timeoutMs? label? busyLabel? className? style? />` asks an identity app for a pocket, as above. The default label is "Approve a budget". It behaves like the sign-in button: one request at a time, failures below the button, and it cancels when it leaves the page.

`<ContinueWithGhostLink onLogin={flow} label? busyLabel? className? style? />` runs your flow through the provider, shows `busyLabel` (default "Proving…") while it runs, and shows any failure below itself.

`<GhostLinkProvider config={...}>` creates the client from `config` on first use. It reads `config` once: to change it, remount the provider with a new React `key`.

`useGhostLink()` returns:

- `client`: `null` until `ensureClient()` or the first login creates it.
- `ensureClient()`: creates the client (concurrent calls share one) and resolves with it. Call it from an effect when you need the client before the user signs in.
- `login(flow)`: runs your flow with the client. `status` is `"proving"` until it settles, and the session it resolves with becomes `session`. It rejects with the flow's error, which is also kept in `error`.
- `status`: `"idle"`, `"initializing"`, `"proving"`, `"ready"`, or `"error"` when the client failed to initialize (the next call retries).
- `session`, `setSession` and `error`.

While a login runs the button has `aria-busy="true"` and `aria-disabled="true"`, and presses are ignored, so a second click never starts another login. It does not use the `disabled` attribute, so keyboard focus stays on the button; style the busy state with `[aria-disabled="true"]` instead of `:disabled`.

`useGhostLink()`, and the button with `onLogin`, throw when rendered outside a `GhostLinkProvider`.

The session, including its signing key, lives only in React state. Do not persist it.

## Next.js App Router and module format

The built entry starts with `"use client"`, so every export is a client component and you can import the package from a server component without a wrapper file. Props that cross from a server component to a client component must be serializable, though: `config` with a `prover`, `onSignIn`, `onApproved` and `onLogin` hold functions. Render `<GhostLinkProvider>`, `<ContinueWithGhostLink>` and `<ApprovePocket>` from a client component of your own when you pass them, which is the usual case. Nothing runs at import time, and the client is created on first use in the browser.

The identity-app example proves with `createWorkerProver` from [`@ghostlink/prover-wasm`](../prover-wasm/README.md), which runs in a Web Worker so the page stays responsive while a proof runs.

The package is ESM only: `"type": "module"` and an `exports` map with `types`, `import` and `default` conditions. TypeScript finds the types with `moduleResolution` set to `NodeNext` or `Bundler`. React 18 or later is a peer dependency, and the JSX compiles to `react/jsx-runtime`.

Development networks only. See the [SDK](../sdk/README.md), [`@ghostlink/prover-wasm`](../prover-wasm/README.md) and [`@ghostlink/verify`](../verify/README.md).
