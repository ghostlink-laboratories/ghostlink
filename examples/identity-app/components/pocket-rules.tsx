"use client";
/**
 * The rules of a pocket in words. Every sentence says what the pocket
 * program enforces (`fill_begin` and `fill_end` in programs/pocket), and
 * nothing the site wrote is repeated: it can only send numbers and addresses.
 */
import { toBase58, type Policy } from "@ghostlink/common";
import { slotsToText } from "../lib/consent";
import type { PocketFacts, TokenFact } from "../lib/pocket";
import { s } from "../lib/styles";
import { knownToken, type KnownToken } from "../lib/tokens";
import { dollars, percent } from "../lib/words";

const least = (...amounts: bigint[]) => amounts.reduce((a, b) => (b < a ? b : a));

function Tokens({ list }: { list: TokenFact[] }) {
  return <>{list.map(({ mint, symbol }, i) => (
    <span key={mint}>{i > 0 && (i === list.length - 1 ? " and " : ", ")}{symbol ? <strong>{symbol}</strong> : <>the token <span style={s.code}>{mint}</span></>}</span>
  ))}</>;
}

export interface PocketRulesProps {
  policy: Policy;
  /** How long the site's key may trade after this approval, in slots. */
  sessionSlots: bigint;
  facts: PocketFacts;
  tokens: readonly KnownToken[];
  /** The rules are on record already: this approval does not set them. */
  onRecord: boolean;
}

export function PocketRules({ policy, sessionSlots, facts, tokens, onRecord }: PocketRulesProps) {
  const allowed = policy.allowedOutMints.map(toBase58);
  const may = ({ mint }: TokenFact) => allowed.length === 0 || allowed.includes(mint);
  const isPriced = (mint: string) => facts.priced.some((token) => token.mint === mint);
  // Buying one priced token needs another one to pay with.
  const buys = facts.priced.length > 1 ? facts.priced.filter(may) : [];
  const unknown = facts.priced.filter((token) => !token.symbol);
  const day = policy.dailyCapUsdE6, trade = least(day, policy.bigActionThresholdUsdE6);
  const named = policy.allowedOutMints.map((mint): TokenFact => ({ mint: toBase58(mint), symbol: knownToken(mint, tokens)?.symbol ?? null }))
    .filter(({ mint }) => !isPriced(mint));
  // Limits for tokens without a price mean something only if the rules let the site buy one.
  const unpriced = allowed.length === 0 || named.length > 0 ? policy.speculative : undefined;
  const lasts = slotsToText(sessionSlots, facts.slotMs), longest = slotsToText(policy.sessionMaxSlots, facts.slotMs);
  return (
    <>
      <section style={s.section} aria-labelledby="rules-heading">
        <h2 id="rules-heading" style={s.h2}>{onRecord ? "The rules of this pocket" : "What this site could do"}</h2>
        <ul style={s.list}>
          <li>Spend at most <strong>{dollars(day)}</strong> in any 24 hours{trade < day
            ? <>, and at most <strong>{dollars(trade)}</strong> in one trade.</> : <>. One trade may use all of it.</>}</li>
          {buys.length > 0 && <li>Buy only <Tokens list={buys} />{unpriced ? ", and the tokens without a price described below" : ""}.</li>}
          {/* Every limit that is signed is on the screen, whatever the rules allow. */}
          {unpriced && facts.priced.length === 1 && <li>Trade <Tokens list={facts.priced} /> only for the tokens without a price described below, and back.</li>}
          <li>Accept a price up to <strong>{percent(policy.maxSlippageBps)}</strong> worse than the reported one, in every trade{unpriced ? " between tokens that have one" : ""}.
            {policy.maxSlippageBps >= 1_000 && " That is a lot: a few trades like that could cost most of the money."}</li>
          <li>Use a reported price that is up to {policy.maxPriceAgeSecs} seconds old.</li>
          <li>Trade for <strong>{lasts}</strong> without asking you again. After that it must ask you
            again{longest === lasts ? "." : <>, and no approval of this pocket can last longer than {longest}.</>}</li>
        </ul>
        <h2 style={s.h2}>What it cannot do</h2>
        <ul style={s.list}>
          <li>Send money out of the pocket to any address but your home address. It can only trade it.</li>
          <li>Use money that is not in the pocket.{!onRecord && " A new pocket is empty until someone sends money to it."}</li>
          <li>Change these rules or your home address.</li>
        </ul>
        <p style={s.note}><strong>Trades that keep to every rule can still lose money.</strong> If the site is dishonest, or someone steals its
          key, bad trades can go on until a limit stops them. Only put in what you can afford to lose.</p>
      </section>
      {unknown.length > 0 && (
        <section style={s.error} aria-labelledby="unknown-heading">
          <h2 id="unknown-heading" style={s.h2}>Risk: {unknown.length === 1 ? "a token" : "tokens"} this app does not know</h2>
          <p style={{ margin: 0 }}>The site chose where the price of <Tokens list={unknown} /> comes from, and this app cannot tell
            whether that is right. If it is wrong, the limits in dollars do not protect you. Look the address up yourself before you approve.</p>
        </section>
      )}
      {unpriced && (
        <section style={s.error} aria-labelledby="unpriced-heading">
          <h2 id="unpriced-heading" style={s.h2}>Risk: tokens without a price</h2>
          <p style={{ marginTop: 0 }}>This site may also buy {named.length > 0 ? <Tokens list={named} /> : <strong>any other token it likes</strong>}. Nobody
            reports a price for {named.length === 1 ? "it" : "them"}, so nothing checks that a trade is fair.
            You could lose <strong>everything</strong> spent this way.</p>
          <ul style={s.list}>
            <li>At most <strong>{dollars(least(trade, policy.noOracleCapUsdE6, unpriced.dailyBuyCapUsdE6, unpriced.maxCostExposureUsdE6))}</strong> in one purchase
              and <strong>{dollars(least(day, unpriced.dailyBuyCapUsdE6))}</strong> in any 24 hours. This counts towards the daily limit above.</li>
            <li>At most <strong>{dollars(unpriced.maxCostExposureUsdE6)}</strong> tied up in such tokens at any time, in at
              most {unpriced.maxPositions} different {unpriced.maxPositions === 1 ? "token" : "tokens"}.</li>
            <li>It may sell them again at any price, even for almost nothing.</li>
          </ul>
        </section>
      )}
    </>
  );
}
