"use client";
/** What the site gets if the user approves, in words that hold: nothing the site sent is shown but the claim itself. */
import type { HandoffLoginRequest } from "@ghostlink/sdk";
import { claimAmount, slotsToText, type RequestFacts } from "../lib/consent";
import { s } from "../lib/styles";

export function SiteReceives({ claim, sessionSlots, facts }: { claim: HandoffLoginRequest["claim"]; sessionSlots: bigint; facts: RequestFacts }) {
  const asked = claim && claimAmount(claim, facts.decimals);
  return (
    <section style={s.section} aria-labelledby="shares-heading">
      <h2 id="shares-heading" style={s.h2}>The site will receive</h2>
      <ul style={s.list}>
        <li>An ID that only this site sees. It is the same each time you sign in here, and different on every other site.</li>
        {claim && asked && (
          <li>Proof that your wallet held at least <strong>{asked.amount}</strong> {asked.unit}{asked.mint && <> <span style={s.code}>{asked.mint}</span></>} in
            a snapshot taken within {slotsToText(claim.maxAgeSlots, facts.slotMs)} before this sign-in.</li>
        )}
        <li>A sign-in that lasts {slotsToText(sessionSlots, facts.slotMs)}.</li>
      </ul>
      <p style={s.muted}>It will not receive your wallet address or your IDs on other sites.</p>
      {claim && (
        <p style={s.note}>Snapshots are public and show each wallet&apos;s balance. If only a few wallets have a recent
          snapshot that fits, this site may be able to tell which one is yours. It gets easier if you take a snapshot
          just before you sign in, or a new one for every visit. Take snapshots ahead of time.</p>
      )}
      <p style={s.muted}>If you later open a spending pocket at this site, its public record will show this ID next to the
        pocket&apos;s home address. Use a home address you use for nothing else.</p>
    </section>
  );
}
