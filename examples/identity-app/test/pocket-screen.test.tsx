/** The pocket screen, driven through its fields and buttons: what it shows, when Approve works, and what it sends to a site. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HandoffPocketRequest } from "@ghostlink/sdk";
import { ARM_DELAY_MS } from "../lib/arming";
import type { PublicConfig } from "../lib/public-config";
import { button, find, mount, render, settle, text } from "./hooks";
import { config, pageContext, wallet } from "./context";
import { NOW, SITE, SOL, STRANGE, USDC, asked, feed, freshAddress, mintAccount, proposal, record, world, type World } from "./pocket-fixtures";

vi.mock("react", async (original) => (await import("./hooks")).withHooks(await original()));

const { HANDOFF_POCKET_FAILURE_TEXT, HANDOFF_PROTOCOL, policyToDto, softwareSession } = await import("@ghostlink/sdk");
const { bytesToHex } = await import("@ghostlink/common");
const { Handoff } = await import("../components/handoff");
const { PocketHandoff } = await import("../components/handoff-pocket");

const flat = (tree: Parameters<typeof text>[0]) => text(tree).replace(/\s+/g, " ").trim();
/** Proving and hashing take more turns than looking something up. */
const long = async () => { for (let i = 0; i < 40; i++) await settle(); };

let events: { window: EventTarget; document: EventTarget & { visibilityState: string; focused: boolean } };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const document = Object.assign(new EventTarget(), { visibilityState: "visible", focused: true, hasFocus: () => document.focused });
  events = { window: new EventTarget(), document };
  vi.stubGlobal("window", events.window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

type Site = Awaited<ReturnType<typeof asked>>;
/** Shows a request to a user whose identity is open; `arm` waits until Approve may be pressed. */
async function open(over: { w?: World; site?: Site; arm?: boolean; config?: Partial<PublicConfig>; identity?: null } = {}) {
  const w = over.w ?? await world(), site = over.site ?? await asked();
  const context = pageContext({ identity: over.identity === null ? null : w.identity, registered: 1n, client: vi.fn(async () => w.client), config: { ...config, ...over.config } });
  mount(context);
  const show = () => render(() => PocketHandoff({ request: site.request }));
  const update = async () => { for (let i = 0; i < 4; i++) { show(); await settle(); } return show(); };
  await update();
  if (over.arm !== false) vi.advanceTimersByTime(ARM_DELAY_MS);
  const type = async (id: string, value: string) => { (find(show(), (p) => p.id === id)!.props.onChange as (e: unknown) => void)({ target: { value } }); await update(); };
  const approve = () => find(show(), (p) => typeof p.onClick === "function" && p["aria-disabled"] !== undefined && text(p.children).startsWith("Approve"))!;
  const press = async (label: string) => { button(show(), label).props.onClick!(); await long(); return show(); };
  return { w, site, context, show, update, type, approve, press, sent: site.answers };
}

describe("a request for a new pocket", () => {
  it("names the site the browser reported and asks for a home address of the user's own", async () => {
    const t = await open();
    expect(flat(t.show())).toContain(`This site asks to trade with money you put aside for it:${SITE}`);
    expect(flat(t.show())).toContain("It becomes public together with your ID at this site.");
    expect(find(t.show(), (p) => p.id === "home")!.props).toMatchObject({ value: "", "aria-describedby": "home-help home-status" });
    expect(t.approve().props["aria-disabled"]).toBe(true);
    expect(flat(t.show())).toContain("Enter a home address first.");
    expect(flat(t.show())).toContain("You cannot take the approval back until the site has opened the pocket.");
    t.approve().props.onClick!();
    await long();
    expect(t.w.proofs).toBe(0);
    expect(t.sent()).toEqual([]);
  });

  it("sends one approval, however often Approve is pressed, with the user's home and limit", async () => {
    const t = await open(), home = freshAddress();
    await t.type("home", home);
    await t.type("cap", "20");
    expect(find(t.show(), (p) => p.policy !== undefined)!.props).toMatchObject({ policy: { dailyCapUsdE6: 20_000_000n }, onRecord: false });
    const first = t.approve();
    expect(first.props["aria-disabled"]).toBe(false);
    const decline = find(t.show(), (p) => p.children === "Decline")!;
    // The second press and the Decline come before the screen has changed.
    first.props.onClick!();
    first.props.onClick!();
    decline.props.onClick!();
    await settle();
    expect(t.approve()?.props["aria-disabled"] ?? true).toBe(true);
    await long();
    expect(t.w.proofs).toBe(1);
    expect(t.sent()).toMatchObject([{ type: "pocket-result", result: { home, created: true, policy: { dailyCapUsdE6: "20000000" } } }]);
    expect(await t.site.outcome).toHaveProperty("pocket");
    expect(flat(t.show())).toMatch(/shop\.example can now open your pocket\..*Send no money to it until the site shows that the pocket is open\..*To stop the site or get your money back, open Identity/);
  });

  it("does not take a limit above the proposal, or an amount it cannot read", async () => {
    const t = await open();
    await t.type("home", freshAddress());
    for (const [value, help] of [["100.01", "not raise it above $100"], ["1,000", "without commas"], ["0", "above zero"]] as const) {
      await t.type("cap", value);
      expect(t.approve().props["aria-disabled"], value).toBe(true);
      expect(find(t.show(), (p) => p.id === "cap")!.props["aria-invalid"]).toBe(true);
      expect(flat(find(t.show(), (p) => p.id === "cap-status"))).toContain(help);
      // The rules on screen stay the ones the site asked for.
      expect(find(t.show(), (p) => p.policy !== undefined)!.props.policy).toMatchObject({ dailyCapUsdE6: 100_000_000n });
    }
    await t.type("cap", "100");
    expect(t.approve().props["aria-disabled"]).toBe(false);
  });

  it("says why an address cannot be the home, and never uses the answer for another one", async () => {
    const t = await open(), bad = freshAddress();
    const help = () => flat(find(t.show(), (p) => p.id === "home-status"));
    await t.type("home", bad.slice(0, 12));
    expect(help()).toContain("not a whole Solana address yet");
    t.w.chain.accounts.set(bad, mintAccount(6));
    await t.type("home", bad);
    expect(help()).toContain("This address is not a wallet.");
    expect(find(t.show(), (p) => p.id === "home")!.props["aria-invalid"]).toBe(true);
    expect(t.approve().props["aria-disabled"]).toBe(true);
    await t.type("home", freshAddress());
    expect(help()).toContain("This address can be used.");
    expect(t.approve().props["aria-disabled"]).toBe(false);
    (find(t.show(), (p) => p.id === "home")!.props.onChange as (e: unknown) => void)({ target: { value: freshAddress() } });
    // Drawn before the new address was looked up.
    expect(t.approve().props["aria-disabled"]).toBe(true);
  });

  it("warns about the registered wallet and waits until the user accepts that", async () => {
    const t = await open();
    await t.type("home", wallet.address);
    expect(flat(t.show())).toContain("anyone can see that this wallet and your ID at this site belong to the same person");
    expect(t.approve().props["aria-disabled"]).toBe(true);
    const tick = async (checked: boolean) => { (find(t.show(), (p) => p.id === "accept-home")!.props.onChange as (e: unknown) => void)({ target: { checked } }); await t.update(); };
    await tick(true);
    expect(t.approve().props["aria-disabled"]).toBe(false);
    // Another address and back: the user is asked again.
    await t.type("home", freshAddress());
    await t.type("home", wallet.address);
    expect(t.approve().props["aria-disabled"]).toBe(true);
    await tick(true);
    t.approve().props.onClick!();
    await long();
    expect(t.sent()).toMatchObject([{ result: { home: wallet.address } }]);
  });
});

describe("a request from a site that has a pocket", () => {
  it("shows the rules on record, says the proposal is not used, and asks for no address", async () => {
    const w = await world(), state = w.chain.state = record({ pending: { id: 0n, change: { home: wallet.publicKey }, borsh: new Uint8Array(), executableAt: 1_800_086_400n, proposedSlot: 1n, executableFromSlot: 9n } });
    const t = await open({ w });
    expect(flat(t.show())).toMatch(/This site already has a pocket\. The rules below are the ones it has now.*The site asked for other rules\. Those are not used\..*the key it used before stops working/);
    expect(flat(t.show())).toContain("A change is waiting on this pocket: new home");
    expect(find(t.show(), (p) => p.policy !== undefined)!.props).toMatchObject({ policy: state.policy, sessionSlots: 5_000n, onRecord: true });
    expect(find(t.show(), (p) => p.id === "home" || p.id === "cap")).toBeUndefined();
    t.approve().props.onClick!();
    await long();
    expect(t.sent()).toMatchObject([{ type: "pocket-result", result: { created: false, authorizationEpoch: "3", policy: { dailyCapUsdE6: "30000000" } } }]);
    expect(flat(t.show())).toContain("can now use your pocket");
  });

  it("does not claim a difference when the site asked for the same rules", async () => {
    const w = await world();
    w.chain.state = record({ policy: proposal() });
    expect(flat((await open({ w })).show())).not.toContain("asked for other rules");
  });

  it("tells the user, not the site, that nothing can be approved now", async () => {
    const w = await world();
    w.chain.state = record({ maxSessionExpirySlot: NOW + 100_000n });
    const t = await open({ w });
    expect(flat(t.show())).toContain("You approved this site before, and that approval still lasts about 5 hours 40 minutes");
    expect(t.sent()).toEqual([]);
    const after = flat(await t.press("Give up"));
    expect(after).toContain("was told that the approval was not completed. It was not told why");
    expect(t.sent()).toMatchObject([{ type: "login-error", code: "not_completed", message: HANDOFF_POCKET_FAILURE_TEXT.not_completed }]);
  });

  it("looks again after the pocket changed, and approves only what is then on screen", async () => {
    const w = await world();
    w.chain.state = record();
    const t = await open({ w });
    w.whileProving.push(() => { if (w.proofs === 1) w.chain.state = { ...record(), authorizationEpoch: 4n, maxSessionExpirySlot: 0n, policy: proposal({ dailyCapUsdE6: 7_000_000n }) }; });
    t.approve().props.onClick!();
    await long();
    expect(flat(t.show())).toContain("changed while you were deciding, so nothing was sent");
    expect(t.sent()).toEqual([]);
    await t.press("Try again");
    await t.update();
    expect(find(t.show(), (p) => p.policy !== undefined)!.props.policy).toMatchObject({ dailyCapUsdE6: 7_000_000n });
    expect(t.approve().props["aria-disabled"]).toBe(true);
    vi.advanceTimersByTime(ARM_DELAY_MS);
    t.approve().props.onClick!();
    await long();
    expect(t.sent()).toMatchObject([{ result: { authorizationEpoch: "4", policy: { dailyCapUsdE6: "7000000" } } }]);
  });
});

describe("Approve", () => {
  const renewal = async () => { const w = await world(); w.chain.state = record(); return w; };

  it("waits until the rules in force have been on screen for a second, in a window that has the focus", async () => {
    const t = await open({ w: await renewal(), arm: false });
    const pressed = async () => { t.approve().props.onClick!(); await long(); return t.w.proofs; };
    expect(t.approve().props["aria-disabled"]).toBe(true);
    expect(await pressed()).toBe(0);
    vi.advanceTimersByTime(ARM_DELAY_MS - 1);
    expect(await pressed()).toBe(0);
    // Another window comes to the front and goes away again.
    events.document.focused = false;
    events.window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(10 * ARM_DELAY_MS);
    expect(await pressed()).toBe(0);
    events.document.focused = true;
    events.window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(ARM_DELAY_MS - 1);
    expect(await pressed()).toBe(0);
    vi.advanceTimersByTime(1);
    expect(await pressed()).toBe(1);
  });

  it("does not count the time before the pocket was looked up", async () => {
    const w = await renewal(), site = await asked();
    let answer!: () => void;
    const real = w.client.pocketState;
    Object.assign(w.client, { forOrigin: () => ({ origin: () => SITE, pocketState: () => new Promise((resolve) => { answer = () => resolve(real.call(w.client, new Uint8Array(32))); }) }) });
    const t = await open({ w, site });
    vi.advanceTimersByTime(10 * ARM_DELAY_MS);
    expect(t.approve().props["aria-disabled"]).toBe(true);
    expect(flat(t.show())).toContain("Looking up whether you have a pocket at this site");
    answer();
    await t.update();
    expect(t.approve().props["aria-disabled"]).toBe(true);
    vi.advanceTimersByTime(ARM_DELAY_MS);
    expect(t.approve().props["aria-disabled"]).toBe(false);
  });

  it("stays off without an identity, and while this app has a configuration problem", async () => {
    const locked = await open({ w: await renewal(), identity: null });
    expect(locked.approve().props["aria-disabled"]).toBe(true);
    const broken = await open({ w: await renewal(), config: { problems: ["something is missing"] } });
    expect(broken.approve().props["aria-disabled"]).toBe(true);
  });
});

describe("ending a request", () => {
  it("tells the site one fixed thing: declined, or a service was down", async () => {
    const t = await open();
    expect(flat(await t.press("Decline"))).toContain("shop.example was told that you declined");
    expect(await t.site.outcome).toEqual({ code: "refused", identityCode: undefined });

    const w = await world();
    w.chain.down = true;
    const down = await open({ w });
    expect(flat(down.show())).toContain("A service this app needs did not answer");
    expect(down.sent()).toEqual([]);
    await down.press("Give up");
    expect(await down.site.outcome).toEqual({ code: "failed", identityCode: "unavailable" });
  });

  it("refuses rules that count a token's units wrongly, without knowing who the user is", async () => {
    const site = await asked({ policy: proposal({ oracleFeeds: [feed(SOL), feed({ ...STRANGE, decimals: 0 })] }) });
    const t = await open({ site, identity: null });
    expect(find(t.show(), (p) => typeof p.reason === "string")!.props).toMatchObject({ origin: SITE, reason: expect.stringContaining("wrongly") });
    expect(await site.outcome).toEqual({ code: "failed", identityCode: "request_refused" });
  });
});

describe("the window that receives requests", () => {
  /** Opens the app's own page and lets a site post `message` to it. */
  function received(message: (id: string) => Record<string, unknown>, over: Partial<PublicConfig> = {}) {
    const sent: { message: Record<string, any>; to: string }[] = [], listeners = new Set<(event: unknown) => void>();
    const opener = { postMessage: (m: Record<string, unknown>, to: string) => { sent.push({ message: structuredClone(m), to }); } };
    vi.stubGlobal("window", { opener, location: { origin: "https://id.example.com" }, addEventListener: (_: string, f: (event: unknown) => void) => listeners.add(f), removeEventListener: (_: string, f: (event: unknown) => void) => listeners.delete(f) });
    mount(pageContext({ config: { ...config, ...over } }));
    render(Handoff);
    for (const f of [...listeners]) f({ source: opener, origin: SITE, data: message("cd".repeat(32)) });
    return { sent, tree: render(Handoff) };
  }
  const ask = (over: Record<string, unknown> = {}) => (id: string) => ({ protocol: HANDOFF_PROTOCOL, version: 1, type: "pocket-request", id,
    request: { sessionKeyHex: bytesToHex(softwareSession().key32), sessionSlots: "9000", policy: policyToDto(proposal()), ...over } });

  it("offers pockets, and hands a request to the pocket screen", () => {
    const { sent, tree } = received(ask());
    expect(sent).toMatchObject([{ message: { type: "ready", accepts: ["login", "pocket"] } }]);
    expect((find(tree, (p) => p.request !== undefined)!.props.request as HandoffPocketRequest).origin).toBe(SITE);
  });

  it("offers none when it could not end one", () => {
    const { sent, tree } = received(ask(), { owner: null });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).not.toHaveProperty("accepts");
    expect(find(tree, (p) => p.request !== undefined)).toBeUndefined();
  });

  it("refuses at once what depends on the request alone, and shows the user why", () => {
    const wrongFeed = policyToDto(proposal({ oracleFeeds: [feed(USDC), feed({ ...SOL, feedIdHex: "0b".repeat(32) })] }));
    const cases: [Record<string, unknown>, RegExp | undefined][] = [
      [{ sessionSlots: "300000", policy: { ...policyToDto(proposal()), sessionMaxSlots: "400000" } }, /This app allows about 12 hours at most/],
      [{ policy: wrongFeed }, /price of SOL from another place/], [{ policy: { dailyCapUsdE6: "1" } }, undefined], [{ sessionSlots: "300000" }, undefined],
    ];
    for (const [over, reason] of cases) {
      const { sent, tree } = received(ask(over));
      expect(sent.at(-1)).toEqual({ to: SITE, message: { protocol: HANDOFF_PROTOCOL, version: 1, type: "login-error", id: "cd".repeat(32), code: "request_refused",
        message: HANDOFF_POCKET_FAILURE_TEXT.request_refused } });
      const refused = find(tree, (p) => p.origin === SITE)!.props;
      if (reason) expect(refused.reason).toMatch(reason); else expect(refused.reason).toBeUndefined();
    }
  });
});
