"use client";
/**
 * The consent screen for a pocket: may the site that opened this window
 * trade with money the user puts aside, under these rules? The site's name
 * is the origin the browser reported. The home address and the daily limit
 * are the user's; whether a pocket exists comes from the chain.
 */
import { useEffect, useRef, useState } from "react";
import { rememberDomain, webDomainStore, type DerivedIdentity, type HandoffFailureCode, type HandoffPocketRequest } from "@ghostlink/sdk";
import { bytesToHex, policyHash, toBase58 } from "@ghostlink/common";
import type { Failure } from "../lib/approve";
import { armWhenSeen } from "../lib/arming";
import { slotsToText } from "../lib/consent";
import { checkHome, parseHome, type HomeCheck } from "../lib/home";
import { pendingText } from "../lib/owner";
import { PocketStop, approvePocket, explainPocketFailure, findPocket, pocketFacts, type ApprovedPocket, type FoundPocket, type PocketFacts } from "../lib/pocket";
import { dimmed, s } from "../lib/styles";
import { dollars, dollarsInput, parseDollars } from "../lib/words";
import { useIdentity } from "./identity";
import { PocketRules } from "./pocket-rules";
import { Button, Frame, WalletPanel } from "./ui";

type Phase =
  | { kind: "request" }
  | ({ kind: "failed" } & Failure)
  | ({ kind: "approved" } & ApprovedPocket)
  | { kind: "declined" }
  | { kind: "gave-up"; code: HandoffFailureCode }
  | { kind: "refused"; reason: string };

/** What the site was told when a pocket was not approved: all of it. */
export const TOLD_ABOUT_POCKET: Record<HandoffFailureCode, string> = {
  not_completed: "that the approval was not completed. It was not told why",
  unavailable: "that a service this approval needs is not available",
  request_refused: "that this app does not accept its request",
};

/** Shown when this app does not answer a pocket request; `reason` when the site's proposal could be read at all. */
export function PocketRefused({ origin, reason }: { origin: string; reason?: string }) {
  return (
    <Frame title="Request refused">
      <p>This app refused what <strong style={s.code}>{origin}</strong> asked for: a pocket that it could trade with.</p>
      <p>{reason ?? "The rules it sent are not valid, or allow no trade at all."}</p>
      <p>Nothing about you was sent. The site was told only {TOLD_ABOUT_POCKET.request_refused}. You can close this window.</p>
    </Frame>
  );
}

export function PocketHandoff({ request }: { request: HandoffPocketRequest }) {
  const { config, client, wallet, identity, run } = useIdentity();
  const [phase, setPhase] = useState<Phase>({ kind: "request" });
  /** What this app can say about the proposal itself, before it knows who the user is. */
  const [facts, setFacts] = useState<PocketFacts | null>(null);
  /** The pocket on chain, for the identity it was looked up with. */
  const [found, setFound] = useState<(FoundPocket & { identity: DerivedIdentity }) | null>(null);
  const [look, setLook] = useState(0);
  const [cap, setCap] = useState(() => dollarsInput(request.policy.dailyCapUsdE6));
  const [homeText, setHomeText] = useState("");
  const [home, setHome] = useState<{ text: string; check: HomeCheck | "failed" } | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [armed, setArmed] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const [proving, setProving] = useState(false);
  /** Set from the click on Approve until its outcome is on screen, as for a sign-in. */
  const answering = useRef(false);

  const stop = (error: unknown) => setPhase({ kind: "failed", ...explainPocketFailure(error) });

  useEffect(() => {
    let current = true;
    void client().then((gl) => pocketFacts(gl, request.policy, config.tokens)).then((read) => { if (current) setFacts(read); }, (error: unknown) => {
      if (!current) return;
      // Not about the user: the wallet is not even connected when this is decided.
      if (error instanceof PocketStop && error.code === "request_refused") {
        request.fail("request_refused");
        setPhase({ kind: "refused", reason: error.message });
      } else stop(error);
    });
    return () => { current = false; };
  }, [request, client, look]);

  useEffect(() => {
    if (!identity || !facts) return;
    let current = true;
    setFound(null);
    void client().then((gl) => findPocket(gl, identity, request, config.tokens))
      .then((pocket) => { if (current) setFound({ ...pocket, identity }); }, (error: unknown) => { if (current) stop(error); });
    return () => { current = false; };
  }, [request, client, identity, facts]);

  const pocket = found && found.identity === identity ? found : null;
  const state = pocket?.view.state ?? null;

  // Every complete address is looked up; what the check says belongs to that text only.
  useEffect(() => {
    setAccepted(false);
    if (!pocket || state || !wallet || !parseHome(homeText)) return;
    let current = true;
    const show = (check: HomeCheck | "failed") => { if (current) setHome({ text: homeText, check }); };
    void client().then((gl) => checkHome(gl.config.chain!, homeText, { pocket: pocket.view.address, sessionKey: request.session.key32, wallet: wallet.publicKey }))
      .then(show, () => show("failed"));
    return () => { current = false; };
  }, [homeText, pocket, wallet, client]);

  // Approve arms once the rules that would be approved have been on screen, and again when they change.
  useEffect(() => (phase.kind === "request" && pocket ? armWhenSeen({ window, document }, setArmed) : undefined), [phase.kind, pocket]);

  const site = new URL(request.origin);
  const checked = home && home.text === homeText ? home.check : null;
  const warnings = checked && checked !== "failed" && checked.ok ? checked.warnings : [];
  const daily = parseDollars(cap), capValid = daily !== null && daily <= request.policy.dailyCapUsdE6;
  const homeReady = checked !== null && checked !== "failed" && checked.ok && (warnings.length === 0 || accepted);
  const chosen = Boolean(state) || (homeReady && capValid);
  const ready = Boolean(wallet && pocket && chosen) && config.problems.length === 0;
  const canApprove = ready && armed && request.open && !proving;

  const approve = async () => {
    if (!wallet || !identity || !pocket || !request.open || answering.current) return;
    answering.current = true;
    setProving(true);
    await run("Keep this window open until it is done.", async () => {
      try {
        const done = await approvePocket({
          client: await client(), identity, wallet: wallet.publicKey, request, found: pocket,
          ...(state ? {} : { choice: { home: homeText, accepted: accepted ? warnings : [], dailyCapUsdE6: daily! } }),
          onStep: (at) => setStep(at === "witness" ? "Checking your registration and the pocket…" : at === "proving" ? "Proving on this device…" : "Sending to the site…"),
        });
        setPhase({ kind: "approved", ...done });
        try { rememberDomain(webDomainStore("identity-app:visited-origins"), request.origin); } catch { /* the home page suggests less */ }
      } catch (error) {
        stop(error);
      }
    });
    setStep(null);
    setProving(false);
    answering.current = false;
  };

  const decline = () => {
    if (answering.current) return;
    request.refuse();
    setPhase({ kind: "declined" });
  };

  if (phase.kind === "refused") return <PocketRefused origin={request.origin} reason={phase.reason} />;
  if (phase.kind === "approved") {
    return (
      <Frame title="Approved">
        <p><strong>{site.host}</strong> can now {phase.created ? "open your pocket" : "use your pocket"}. This window closes by itself; if it stays open, close it.</p>
        <p>Your pocket: <span style={s.code}>{phase.pocket}</span></p>
        {phase.created && <p style={s.note}>Send no money to it until the site shows that the pocket is open.</p>}
        <p>To stop the site or get your money back, open {config.appName} and look up {site.host} under &quot;Your pocket at a site&quot;.</p>
      </Frame>
    );
  }
  if (phase.kind === "declined" || phase.kind === "gave-up") {
    return (
      <Frame title={phase.kind === "declined" ? "Declined" : "Not approved"}>
        <p>{site.host} was told {phase.kind === "declined" ? "that you declined" : TOLD_ABOUT_POCKET[phase.code]}. You can close this window.</p>
      </Frame>
    );
  }

  const shown = pocket ?? (facts && { policy: request.policy, sessionSlots: request.sessionSlots, facts });
  const differs = state && bytesToHex(policyHash(state.policy)) !== bytesToHex(policyHash(request.policy));
  const homeHelp = checked === "failed" ? "This address could not be checked just now. Change it or try again in a moment."
    : checked && !checked.ok ? checked.problem
    : homeText.trim() && !parseHome(homeText) ? "This is not a whole Solana address yet."
    : checked ? "This address can be used." : homeText.trim() ? "Checking this address…" : "";
  const homeBad = checked === "failed" || Boolean(checked && !checked.ok);
  const capHelp = capValid ? "" : daily !== null ? `You can lower the limit, not raise it above ${dollars(request.policy.dailyCapUsdE6)}.`
    : "Enter an amount above zero in dollars, such as 25 or 12.50, without commas.";
  /** Why Approve is not active yet, or what changed on the screen, for people who do not see it change. */
  const waitingFor = identity && facts && !pocket ? "Looking up whether you have a pocket at this site…"
    : pocket && !state && !homeText.trim() ? "Enter a home address first."
    : ready && !armed ? "Approve becomes available in a moment."
    : state ? "This site already has a pocket. Its rules are shown above." : "";
  return (
    <Frame title="Pocket request">
      <p>This site asks to trade with money you put aside for it:</p>
      <strong style={s.origin}>{request.origin}</strong>
      {site.protocol === "http:" && <p style={s.note}>This site uses an unencrypted local address. Expect this only while developing.</p>}
      <p style={s.muted}>Check the address. Only approve if it is the site you were using, and you trust it with this money.</p>
      <p style={s.muted}>The money sits in a pocket: an account on Solana that enforces the rules below. The site never gets your wallet.</p>

      {!shown && phase.kind === "request" && <p>Reading the request…</p>}
      {state && (
        <div style={s.note}>
          <strong>This site already has a pocket.</strong> The rules below are the ones it has now, and approving does not change them.
          {differs && " The site asked for other rules. Those are not used."} The site gets a new key for the pocket, and the key it used before stops working.
        </div>
      )}
      {shown && <PocketRules policy={!state && capValid ? { ...shown.policy, dailyCapUsdE6: daily } : shown.policy} sessionSlots={shown.sessionSlots}
        facts={shown.facts} tokens={config.tokens} onRecord={Boolean(state)} />}
      {state?.pending && <p style={s.note}>A change is waiting on this pocket: {pendingText(state.pending)}.</p>}

      {phase.kind !== "failed" && <WalletPanel register={false} />}

      {phase.kind === "request" && pocket && (
        <section style={s.section} aria-labelledby="yours-heading">
          <h2 id="yours-heading" style={s.h2}>{state ? "Your home address" : "Your choices"}</h2>
          {state ? <p>Money goes back to <span style={s.code}>{toBase58(state.home)}</span>.</p> : (
            <>
              <label style={{ ...s.label, marginTop: 0 }} htmlFor="home">Home address</label>
              <input id="home" style={s.input} value={homeText} onChange={(e) => setHomeText(e.target.value)} readOnly={proving} spellCheck={false} autoComplete="off"
                aria-invalid={homeBad} aria-describedby="home-help home-status" />
              <p id="home-help" style={s.muted}>This is where your money goes when you take it out, and this app cannot change it later. Use a new
                address from a wallet you control, that you use for nothing else. It becomes public together with your ID at this site.</p>
              <p id="home-status" role="status" aria-live="polite" style={homeBad ? s.status : s.muted}>{homeHelp}</p>
              {warnings.length > 0 && (
                <div style={s.error}>
                  {warnings.map((warning) => <p key={warning} style={{ marginTop: 0 }}>{warning}</p>)}
                  <label><input type="checkbox" id="accept-home" checked={accepted} disabled={proving} onChange={(e) => setAccepted(e.target.checked)} /> Use this address anyway</label>
                </div>
              )}
              <label style={s.label} htmlFor="cap">Daily limit in dollars</label>
              <input id="cap" style={s.input} value={cap} onChange={(e) => setCap(e.target.value)} readOnly={proving} inputMode="decimal" autoComplete="off"
                aria-invalid={!capValid} aria-describedby="cap-help cap-status" />
              <p id="cap-help" style={s.muted}>The site asks for {dollars(request.policy.dailyCapUsdE6)}. You can lower it.</p>
              <p id="cap-status" role="status" aria-live="polite" style={s.status}>{capHelp}</p>
            </>
          )}
        </section>
      )}
      {shown && (
        <p style={s.muted}>If you approve, the site receives your ID there, the address of the pocket, your home address and these rules. It
          does not receive your wallet address{state ? "" : ", unless you enter it as your home address"}. The pocket&apos;s record is public.{!state &&
          " You cannot take the approval back until the site has opened the pocket. After that you can end it on this app's home page. If you approve twice, the site can use either one."}</p>
      )}

      {phase.kind === "failed" && (
        <div role="alert" style={s.error}>
          <p style={{ marginTop: 0 }}>{phase.message}</p>
          <div style={s.row}>
            {/* Look at everything again: what the last attempt read may be what was wrong. */}
            <Button onClick={() => { setFound(null); setFacts(null); setLook(look + 1); setPhase({ kind: "request" }); }}>Try again</Button>
            <Button secondary onClick={() => { request.fail(phase.code); setPhase({ kind: "gave-up", code: phase.code }); }}>Give up</Button>
          </div>
        </div>
      )}

      {phase.kind === "request" && (
        <div style={s.row}>
          <button type="button" aria-disabled={!canApprove} style={dimmed(s.button, !canApprove)} onClick={() => { if (canApprove) void approve(); }}>
            Approve {pocket ? `${slotsToText(pocket.sessionSlots, pocket.facts.slotMs).replace("about ", "")} of trading` : "trading"} for {site.host}
          </button>
          <Button secondary off={proving} onClick={decline}>Decline</Button>
        </div>
      )}
      <p role="status" aria-live="polite" style={s.status}>{step ?? (phase.kind === "request" && !proving ? waitingFor : "")}</p>
    </Frame>
  );
}
