/** The rules of a pocket in words: each limit in dollars, percent, seconds and hours, and nothing a site could have written. */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { pk, toBase58, type Policy } from "@ghostlink/common";
import { PocketRules, type PocketRulesProps } from "../components/pocket-rules";
import { pendingText } from "../lib/owner";
import { builtInTokens, parseTokens } from "../lib/tokens";
import { dollars, dollarsInput, parseDollars, percent } from "../lib/words";
import { SOL, STRANGE, USDC, feed, proposal } from "./pocket-fixtures";

const tokens = [SOL, USDC];
const fact = (token: { mint: string; symbol?: string }) => ({ mint: token.mint, symbol: token.symbol ?? null });
const markup = (policy: Policy, over: Partial<PocketRulesProps> = {}) => renderToStaticMarkup(<PocketRules policy={policy} sessionSlots={9_000n} tokens={tokens} onRecord={false}
  facts={{ slotMs: 200, priced: policy.oracleFeeds.map((f) => fact(tokens.find((t) => t.mint === toBase58(f.mint)) ?? { mint: toBase58(f.mint) })) }} {...over} />);
const text = (...args: Parameters<typeof markup>) => markup(...args).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").replace(/ ([,.])/g, "$1");
const speculative = { dailyBuyCapUsdE6: 15_000_000n, maxCostExposureUsdE6: 40_000_000n, maxPositions: 3, baseMints: [pk(SOL.mint)] };

describe("the rules in words", () => {
  it("names every limit in dollars, percent and time", () => {
    const words = text(proposal({ dailyCapUsdE6: 1_250_500_000n, bigActionThresholdUsdE6: 75_000_000n, maxSlippageBps: 50, maxPriceAgeSecs: 60 }));
    expect(words).toContain("Spend at most $1,250.50 in any 24 hours, and at most $75 in one trade.");
    expect(words).toContain("Buy only USDC and SOL.");
    expect(words).toContain("Accept a price up to 0.5% worse than the reported one, in every trade.");
    expect(words).toContain("Use a reported price that is up to 60 seconds old.");
    expect(words).toContain("Trade for about 30 minutes without asking you again. After that it must ask you again, and no approval of this pocket can last longer than about 12 hours.");
    expect(words).toContain("Trades that keep to every rule can still lose money.");
    for (const unit of [/\bbps\b/i, /\bslots?\b/i, /e6/i, /basis/i, /\b9000\b/, /216000/]) expect(words).not.toMatch(unit);
  });

  it("says when one trade may use the whole day, and when a price may be far off", () => {
    expect(text(proposal({ dailyCapUsdE6: 50_000_000n, bigActionThresholdUsdE6: 90_000_000n }))).toContain("$50 in any 24 hours. One trade may use all of it.");
    expect(text(proposal({ maxSlippageBps: 1_000 }))).toContain("a few trades like that could cost most of the money");
    expect(text(proposal({ maxSlippageBps: 999 }))).not.toContain("could cost most of the money");
  });

  it("lists only what the site may buy, and follows the slot length that was measured", () => {
    expect(text(proposal({ allowedOutMints: [pk(SOL.mint)] }))).toContain("Buy only SOL.");
    expect(text(proposal(), { facts: { slotMs: 400, priced: tokens.map(fact) } })).toContain("Trade for about 60 minutes");
  });

  it("does not tell the owner of an old pocket that it is empty", () => {
    expect(text(proposal())).toContain("A new pocket is empty until someone sends money to it.");
    expect(text(proposal(), { onRecord: true })).not.toContain("is empty");
  });

  it("shows an unknown token by its address, with a risk of its own", () => {
    const words = text(proposal({ oracleFeeds: [feed(USDC), feed(STRANGE)] }));
    expect(words).toContain(`Buy only USDC and the token ${STRANGE.mint}.`);
    expect(words).toMatch(/Risk: a token this app does not know The site chose where the price of the token \S+ comes from/);
    expect(text(proposal())).not.toContain("does not know");
  });
});

describe("every number that is signed", () => {
  const only = { oracleFeeds: [feed(USDC)], noOracleCapUsdE6: 5_000_000n, speculative: { ...speculative, baseMints: [pk(USDC.mint)] } };
  const shapes: [string, Partial<Policy>][] = [
    ["two tokens with a price", {}],
    ["two, and others without", { noOracleCapUsdE6: 10_000_000n, speculative }],
    ["one token with a price, any other", only],
    ["one token with a price, one other", { ...only, allowedOutMints: [pk(USDC.mint), pk(STRANGE.mint)] }],
  ];
  it.each(shapes)("is on the screen: %s", (_name, shape) => {
    const before = text(proposal(shape)), { speculative: spec } = proposal(shape);
    const changes: Partial<Policy>[] = [{ dailyCapUsdE6: 99_000_000n }, { bigActionThresholdUsdE6: 3_000_000n }, { maxSlippageBps: 10_000 }, { maxPriceAgeSecs: 299 },
      { sessionMaxSlots: 100_000n }, ...(spec ? [{ noOracleCapUsdE6: 1_000_000n }, { speculative: { ...spec, dailyBuyCapUsdE6: 2_000_000n } },
        { speculative: { ...spec, maxCostExposureUsdE6: 4_000_000n } }, { speculative: { ...spec, maxPositions: 8 } }] : [])];
    for (const change of changes) expect(text(proposal({ ...shape, ...change })), Object.keys(change)[0]).not.toBe(before);
    expect(text(proposal({ ...shape, maxSlippageBps: 10_000 }))).toMatch(/up to 100% worse than the reported one, .* That is a lot/);
  });

  it("says what one token with a price can be traded for", () => {
    const words = text(proposal(only));
    expect(words).toContain("Trade USDC only for the tokens without a price described below, and back.");
    expect(words).not.toContain("Buy only");
  });
});

describe("a change that is waiting", () => {
  it("says what the new rules would allow", () => {
    const policy = proposal({ dailyCapUsdE6: 900_000_000n, bigActionThresholdUsdE6: 40_000_000n, maxSlippageBps: 2_500, sessionMaxSlots: 9_000n, oracleFeeds: [feed(USDC), feed(STRANGE)],
      noOracleCapUsdE6: 5_000_000n, speculative: { dailyBuyCapUsdE6: 15_000_000n, maxCostExposureUsdE6: 40_000_000n, maxPositions: 3, baseMints: [pk(USDC.mint)] } });
    const words = pendingText({ change: { policy }, executableAt: 1_800_086_400n, executableFromSlot: 216_999n });
    for (const part of ["$900 in any 24 hours", "$40 in one trade", "up to 25% worse", "sessions of about 60 minutes", USDC.mint, STRANGE.mint, "$15 in any 24 hours for tokens without a price"]) {
      expect(words).toContain(part);
    }
  });
});

describe("tokens without a price", () => {
  it("are a separate, marked risk with their own limits, never above the general ones", () => {
    const words = text(proposal({ noOracleCapUsdE6: 10_000_000n, speculative }));
    expect(words).toContain("Buy only USDC and SOL, and the tokens without a price described below.");
    expect(words).toMatch(/Risk: tokens without a price This site may also buy any other token it likes\. Nobody reports a price for them/);
    expect(words).toContain("You could lose everything spent this way.");
    expect(words).toContain("At most $10 in one purchase and $15 in any 24 hours. This counts towards the daily limit above.");
    expect(words).toContain("At most $40 tied up in such tokens at any time, in at most 3 different tokens.");
    expect(words).toContain("It may sell them again at any price, even for almost nothing.");
    expect(text(proposal({ noOracleCapUsdE6: 10_000_000n, dailyCapUsdE6: 5_000_000n, speculative }))).toContain("At most $5 in one purchase and $5 in any 24 hours.");
    expect(markup(proposal({ speculative }))).toContain('aria-labelledby="unpriced-heading"');
  });

  it("are named when the rules name them, and not mentioned when the rules allow none", () => {
    expect(text(proposal({ allowedOutMints: [pk(SOL.mint), pk(STRANGE.mint)], speculative }))).toContain(`This site may also buy the token ${STRANGE.mint}. Nobody reports a price for it,`);
    expect(text(proposal())).not.toContain("without a price");
    // Every token on the list has a price, so these limits never apply.
    expect(text(proposal({ allowedOutMints: [pk(SOL.mint), pk(USDC.mint)], speculative }))).not.toContain("without a price");
  });
});

describe("amounts", () => {
  it("are exact, and what the field shows reads back to the same amount", () => {
    for (const [e6, shown] of [[50_000_000n, "$50"], [500_000n, "$0.50"], [1n, "$0.000001"], [1_234_567_890_000n, "$1,234,567.89"], [(1n << 64n) - 1n, "$18,446,744,073,709.551615"]] as const) {
      expect(dollars(e6)).toBe(shown);
      expect(parseDollars(dollarsInput(e6))).toBe(e6);
    }
    expect([1, 5, 100, 1_050, 10_000].map(percent)).toEqual(["0.01%", "0.05%", "1%", "10.5%", "100%"]);
  });

  it("are taken from plain numbers only", () => {
    expect(parseDollars(" $12.5 ")).toBe(12_500_000n);
    // "1,000" is a thousand to some people and one to others.
    for (const text of ["", "0", "0.00", "1,000", "-5", "1e3", "1.2.3", ".5", "5.", "0x10", "٣", "1.0000001", "9".repeat(15)]) expect(parseDollars(text), text).toBeNull();
  });
});

describe("the list of known tokens", () => {
  const extra = { symbol: "BONK", mint: STRANGE.mint, feedIdHex: STRANGE.feedIdHex, decimals: 5 };
  it("has SOL everywhere and USDC on mainnet, and takes the operator's own", () => {
    expect(builtInTokens("devnet").map((t) => t.symbol)).toEqual(["SOL"]);
    expect(parseTokens([extra], builtInTokens("mainnet-beta")).map((t) => t.symbol)).toEqual(["SOL", "USDC", "BONK"]);
    expect(parseTokens([{ ...SOL, decimals: 8 }], [SOL])).toEqual([{ ...SOL, decimals: 8 }]);
  });
  it("refuses entries that could make one token look like another", () => {
    const bad: [unknown, RegExp][] = [
      [{}, /array/], [[1], /entry 1 is not an object/], [[{ ...extra, symbol: "USDС" }], /letters and digits/], [[{ ...extra, symbol: "" }], /letters and digits/],
      [[{ ...extra, mint: "x" }], /mint address/], [[{ ...extra, feedIdHex: "AB".repeat(32) }], /feedIdHex/], [[{ ...extra, decimals: 5.5 }], /decimals/],
      [[extra, { ...extra, symbol: "TWO" }], /entry 2 repeats a mint/], [[extra, { ...extra, mint: USDC.mint }], /entry 2 repeats a symbol/], [[{ ...extra, symbol: "SOL" }], /same symbol/],
    ];
    for (const [raw, message] of bad) expect(() => parseTokens(raw, [SOL])).toThrow(message);
  });
});
