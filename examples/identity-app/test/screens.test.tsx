/** The screens, driven through their buttons: what each one does, shows, and sends to a site. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HandoffLoginRequest } from "@ghostlink/sdk";
import type { ApproveParams } from "../lib/approve";
import { ARM_DELAY_MS } from "../lib/arming";
import { button, find, mount, render, settle, text } from "./hooks";
import { config, derive, pageContext, secrets, wallet } from "./context";

vi.mock("react", async (original) => (await import("./hooks")).withHooks(await original()));

/** Stands in for proving where a test needs it to succeed; the real one runs everywhere else. */
let prove: ((request: HandoffLoginRequest) => Promise<string>) | undefined;
vi.mock("../lib/approve", async (original) => {
  const real = await original<typeof import("../lib/approve")>();
  return { ...real, approveLogin: (params: ApproveParams) => prove ? prove(params.request) : real.approveLogin(params) };
});

const {
  HANDOFF_FAILURE_TEXT, HANDOFF_PROTOCOL, HANDOFF_VERSION, IndexerRequestError, OwnerActionUnconfirmedError, RelayerOperationExpiredError, RelayerOperationPendingError,
  SweepIncompleteError,
} = await import("@ghostlink/sdk");
const { bytesToHex } = await import("@ghostlink/common");
const { ed25519 } = await import("@noble/curves/ed25519.js");
const { Handoff } = await import("../components/handoff");
const { Pockets, Registration, Snapshot } = await import("../components/home");
const { Unlock } = await import("../components/ui");

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); prove = undefined; });

const flat = (tree: Parameters<typeof text>[0]) => text(tree).replace(/\s+/g, " ").trim();
const SITE = "https://app.example.com";

describe("the sign-in window", () => {
  let sent: { message: Record<string, unknown>; to: string }[];
  let ask: (claim?: Record<string, string>) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const opener = { closed: false, postMessage: (message: Record<string, unknown>, to: string) => { sent.push({ message: structuredClone(message), to }); } };
    const page = {
      opener, location: { origin: "https://id.example.com", host: "id.example.com" }, localStorage: { getItem: () => null, setItem: () => undefined },
      addEventListener: (type: string, f: (event: unknown) => void) => { listeners.set(type, (listeners.get(type) ?? new Set()).add(f)); },
      removeEventListener: (type: string, f: (event: unknown) => void) => { listeners.get(type)?.delete(f); },
    };
    vi.stubGlobal("window", page);
    vi.stubGlobal("localStorage", page.localStorage);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => true }));
    const key = ed25519.getPublicKey(new Uint8Array(32).fill(4));
    ask = (claim) => {
      for (const f of [...listeners.get("message") ?? []]) f({ source: opener, origin: SITE, data: { protocol: HANDOFF_PROTOCOL, version: HANDOFF_VERSION,
        type: "login-request", id: "ab".repeat(32), request: { sessionKeyHex: bytesToHex(key), sessionSlots: "9000", ...(claim ? { claim } : {}) } } });
    };
  });

  /** Opens the window with a request on screen and Approve ready; every lookup the client makes fails with `error`. */
  async function open(error: unknown, claim?: Record<string, string>) {
    const client = { config: {}, slotLengthMs: async () => 200, witness: vi.fn(async () => { throw error; }), currentSlot: async () => 1_000n };
    mount(pageContext({ identity: await derive(), registered: 1n, client: vi.fn(async () => client as never) }));
    const show = () => render(Handoff);
    show();
    ask(claim);
    show();
    await settle();
    show();
    vi.advanceTimersByTime(ARM_DELAY_MS);
    return { show, client };
  }

  it("keeps Approve inactive for a second after the request can be read", async () => {
    const { show, client } = await open(new Error("unused"));
    mount(pageContext({ identity: await derive(), registered: 1n, client: vi.fn(async () => client as never) }));
    show(); ask(); show(); await settle(); show();
    const approve = () => button(show(), "Approve and sign in to app.example.com");
    expect(approve().props["aria-disabled"]).toBe(true);
    approve().props.onClick!();
    await settle();
    expect(client.witness).not.toHaveBeenCalled();
    vi.advanceTimersByTime(ARM_DELAY_MS);
    expect(approve().props["aria-disabled"]).toBe(false);
    approve().props.onClick!();
    await settle();
    expect(client.witness).toHaveBeenCalledOnce();
  });

  it("proves once however often Approve is pressed, and never turns a finished sign-in into an error", async () => {
    const { show } = await open(new Error("unused"));
    let finish!: (appId: string) => void;
    const asked: HandoffLoginRequest[] = [];
    prove = (request) => {
      asked.push(request);
      if (asked.length > 1) return Promise.reject(new Error("this request was already answered"));
      return new Promise((resolve) => { finish = resolve; });
    };
    // Lists this browser kept for the home page, damaged: that is no reason to fail either.
    vi.stubGlobal("localStorage", { getItem: () => "{}", setItem: () => undefined });
    const approve = button(show(), "Approve and sign in"), decline = button(show(), "Decline");
    // The second press comes before the screen has changed, the third and the Decline after.
    approve.props.onClick!();
    approve.props.onClick!();
    decline.props.onClick!();
    await settle();
    expect(button(show(), "Approve and sign in").props["aria-disabled"]).toBe(true);
    button(show(), "Approve and sign in").props.onClick!();
    const off = find(show(), (p) => p.children === "Decline")!;
    expect(off.props).toMatchObject({ off: true });
    off.props.onClick!();
    await settle();
    expect(asked).toHaveLength(1);
    expect(sent.filter(({ message }) => message.type !== "ready")).toEqual([]);
    finish("ID-HERE");
    await settle();
    expect(flat(show())).toContain("You are signed in to app.example.com");
    expect(flat(show())).toContain("ID-HERE");
    expect(find(show(), (p) => p.role === "alert")).toBeUndefined();
    expect(asked).toHaveLength(1);
  });

  it("can be approved or declined again after an attempt that failed", async () => {
    const { show, client } = await open(new IndexerRequestError("/registry", 503, ""));
    button(show(), "Approve and sign in").props.onClick!();
    await settle();
    button(show(), "Try again").props.onClick!();
    show();
    vi.advanceTimersByTime(ARM_DELAY_MS);
    button(show(), "Approve and sign in").props.onClick!();
    await settle();
    expect(client.witness).toHaveBeenCalledTimes(2);
    button(show(), "Try again").props.onClick!();
    button(show(), "Decline").props.onClick!();
    expect(flat(show())).toContain("was told that you declined");
  });

  it("says beside a new snapshot that taking it now can point to the wallet, and keeps the token for the home page", async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v); } });
    const mint = wallet.address;
    const { show } = await open(new IndexerRequestError(`/census/${wallet.address}`, 404, ""), { mint, threshold: "1", maxAgeSlots: "432000" });
    button(show(), "Approve and sign in").props.onClick!();
    await settle();
    expect(() => button(show(), "Take a new, public snapshot")).not.toThrow();
    expect(flat(show())).toMatch(/If you take one and sign in right after, this site may be able to tell which wallet is yours\. It is safer to take it now, give up, and sign in later/);
    mount(pageContext({ identity: await derive() }));
    expect(flat(render(Registration))).toMatch(/Register ahead of time, not in the middle of a sign-in\. Anyone can see when your wallet registered/);
    mount(pageContext({ identity: await derive() }));
    render(Snapshot);
    expect(flat(render(Snapshot))).toMatch(/Take snapshots ahead of time, not in the middle of a sign-in/);
    button(render(Snapshot), `${mint.slice(0, 4)}…`).props.onClick!();
    expect(find(render(Snapshot), (p) => p.id === "mint")!.props.value).toBe(mint);
  });

  const failures: [string, unknown, "not_completed" | "unavailable"][] = [
    ["no registration", new IndexerRequestError(`/registry/binding/${wallet.address}`, 404, `no binding for ${wallet.address}`), "not_completed"],
    ["a busy indexer", new IndexerRequestError(`/registry/binding/${wallet.address}`, 503, `https://indexer.test is scanning ${wallet.address}`), "unavailable"],
    ["a lost connection", new TypeError(`fetch failed: https://indexer.test/registry/binding/${wallet.address}`), "unavailable"],
    ["an unexpected error", new Error(`cannot read https://indexer.test/census/${wallet.address}`), "not_completed"],
  ];
  it.each(failures)("tells the site one fixed sentence when the user gives up after %s", async (_name, error, code) => {
    const { show } = await open(error);
    button(show(), "Approve and sign in").props.onClick!();
    await settle();
    // Nothing goes out by itself: the user may try again.
    expect(sent.filter(({ message }) => message.type !== "ready")).toEqual([]);
    expect(find(show(), (p) => p.role === "alert")).toBeDefined();
    button(show(), "Give up").props.onClick!();
    const [answer, ...more] = sent.filter(({ message }) => message.type !== "ready");
    expect(more).toEqual([]);
    expect(answer).toEqual({ to: SITE, message: { protocol: HANDOFF_PROTOCOL, version: HANDOFF_VERSION, id: "ab".repeat(32),
      type: "login-error", code, message: HANDOFF_FAILURE_TEXT[code] } });
    for (const secret of secrets) expect(JSON.stringify(answer!.message)).not.toContain(secret);
    expect(flat(show())).toContain(code === "unavailable" ? "was told that a service this sign-in needs is not available" : "was told that the sign-in was not completed. It was not told why");
  });

  it("refuses a request that would single the user out, and shows that it did", async () => {
    const { show, client } = await open(new Error("unused"), { mint: wallet.address, threshold: "0", maxAgeSlots: "9000" });
    expect(sent.at(-1)).toMatchObject({ to: SITE, message: { type: "login-error", code: "request_refused" } });
    expect(flat(show())).toMatch(/https:\/\/app\.example\.com asked for: a balance check.*Nothing about you was sent/);
    expect(client.witness).not.toHaveBeenCalled();
  });

  it("answers a decline without asking anyone about the wallet", async () => {
    const { show, client } = await open(new Error("unused"));
    button(show(), "Decline").props.onClick!();
    expect(flat(show())).toContain("was told that you declined");
    expect(client.witness).not.toHaveBeenCalled();
    expect(JSON.stringify(sent.at(-1)!.message)).not.toContain(wallet.address);
  });
});

describe("the pocket screen", () => {
  const home = new Uint8Array(32).fill(8), pocketAddress = new Uint8Array(32).fill(6);
  const state = (expiry: bigint, pending: unknown = null) => ({ home, sessionExpirySlot: expiry, policy: { dailyCapUsdE6: 50_000_000n }, pending });

  async function pockets(result: () => Promise<{ signature: string }>, reread: () => Promise<unknown> = async () => state(0n)) {
    const identity = await derive();
    let acted = false;
    const site = { origin: () => SITE, pocketState: vi.fn(async () => acted ? reread() : state(900n)),
      proveOwnerAction: vi.fn(async ({ action }: { action: string }) => ({ action, pocket: pocketAddress })),
      submitOwnerAction: vi.fn(async (_a: unknown, _o?: { tokenPairs: { mint: Uint8Array }[] }) => { acted = true; return result(); }) };
    const clock = { slot: async () => 600n };
    const client = { deployment: config.deployment, witness: vi.fn(async () => "witness"), forOrigin: vi.fn(() => site),
      currentSlot: () => clock.slot(), slotLengthMs: async () => 400 };
    const page = pageContext({ identity, client: vi.fn(async () => client as never) });
    const confirm = vi.fn((_text: string) => true);
    vi.stubGlobal("window", { confirm });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
    mount(page);
    const show = () => render(Pockets);
    const type = (id: string, value: string) => (find(show(), (p) => p.id === id)!.props.onChange as (e: unknown) => void)({ target: { value } });
    show();
    type("origin", ` ${SITE} `);
    const look = button(show(), "Look up");
    look.props.onClick!();
    await settle();
    return { show, type, site, client, clock, confirm, page };
  }

  it("shows the confirmation and the pocket's new state together after a revoke", async () => {
    const t = await pockets(async () => ({ signature: "SIG-1" }));
    expect(flat(t.show())).toContain("running, ends in about 2 minutes"); // 300 slots of 400 ms
    button(t.show(), "Revoke session").props.onClick!();
    await settle();
    expect(t.confirm.mock.calls[0]![0]).toContain(SITE);
    expect(t.site.proveOwnerAction.mock.calls[0]![0]).toMatchObject({ action: "revoke", witness: "witness" });
    expect(flat(t.show())).toContain("Session ended. Confirmed: SIG-1");
    expect(flat(t.show())).toContain("none (ended, or never opened)");
  });

  it("says when a session's time ran out, and names the slot when the clock cannot be read", async () => {
    const t = await pockets(async () => ({ signature: "unused" }));
    t.clock.slot = async () => 900n;
    button(t.show(), "Look up").props.onClick!();
    await settle();
    expect(flat(t.show())).toContain("over (its time ran out)");
    t.clock.slot = async () => { throw new Error("RPC down"); };
    button(t.show(), "Look up").props.onClick!();
    await settle();
    expect(flat(t.show())).toContain("runs until slot 900");
    expect(t.page.errors).toEqual([]);
  });

  it("keeps the confirmation when the pocket cannot be read again", async () => {
    const t = await pockets(async () => ({ signature: "SIG-2" }), async () => { throw new Error("RPC down"); });
    button(t.show(), "Sweep funds home").props.onClick!();
    await settle();
    expect(flat(t.show())).toMatch(/Funds sent home\. Confirmed: SIG-2\. The pocket could not be read again/);
    expect(t.page.errors).toEqual([]);
  });

  it("names both waits of a change that has not taken effect", async () => {
    const pending = { id: 0n, change: { home: new Uint8Array(32).fill(3) }, borsh: new Uint8Array(33), executableAt: 1_800_086_400n, proposedSlot: 999n, executableFromSlot: 216_999n };
    const t = await pockets(async () => ({ signature: "SIG-4" }), async () => state(0n, pending));
    button(t.show(), "Revoke session").props.onClick!();
    await settle();
    expect(flat(t.show())).toMatch(/new home \S+, not before 2027-01-16 08:00 UTC \(24 hours after it was proposed\) and not before slot 216999 \(216,000 slots after it\)/);
  });

  it("never calls a sweep complete that had to leave something behind", async () => {
    const swept = (notSwept: { state: string; mint?: string }[], lamportsKept = 0n) =>
      new SweepIncompleteError({ signature: "SIG-5" } as never, notSwept.map((s) => ({ source: "ACCOUNT", ...s })) as never, lamportsKept);
    const sweep = async (error: Error) => {
      const t = await pockets(async () => { throw error; });
      button(t.show(), "Sweep funds home").props.onClick!();
      await settle();
      expect(t.page.errors).toEqual([]);
      expect(flat(t.show())).toContain("Confirmed: SIG-5");
      return flat(t.show());
    };
    const frozen = await sweep(swept([{ state: "frozen", mint: "MINT" }, { state: "closed", mint: "OTHER" }]));
    expect(frozen).toMatch(/Not everything was sent home\..*The issuer of MINT froze it in account ACCOUNT.*This pocket holds no OTHER\./);
    expect(frozen).not.toContain("Funds sent home");
    expect(await sweep(swept([], 500_000n))).toMatch(/Not everything was sent home\..*0\.0005 SOL stays in the pocket/);
    // Nothing was left behind here, but the user learns that the token they named is not there.
    expect(await sweep(swept([{ state: "closed", mint: "OTHER" }]))).toMatch(/Funds sent home\. Confirmed: SIG-5\. This pocket holds no OTHER\./);
  });

  it("sweeps the named tokens, two at most, and never says confirmed for an action the chain does not show", async () => {
    const t = await pockets(async () => { throw new OwnerActionUnconfirmedError("sweep", {} as never); });
    const mint = (n: number) => wallet.address.slice(0, -1) + n;
    t.type("mints", `${mint(1)}, ${mint(2)} ${mint(3)}`);
    button(t.show(), "Sweep funds home").props.onClick!();
    await settle();
    expect(t.page.errors).toEqual([expect.stringContaining("at most two token mints")]);
    expect(t.site.proveOwnerAction).not.toHaveBeenCalled();
    t.type("mints", "");
    button(t.show(), "Sweep funds home").props.onClick!();
    await settle();
    expect(t.page.errors[1]).toMatch(/chain does not show it/);
    expect(flat(t.show())).not.toContain("Confirmed");
  });

  it("does nothing when the user does not confirm, and says that a pocket's record is public", async () => {
    const t = await pockets(async () => ({ signature: "SIG-3" }));
    t.confirm.mockReturnValue(false);
    button(t.show(), "Revoke session").props.onClick!();
    await settle();
    expect(t.site.submitOwnerAction).not.toHaveBeenCalled();
    expect(flat(t.show())).toContain("record is public and shows your ID at that site next to the home address");
  });
});

describe("choosing a passkey", () => {
  const unlock = (over: Parameters<typeof pageContext>[0], register = true) => {
    const page = pageContext(over);
    mount(page);
    return { page, tree: render(() => Unlock({ register })) };
  };
  const withPasskeys = () => { vi.stubGlobal("navigator", { credentials: {} }); vi.stubGlobal("PublicKeyCredential", class {}); };

  it("offers one before registration, with what losing it means", () => {
    withPasskeys();
    const { page, tree } = unlock({ registered: null });
    expect(flat(tree)).toMatch(/cannot use your identity: it would need your passkey too/);
    expect(flat(tree)).toMatch(/If you lose it, you lose this identity/);
    button(tree, "Protect with a passkey").props.onClick!();
    expect(page.unlock).toHaveBeenLastCalledWith("new-passkey");
    button(tree, "Continue without a passkey").props.onClick!();
    expect(page.unlock).toHaveBeenLastCalledWith("wallet");
  });

  it("lets a registered user pick another passkey than the remembered one, also after a wrong one was forgotten", () => {
    withPasskeys();
    for (const over of [{ savedPasskey: true }, { wrongPasskey: true }]) {
      const { page, tree } = unlock({ registered: 5n, ...over });
      button(tree, "Use another passkey").props.onClick!();
      expect(page.unlock).toHaveBeenLastCalledWith("another-passkey");
      expect(() => button(tree, "Unlock without a passkey")).not.toThrow();
    }
    expect(() => button(unlock({ registered: 5n, wrongPasskey: true }).tree, "Unlock with your passkey")).toThrow(/no button/);
  });

  it("never offers to create one for a registered wallet, or while that is unknown", () => {
    withPasskeys();
    for (const savedPasskey of [false, true]) {
      const { page, tree } = unlock({ registered: 5n, savedPasskey });
      expect(() => button(tree, "Protect with")).toThrow(/no button/);
      button(tree, savedPasskey ? "Unlock with your passkey" : "I protected it with a passkey").props.onClick!();
      expect(page.unlock).toHaveBeenLastCalledWith("passkey");
    }
    const { page, tree } = unlock({ registered: undefined });
    expect(() => button(tree, "Unlock")).toThrow(/no button/);
    button(tree, "Check again").props.onClick!();
    expect(page.checkRegistered).toHaveBeenCalledOnce();
  });

  it("says so where there are no passkeys, and sends unregistered users of the sign-in window to the app first", () => {
    const { tree } = unlock({ registered: null });
    expect(flat(tree)).toContain("does not offer passkeys");
    expect(() => button(tree, "Protect with")).toThrow(/no button/);
    withPasskeys();
    const popup = unlock({ registered: null }, false).tree;
    expect(flat(popup)).toMatch(/has no identity yet\. Open Identity, register one there/);
    expect(flat(popup)).toMatch(/Registering is public.*this site may be able to tell which wallet is yours\. It is safer to register now and sign in at another time/);
    expect(() => button(popup, "Continue without")).toThrow(/no button/);
  });

  it("checks the passkey once more before it registers, and registers nothing when it answers differently", async () => {
    const register = vi.fn(async () => undefined);
    const client = vi.fn(async () => ({ witness: async () => { throw new IndexerRequestError("/registry", 404, ""); }, register }) as never);
    const start = async (page: ReturnType<typeof pageContext>) => {
      mount(page); render(Registration); await settle();
      return button(render(Registration), "Register this identity");
    };
    const identity = await derive(new Uint8Array(32).fill(5));
    const failing = pageContext({ identity, registered: null, client, confirmPasskey: vi.fn(async () => false) });
    (await start(failing)).props.onClick!();
    await settle();
    expect(register).not.toHaveBeenCalled();
    expect(failing.errors).toEqual([expect.stringContaining("Nothing was registered")]);
    expect(flat(render(Registration))).toMatch(/If you lose it, you lose this identity/);
    const good = pageContext({ identity, registered: null, client });
    (await start(good)).props.onClick!();
    await settle();
    expect(register).toHaveBeenCalledOnce();
    expect(good.setRegistered).toHaveBeenCalledWith(identity.commitment);
    // Without a passkey there is nothing to check, only a plain warning.
    const plain = pageContext({ identity: await derive(), registered: null, client });
    const press = await start(plain);
    expect(flat(render(Registration))).toMatch(/No passkey protects this identity/);
    press.props.onClick!();
    await settle();
    expect(plain.confirmPasskey).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledTimes(2);
  });
});

describe("registering", () => {
  async function press(error?: Error) {
    const register = vi.fn(async (_params: unknown, _options?: { timeoutMs?: number; pollMs?: number }) => { if (error) throw error; });
    const page = pageContext({ identity: await derive(), registered: null,
      client: vi.fn(async () => ({ witness: async () => { throw new IndexerRequestError("/registry", 404, ""); }, register }) as never) });
    mount(page);
    render(Registration);
    await settle();
    button(render(Registration), "Register this identity").props.onClick!();
    await settle();
    return { page, register, screen: flat(render(Registration)) };
  }
  const operation = { route: "/register", requestIdHex: "ab".repeat(32), request: { walletPubkey: wallet.address } } as never;
  const receipt = { requestIdHex: "ab".repeat(32), state: "unknown", reason: "expired_without_landing" } as never;

  it("waits long enough for a lost registration to be sent again, and asks the relayer less than its limit allows", async () => {
    const { page, register, screen } = await press();
    const { timeoutMs, pollMs } = register.mock.calls[0]![1]!;
    expect(timeoutMs).toBeGreaterThanOrEqual(180_000);
    expect(2 * 60_000 / pollMs!).toBeLessThan(30);
    expect(page.errors).toEqual([]);
    expect(screen).toContain("Registered. It can be used within a minute.");
  });

  it("says in plain words that nothing was registered, or that it is still under way", async () => {
    for (const [error, text] of [
      [new RelayerOperationExpiredError(operation, receipt, false), "The registration did not go through, and nothing was registered. Try again in a moment."],
      [new RelayerOperationPendingError(operation), "The registration was sent but is not confirmed yet. Press “Register this identity” again to keep waiting for it."],
    ] as const) {
      const { page } = await press(error);
      expect(page.errors).toEqual([text]);
      expect(page.setRegistered).not.toHaveBeenCalled();
    }
  });

  it("counts one that landed after the page stopped waiting as registered, and another identity's as an error", async () => {
    const late = await press(new Error("this wallet is already registered with this identity"));
    expect(late.page.errors).toEqual([]);
    expect(late.screen).toContain("Registered. It can be used within a minute.");
    const other = await press(new Error("this wallet is already registered with a different identity; a registration can never be replaced"));
    expect(other.page.errors).toEqual([expect.stringContaining("a different identity")]);
    expect(other.page.setRegistered).not.toHaveBeenCalled();
  });
});
