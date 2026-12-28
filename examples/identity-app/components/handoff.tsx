"use client";
/**
 * The consent screen a site opens in a popup. The site that is asking is
 * the origin the browser reported for the request (`request.origin`),
 * never anything the request says about itself; that origin is what the
 * user sees and what the proof is made for.
 */
import { useEffect, useRef, useState } from "react";
import { listenForHandoffRequest, rememberDomain, webDomainStore, type HandoffFailureCode, type HandoffLoginRequest, type HandoffPocketRequest } from "@ghostlink/sdk";
import { SLOT_MS_ESTIMATE, toBase58 } from "@ghostlink/common";
import { ASKED_MINTS, approveLogin, explainFailure, snapshotFor, type Failure } from "../lib/approve";
import { armWhenSeen } from "../lib/arming";
import { requestFacts, type RequestFacts } from "../lib/consent";
import { refusedRequest } from "../lib/pocket";
import { dimmed, s } from "../lib/styles";
import { SiteReceives } from "./consent";
import { PocketHandoff, PocketRefused } from "./handoff-pocket";
import { useIdentity } from "./identity";
import { Button, Frame, WalletPanel } from "./ui";

type Phase =
  | { kind: "starting" }
  | { kind: "no-opener" }
  | { kind: "waiting" }
  | { kind: "request" }
  | ({ kind: "failed" } & Failure)
  | { kind: "approved"; appId: string }
  | { kind: "declined" }
  | { kind: "gave-up"; code: HandoffFailureCode }
  | { kind: "refused"; origin: string }
  | { kind: "pocket"; request: HandoffPocketRequest }
  | { kind: "pocket-refused"; origin: string; reason?: string };

/** What the site was told, for the screen that ends an unfinished sign-in: all of it, so nothing is told behind the user's back. */
export const TOLD_THE_SITE: Record<HandoffFailureCode, string> = {
  not_completed: "that the sign-in was not completed. It was not told why",
  unavailable: "that a service this sign-in needs is not available",
  request_refused: "that this app does not accept its request",
};

/** Adds to a list this browser keeps for the home page. A damaged list must not stop a sign-in, or make a finished one look failed. */
function remember(list: string, entry: string): void {
  try { rememberDomain(webDomainStore(list), entry); } catch { /* the home page suggests less */ }
}

export function Handoff() {
  const { config, client, wallet, identity, run } = useIdentity();
  const [phase, setPhase] = useState<Phase>({ kind: "starting" });
  const [request, setRequest] = useState<HandoffLoginRequest | null>(null);
  const [facts, setFacts] = useState<RequestFacts | null>(null);
  const [armed, setArmed] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const [proving, setProving] = useState(false);
  /** Set from the click on Approve until its outcome is on screen: a second click can come before the first one is drawn. */
  const answering = useRef(false);
  const started = useRef(false);

  useEffect(() => {
    // Once per page: React's development double-mount must not start a second responder.
    if (started.current) return;
    started.current = true;
    const responder = listenForHandoffRequest({
      onRequest: (r) => { setRequest(r); setPhase({ kind: "request" }); },
      onRefused: (origin) => setPhase({ kind: "refused", origin }),
      // Without the owner circuit nobody could end a pocket here, so this app does not approve any.
      ...(config.owner ? {
        deployment: config.deployment,
        onPocketRequest: (r: HandoffPocketRequest) => {
          const reason = refusedRequest(r, { maxSessionSlots: BigInt(config.maxPocketSessionSlots), tokens: config.tokens });
          if (reason === null) { setPhase({ kind: "pocket", request: r }); return; }
          r.fail("request_refused");
          setPhase({ kind: "pocket-refused", origin: r.origin, reason });
        },
        onPocketRefused: (origin: string) => setPhase({ kind: "pocket-refused", origin }),
      } : {}),
    });
    setPhase(responder.opened ? { kind: "waiting" } : { kind: "no-opener" });
  }, []);

  // The token's decimals and the current slot length, so the request reads in whole tokens and minutes.
  useEffect(() => {
    if (!request) return;
    let current = true;
    void client().then((gl) => requestFacts(gl, request.claim), () => ({ decimals: null, slotMs: SLOT_MS_ESTIMATE }))
      .then((found) => { if (current) setFacts(found); });
    return () => { current = false; };
  }, [request, client]);

  // Only once the request is on screen as the user will approve it, so not before the facts are in.
  useEffect(() => (phase.kind === "request" && facts ? armWhenSeen({ window, document }, setArmed) : undefined), [phase.kind, facts]);

  const approve = async () => {
    if (!request || !wallet || !identity || !request.open || answering.current) return;
    answering.current = true;
    setProving(true);
    if (request.claim) remember(ASKED_MINTS, toBase58(request.claim.mint));
    // Inside `run`, so that the wallet's buttons rest too: locking the identity now would spoil the proof.
    await run("Keep this window open until it is done.", async () => {
      const gl = await client();
      try {
        const appId = await approveLogin({
          client: gl, identity, wallet: wallet.publicKey, request, maxSessionSlots: BigInt(config.maxSessionSlots),
          onStep: (st) => setStep(st === "witness" ? "Checking your registration…" : st === "proving" ? "Proving on this device…" : "Sending to the site…"),
        });
        setPhase({ kind: "approved", appId });
        remember("identity-app:visited-origins", request.origin);
      } catch (error) {
        setPhase({ kind: "failed", ...explainFailure(error) });
      }
    });
    setStep(null);
    setProving(false);
    answering.current = false;
  };

  const decline = () => {
    if (!request || answering.current) return;
    request.refuse();
    setPhase({ kind: "declined" });
  };

  const snapshot = async () => {
    if (!request?.claim || !wallet) return;
    const gl = await run("Starting…", client);
    if (!gl) return;
    const done = await run("Taking a snapshot of your balance (up to a minute until it can be proved)…", async () => {
      await gl.snapshot(snapshotFor(wallet.publicKey, request.claim!.mint));
      await gl.witness({ identity: identity!, wallet: wallet.publicKey, mint: request.claim!.mint, wait: { timeoutMs: 240_000 } });
      return true;
    });
    if (done) setPhase({ kind: "request" });
  };

  if (phase.kind === "starting") return <Frame><p>Loading…</p></Frame>;
  if (phase.kind === "no-opener") {
    return (
      <Frame title="Nothing to approve">
        <p>This page answers requests from other sites. Open it with a button on a site.</p>
        <p><a href="/">Go to {config.appName}</a></p>
      </Frame>
    );
  }
  if (phase.kind === "refused") {
    return (
      <Frame title="Request refused">
        <p>This app refused what <strong style={s.code}>{phase.origin}</strong> asked for: a balance check set up
          in a way that could point to your wallet. Nothing about you was sent. The site was told only {TOLD_THE_SITE.request_refused}.</p>
        <p>You can close this window.</p>
      </Frame>
    );
  }
  if (phase.kind === "pocket") return <PocketHandoff request={phase.request} />;
  if (phase.kind === "pocket-refused") return <PocketRefused origin={phase.origin} reason={phase.reason} />;
  if (phase.kind === "waiting" || !request) {
    return <Frame title="Waiting for the site"><p>Waiting for the site that opened this window to send its request…</p></Frame>;
  }
  const site = new URL(request.origin);
  if (phase.kind === "approved") {
    return (
      <Frame title="Signed in">
        <p>You are signed in to <strong>{site.host}</strong>. This window closes by itself; if it stays open, close it.</p>
        <p style={s.muted}>Your ID there: <span style={s.code}>{phase.appId}</span></p>
      </Frame>
    );
  }
  if (phase.kind === "declined" || phase.kind === "gave-up") {
    return (
      <Frame title={phase.kind === "declined" ? "Declined" : "Not signed in"}>
        <p>{site.host} was told {phase.kind === "declined" ? "that you declined" : TOLD_THE_SITE[phase.code]}. You can close this window.</p>
      </Frame>
    );
  }

  if (!facts) return <Frame title="Sign-in request"><p>Reading the request…</p></Frame>;
  const claim = request.claim;
  const ready = Boolean(wallet && identity) && config.problems.length === 0;
  const canApprove = ready && armed && request.open && !proving;
  const granted = request.sessionSlots < BigInt(config.maxSessionSlots) ? request.sessionSlots : BigInt(config.maxSessionSlots);
  return (
    <Frame title="Sign-in request">
      <p>This site asks you to sign in:</p>
      <strong style={s.origin}>{request.origin}</strong>
      {site.protocol === "http:" && <p style={s.note}>This site uses an unencrypted local address. Expect this only while developing.</p>}
      <p style={s.muted}>Check the address. Only approve if it is the site you were using.</p>

      <SiteReceives claim={claim} sessionSlots={granted} facts={facts} />

      {phase.kind !== "failed" && <WalletPanel register={false} />}

      {phase.kind === "failed" && (
        <div role="alert" style={s.error}>
          <p style={{ marginTop: 0 }}>{phase.message}</p>
          <div style={s.row}>
            <Button onClick={() => setPhase({ kind: "request" })}>Try again</Button>
            {phase.canSnapshot && claim && <Button secondary onClick={() => void snapshot()}>Take a new, public snapshot</Button>}
            <Button secondary onClick={() => { request.fail(phase.code); setPhase({ kind: "gave-up", code: phase.code }); }}>Give up</Button>
          </div>
          {phase.canSnapshot && claim && (
            <p style={s.note}>A snapshot is public and shows your wallet address and balance. If you take one and sign in right
              after, this site may be able to tell which wallet is yours. It is safer to take it now, give up, and sign in later.</p>
          )}
        </div>
      )}

      {phase.kind === "request" && (
        <div style={s.row}>
          <button type="button" aria-disabled={!canApprove} style={dimmed(s.button, !canApprove)}
            onClick={() => { if (canApprove) void approve(); }}>
            Approve and sign in to {site.host}
          </button>
          <Button secondary off={proving} onClick={decline}>Decline</Button>
        </div>
      )}
      <p role="status" aria-live="polite" style={s.status}>{step ?? (ready && !armed && phase.kind === "request" ? "Approve becomes available in a moment." : "")}</p>
    </Frame>
  );
}
