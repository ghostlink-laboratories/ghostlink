"use client";
/**
 * The browser side of "Give this site a budget": fetch the public half of a
 * key this site's server made, ask the identity app to approve a pocket for
 * it, and hand the approval to the server. No private key is ever here.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ApprovePocket } from "@ghostlink/react";
import { hexToBytes } from "@ghostlink/common";
import { policyFromDto, type HandoffPocket, type HandoffPocketBody } from "@ghostlink/sdk";
import type { BudgetButtonConfig } from "../lib/config";
import { button, secondary } from "../lib/styles";

const FAILURES: Record<string, string> = {
  signed_out: "Your sign-in here has ended. Sign in again, then come back to this page.",
  other_user: "The identity that approved is not the one signed in here. Sign in with it first, or approve with the one you signed in with.",
  unknown_key: "This took too long. Reload the page and start again.",
  relayer_refused: "The service that opens the budget did not accept it. If a session for this site is still running, end it in your identity app first.",
  not_opened: "The budget was not opened. Nothing changed. Reload the page and start again.",
  not_confirmed: "The chain has not confirmed the budget yet.",
};

async function post(path: string, body?: unknown): Promise<Record<string, string>> {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const json = await response.json().catch(() => ({})) as Record<string, string>;
  if (!response.ok) throw new Error(FAILURES[json.code ?? ""] ?? `This site could not go on (${json.code ?? response.status}). Try again.`);
  return json;
}

export function BudgetButton({ config }: { config: BudgetButtonConfig }) {
  const router = useRouter();
  const policy = useMemo(() => policyFromDto(config.policy), [config.policy]);
  const [sessionKey, setSessionKey] = useState<Uint8Array | null>(null);
  const [approved, setApproved] = useState<HandoffPocketBody | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const next = useRef<HTMLParagraphElement>(null);
  // The first button is gone once the key is here, so the keyboard and a screen reader move on with it.
  useEffect(() => { if (sessionKey) next.current?.focus(); }, [sessionKey]);

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setFailure(null);
    try { await task(); } catch (e) { setFailure(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  };
  // The same approval can be sent again: the server finds the opening it already started.
  const open = async (body: HandoffPocketBody) => {
    await post("/api/ghostlink/budget/open", body);
    router.refresh();
  };

  return (
    <div>
      {!sessionKey && <button type="button" style={button} disabled={busy}
        onClick={() => void run(async () => setSessionKey(hexToBytes((await post("/api/ghostlink/budget/key")).sessionKeyHex!)))}>
        {busy ? "One moment…" : "Set up a budget"}</button>}
      {sessionKey && !approved && <>
        <p ref={next} tabIndex={-1}>Your identity app opens in a new window and shows the exact rules. Read them there, choose where the money goes back to, and approve or decline.</p>
        <ApprovePocket identityOrigin={config.identityOrigin} deployment={config.deployment} sessionKey={sessionKey}
          sessionSlots={BigInt(config.sessionSlots)} policy={policy} style={button}
          onApproved={(pocket: HandoffPocket) => {
            const body = pocket.toBody();
            setApproved(body);
            void run(() => open(body));
          }} />
      </>}
      {approved && busy && <p>Opening the budget. This can take up to a minute…</p>}
      {approved && !busy && failure && <button type="button" style={secondary} onClick={() => void run(() => open(approved))}>Check again</button>}
      <p role="alert">{failure}</p>
    </div>
  );
}
