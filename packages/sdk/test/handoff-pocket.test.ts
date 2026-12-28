/**
 * Pocket approval through the identity handoff: what a site may ask for,
 * what the identity app may answer, and that each side refuses the rest.
 * The proof itself is stood in for: its public signals are the ones a real
 * proof of the same input would publish.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  IncrementalTree, LOCALNET_DEPLOYMENT, bytesToHex, hexToBytes, pocketPda, policyHash, registryLeaf, sessionDeployment, toBase58,
  type DeploymentManifest, type Policy,
} from "@ghostlink/common";
import {
  GhostLink, HANDOFF_POCKET_FAILURE_TEXT, HANDOFF_PROTOCOL, HandoffError, buildLoginInput, listenForHandoffRequest, parseHandoffPocket,
  pocketPolicyWithin, policyToDto, requestLogin, requestPocket, sessionPublicKey, softwareSession,
  type DerivedIdentity, type HandoffLoginRequest, type HandoffPocketApproval, type HandoffPocketRequest, type LoginWitnessData,
  type RequestPocketOptions, type SessionPublicKey,
} from "../src/index.js";
import { FakeWindow } from "./fake-browser.js";
import { fixturePolicy } from "./fixture-policy.js";
import { loginSignalsOf } from "./prover.js";

const vectors = JSON.parse(readFileSync(new URL("../../common/fixtures/vectors.json", import.meta.url), "utf8"));
const SITE = "https://shop.example", ID = "https://id.example", OTHER = "https://other.example";
const DEPLOYMENT = LOCALNET_DEPLOYMENT;
const HEADER = { protocol: HANDOFF_PROTOCOL, version: 1 };
const READY = { ...HEADER, type: "ready", accepts: ["login", "pocket"] };
const HOME = new Uint8Array(32).fill(7);
const NOW = 1_000n, ASKED = 9_000n;

const identity: DerivedIdentity = {
  secret: hexToBytes(vectors.identity.sBytes), sField: BigInt(vectors.identity.sField), commitment: BigInt(vectors.identity.commitment),
  deterministic: true, method: "signMessage", withFactor: false,
};
const wallet = hexToBytes(vectors.identity.walletPubkey);
const tree = new IncrementalTree();
tree.append(registryLeaf(wallet, identity.commitment));
const witness: LoginWitnessData = { registry: { walletPubkey: wallet, index: 0, siblings: tree.path(0).siblings, root: tree.root } };
const PROOF = { pi_a: ["1", "2", "1"], pi_b: [["1", "2"], ["3", "4"], ["1", "0"]], pi_c: ["5", "6", "1"], protocol: "groth16", curve: "bn128" };

interface Bound {
  origin?: string; session?: SessionPublicKey; expirySlot?: bigint; home?: Uint8Array; policy?: Policy; epoch?: bigint;
  deployment?: DeploymentManifest; login?: boolean;
}
/** What an identity app proves for a request, with any part replaced. */
function approval(r: { origin: string; session: SessionPublicKey; policy: Policy }, bound: Bound = {}): HandoffPocketApproval & { appId: bigint } {
  const policy = bound.policy ?? r.policy, expirySlot = bound.expirySlot ?? NOW + ASKED, home = bound.home ?? HOME;
  const authorizationEpoch = bound.epoch ?? 0n;
  const { input, appId } = buildLoginInput({ identity, witness, origin: bound.origin ?? r.origin, session: bound.session ?? r.session, expirySlot, home,
    ...(bound.login ? {} : { policy, authorizationEpoch, deployment: sessionDeployment(bound.deployment ?? DEPLOYMENT) }) });
  return { proof: { snarkjsProof: PROOF, publicSignals: loginSignalsOf(input) }, expirySlot, home, policy, authorizationEpoch,
    created: authorizationEpoch === 0n, currentSlot: NOW, appId };
}
/** The same as it goes on the wire. */
const wire = (a: HandoffPocketApproval) => ({
  proof: a.proof.snarkjsProof, publicSignals: a.proof.publicSignals, expirySlot: a.expirySlot.toString(), home: toBase58(a.home),
  policy: JSON.parse(JSON.stringify(policyToDto(a.policy))), authorizationEpoch: a.authorizationEpoch.toString(), created: a.created,
});

const options = (window: FakeWindow, more: Partial<RequestPocketOptions> = {}): RequestPocketOptions => ({
  identityOrigin: ID, window, deployment: DEPLOYMENT, sessionKey: softwareSession().key32, sessionSlots: ASKED, policy: fixturePolicy(), ...more,
});
/** A site whose popup runs `onPocketRequest` through the real responder. */
function site(onPocketRequest: (request: HandoffPocketRequest, popup: FakeWindow) => void) {
  const window = new FakeWindow(SITE);
  window.onOpen = (popup) => queueMicrotask(() => {
    listenForHandoffRequest({ window: popup.self, deployment: DEPLOYMENT, onRequest: () => undefined, onPocketRequest: (r) => onPocketRequest(r, popup) });
  });
  return window;
}
/** An identity app that skips its own checks and posts `result` as it is. */
const unchecked = (result: (r: HandoffPocketRequest) => unknown, type = "pocket-result") => site((r, popup) => {
  popup.self.opener!.postMessage({ ...HEADER, type, id: r.id, result: result(r) }, SITE);
});
const code = (promise: Promise<unknown>) => promise.then(() => "resolved", (e: HandoffError) => e.code);
const wider = (policy: Policy): Policy => ({ ...policy, dailyCapUsdE6: policy.dailyCapUsdE6 + 1n });

afterEach(() => { vi.useRealTimers(); });

// ---- the site ------------------------------------------------------------------

describe("requestPocket (site)", () => {
  it("sends the public key, the lifetime and the rules, and nothing else", async () => {
    let popup!: FakeWindow;
    const window = site((r, p) => { popup = p; r.approve(approval(r)); });
    const session = softwareSession(), policy = fixturePolicy();
    const pending = requestPocket(options(window, { sessionKey: session.key32, policy }));
    expect(window.opens).toHaveLength(1); // before the first await, so the click still counts
    expect(window.opens[0]!.url).toBe(`${ID}/handoff`);
    await pending;
    const [sent] = popup.calls;
    expect(popup.calls).toHaveLength(1);
    expect(sent!.targetOrigin).toBe(ID);
    expect(Object.keys(sent!.message).sort()).toEqual(["id", "protocol", "request", "type", "version"]);
    expect(sent!.message).toMatchObject({ ...HEADER, type: "pocket-request" });
    expect(sent!.message.request).toEqual({ sessionKeyHex: bytesToHex(session.key32), sessionSlots: "9000",
      policy: JSON.parse(JSON.stringify(policyToDto(policy))) });
    expect(popup.closed).toBe(true);
    expect(window.listeners.size).toBe(0);
  });

  it("returns an authorization that opens exactly this pocket, and a body the backend can read", async () => {
    const session = softwareSession(), policy = fixturePolicy();
    const approved = await requestPocket(options(site((r) => r.approve(approval(r))), { sessionKey: session.key32, policy }));
    expect(approved).toMatchObject({ identityOrigin: ID, origin: SITE, created: true, home: HOME });
    expect(approved.authorization).toMatchObject({ expirySlot: NOW + ASKED, authorizationEpoch: 0n, signer: { kind: 0, key32: session.key32 } });
    expect("sign" in approved.authorization.signer).toBe(false);
    expect(approved.pocket).toBe(toBase58(pocketPda(approved.authorization.appId).address));

    const client = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.invalid", origin: SITE });
    const parsed = parseHandoffPocket(JSON.parse(JSON.stringify(approved.toBody())))!;
    expect(parsed.authorization).toEqual(approved.authorization);
    expect(parsed).toMatchObject({ created: true, home: HOME, authorizationEpoch: 0n, expirySlot: NOW + ASKED, key32: session.key32 });
    expect(policyHash(parsed.policy)).toEqual(policyHash(policy));
    // The SDK's own check before a relayer is asked: proof, home and rules belong together.
    expect(toBase58(client.pocketFor(parsed.authorization, parsed.home, parsed.policy).address)).toBe(approved.pocket);
    expect(() => client.pocketFor(parsed.authorization, parsed.home, wider(parsed.policy))).toThrow(/does not match/);
  });

  it("ends at once when the identity app does not offer pockets, and sends it nothing", async () => {
    for (const ready of [{ ...HEADER, type: "ready" }, { ...READY, accepts: ["login"] }, { ...READY, accepts: "pocket" }, { ...READY, accepts: { pocket: true } }]) {
      const window = new FakeWindow(SITE);
      let popup!: FakeWindow;
      window.onOpen = (p) => { popup = p; };
      const outcome = code(requestPocket(options(window)));
      window.receive(popup, ready, "*");
      expect(await outcome).toBe("unsupported_request");
      expect(popup.calls).toHaveLength(0);
      expect(popup.closed).toBe(true);
    }
  });

  it("refuses a request no identity app would accept before opening anything", async () => {
    const window = new FakeWindow(SITE), policy = fixturePolicy();
    const bad: Partial<RequestPocketOptions>[] = [
      { identityOrigin: SITE }, { path: "//other.example/handoff" }, { timeoutMs: 0 },
      { deployment: undefined as never }, { deployment: { ...DEPLOYMENT, pocketProgram: "x" } },
      { sessionKey: new Uint8Array(32) }, { sessionKey: new Uint8Array(64).fill(1) }, { sessionKey: "ab".repeat(32) as never },
      { sessionSlots: 0n }, { sessionSlots: policy.sessionMaxSlots + 1n }, { sessionSlots: 9_000 as never },
      { policy: { ...policy, dailyCapUsdE6: 0n } }, { policy: { ...policy, oracleFeeds: [] } }, { policy: { ...policy, bigActionThresholdUsdE6: 0n } },
      { policy: { ...policy, maxSlippageBps: 10_001 } }, { policy: { ...policy, maxPriceAgeSecs: 9 } }, { policy: { ...policy, maxPriceAgeSecs: 301 } },
      { policy: undefined as never },
    ];
    for (const more of bad) expect(await code(requestPocket(options(window, more)))).toBe("invalid_request");
    expect(window.opens).toHaveLength(0);
  });

  it("refuses an answer that is not for this site, key, home, policy, deployment, epoch or expiry", async () => {
    const stranger = sessionPublicKey(0, softwareSession().key32);
    const moved = { ...DEPLOYMENT, pocketProgram: DEPLOYMENT.censusProgram, censusProgram: DEPLOYMENT.pocketProgram };
    const other = new Uint8Array(32).fill(8);
    const cases: [string, RegExp, (r: HandoffPocketRequest) => unknown][] = [
      ["a proof for another site", /another origin/, (r) => wire(approval(r, { origin: OTHER }))],
      ["a proof for another key", /another session key/, (r) => wire(approval(r, { session: stranger }))],
      ["an expiry the proof does not bind", /session key or expiry/, (r) => ({ ...wire(approval(r)), expirySlot: "10001" })],
      ["a home the proof does not bind", /another home/, (r) => ({ ...wire(approval(r)), home: toBase58(other) })],
      ["wider rules than the proof binds", /other rules/, (r) => ({ ...wire(approval(r)), policy: policyToDto(wider(r.policy)) })],
      ["another epoch than the proof binds", /another epoch/, (r) => ({ ...wire(approval(r, { epoch: 2n })), authorizationEpoch: "3" })],
      ["a proof for another deployment", /another deployment/, (r) => wire(approval(r, { deployment: moved }))],
      ["a login proof", /other rules/, (r) => wire(approval(r, { login: true }))],
      ["no home, epoch or created flag", /does not name/, (r) => { const { home: _home, ...rest } = wire(approval(r)); return rest; }],
      ["a malformed epoch", /does not name/, (r) => ({ ...wire(approval(r)), authorizationEpoch: "-1" })],
      ["a created flag that is not a boolean", /does not name/, (r) => ({ ...wire(approval(r)), created: "true" })],
      ["a rule this version does not know", /does not name/, (r) => ({ ...wire(approval(r)), policy: { ...policyToDto(r.policy), extra: 1 } })],
      ["a new pocket with an epoch", /epoch 0/, (r) => ({ ...wire(approval(r, { epoch: 1n })), created: true })],
      // Approved and bound by the proof, but more than was asked.
      ["a higher daily limit", /not the proposed/, (r) => wire(approval(r, { policy: wider(r.policy) }))],
      ["more slippage", /not the proposed/, (r) => wire(approval(r, { policy: { ...r.policy, maxSlippageBps: r.policy.maxSlippageBps + 1 } }))],
      ["another rule changed with a lower limit", /not the proposed/, (r) =>
        wire(approval(r, { policy: { ...r.policy, dailyCapUsdE6: 1n, bigActionThresholdUsdE6: r.policy.bigActionThresholdUsdE6 + 1n } }))],
      // Homes the user could not withdraw from.
      ["an empty home", /home is empty/, (r) => wire(approval(r, { home: new Uint8Array(32) }))],
      ["the session key as home", /session key/, (r) => wire(approval(r, { home: r.session.key32 }))],
      ["the pocket as home", /pocket itself/, (r) => wire(approval(r, { home: pocketPda(approval(r).appId).address }))],
      ["an unusable proof object", /Groth16/, (r) => ({ ...wire(approval(r)), proof: { ...PROOF, pi_a: ["9".repeat(78), "2", "1"] } })],
    ];
    for (const [what, reason, result] of cases) {
      const error = await requestPocket(options(unchecked(result))).then(() => undefined, (e: HandoffError) => e);
      expect(error, what).toMatchObject({ code: "invalid_response", message: expect.stringMatching(reason) });
    }
    // The site's own configuration counts as well: the same good answer fails against another deployment.
    expect(await code(requestPocket(options(site((r) => r.approve(approval(r))), { deployment: moved })))).toBe("invalid_response");
  });

  it("refuses a holdings claim nobody asked for", async () => {
    const claiming = (r: HandoffPocketRequest) => {
      const result = wire(approval(r));
      result.publicSignals = result.publicSignals.map((s, i) => i === 10 ? "1" : s);
      return result;
    };
    await expect(requestPocket(options(unchecked(claiming)))).rejects.toMatchObject({ code: "invalid_response", message: expect.stringMatching(/holdings claim/) });
    const body = (await requestPocket(options(site((r) => r.approve(approval(r)))))).toBody();
    expect(parseHandoffPocket({ ...body, publicSignals: body.publicSignals.map((s, i) => i === 10 ? "1" : s) })).toBeNull();
  });

  it("accepts a lower daily limit, and any rules when the pocket exists already", async () => {
    const lower = await requestPocket(options(site((r) => r.approve(approval(r, { policy: { ...r.policy, dailyCapUsdE6: 5_000_000n } })))));
    expect(lower).toMatchObject({ created: true, policy: { dailyCapUsdE6: 5_000_000n } });
    expect(lower.toBody().policy.dailyCapUsdE6).toBe("5000000");
    const onRecord = { ...fixturePolicy(), dailyCapUsdE6: 900_000_000n, maxSlippageBps: 300 };
    const existing = await requestPocket(options(site((r) => r.approve({ ...approval(r, { policy: onRecord, epoch: 4n }), created: false }))));
    expect(existing).toMatchObject({ created: false, policy: { dailyCapUsdE6: 900_000_000n }, authorization: { authorizationEpoch: 4n } });
    // A pocket that was never revoked still has epoch 0.
    expect(await requestPocket(options(site((r) => r.approve({ ...approval(r, { policy: onRecord }), created: false }))))).toMatchObject({ created: false });
  });

  it("with a slot reader, refuses a session that is longer than asked or over", async () => {
    const answer = (expirySlot: bigint, currentSlot: () => Promise<bigint>) => requestPocket(options(unchecked((r) => wire(approval(r, { expirySlot }))), { currentSlot }));
    expect(await code(answer(NOW + ASKED, async () => NOW))).toBe("resolved");
    // This page's node may be a little behind the identity app's.
    expect(await code(answer(NOW + ASKED, async () => NOW - 150n))).toBe("resolved");
    await expect(answer(NOW + ASKED, async () => NOW - 151n)).rejects.toMatchObject({ code: "invalid_response", message: expect.stringMatching(/longer than asked/) });
    await expect(answer(NOW, async () => NOW)).rejects.toMatchObject({ code: "invalid_response", message: expect.stringMatching(/expired/) });
    for (const broken of [async () => { throw new Error("node down"); }, async () => 5 as never, () => { throw new Error("sync"); }]) {
      const error = await answer(NOW + ASKED, broken).catch((e: HandoffError) => e) as HandoffError;
      expect(error).toMatchObject({ code: "failed", identityCode: undefined });
      expect(error.message).not.toContain("node down");
    }
  });

  it("lets the first result decide while it is being checked", async () => {
    let release!: (slot: bigint) => void;
    const slot = new Promise<bigint>((resolve) => { release = resolve; });
    const window = site((r, popup) => {
      const post = (message: object) => popup.self.opener!.postMessage({ ...HEADER, id: r.id, ...message }, SITE);
      post({ type: "pocket-result", result: wire(approval(r)) });
      post({ type: "login-refused" });
      post({ type: "pocket-result", result: wire(approval(r, { home: new Uint8Array(32).fill(9) })) });
    });
    const pending = requestPocket(options(window, { currentSlot: () => slot }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    release(NOW);
    expect((await pending).home).toEqual(HOME);
  });

  it("does not take a login result for a pocket, or a pocket result for a login", async () => {
    vi.useFakeTimers();
    const pocket = code(requestPocket(options(unchecked((r) => wire(approval(r)), "login-result"), { timeoutMs: 1_000 })));
    const window = new FakeWindow(SITE);
    window.onOpen = (popup) => queueMicrotask(() => listenForHandoffRequest({ window: popup.self, onRequest: (r: HandoffLoginRequest) => {
      const { input } = buildLoginInput({ identity, witness, origin: SITE, session: r.session, expirySlot: 10_000n, home: new Uint8Array(32) });
      popup.self.opener!.postMessage({ ...HEADER, type: "pocket-result", id: r.id,
        result: { proof: PROOF, publicSignals: loginSignalsOf(input), expirySlot: "10000" } }, SITE);
    } }));
    const login = code(requestLogin({ identityOrigin: ID, window, timeoutMs: 1_000 }));
    await vi.advanceTimersByTimeAsync(1_001);
    expect([await pocket, await login]).toEqual(["timeout", "timeout"]);
  });

  it("ignores answers from another window, another origin, another request or before one was sent", async () => {
    const window = new FakeWindow(SITE);
    let popup!: FakeWindow;
    window.onOpen = (p) => { popup = p; };
    const session = softwareSession(), policy = fixturePolicy();
    let outcome = "pending";
    const pending = requestPocket(options(window, { sessionKey: session.key32, policy })).then((p) => { outcome = "resolved"; return p; });
    const good = wire(approval({ origin: SITE, session: sessionPublicKey(0, session.key32), policy }));
    const result = (id: string, more: object = {}) => ({ ...HEADER, type: "pocket-result", id, result: good, ...more });
    window.receive(popup, result("00".repeat(32)), SITE);
    window.receive(new FakeWindow(ID), READY, "*");
    popup.origin = OTHER;
    window.receive(popup, READY, "*");
    popup.origin = ID;
    expect(popup.calls).toHaveLength(0);
    window.receive(popup, READY, "*");
    const { id } = popup.calls[0]!.message;
    window.receive(new FakeWindow(ID), result(id), SITE);
    window.receive(new FakeWindow(OTHER), result(id), SITE);
    for (const junk of [null, [], result("11".repeat(32)), result(id, { version: 2 }), result(id, { protocol: "x" })]) window.receive(popup, junk, SITE);
    await Promise.resolve();
    expect(outcome).toBe("pending");
    window.receive(popup, result(id), SITE);
    expect((await pending).home).toEqual(HOME);
  });

  it("gives refusal, failure, timeout, closing and cancelling their own codes and words", async () => {
    await expect(requestPocket(options(site((r) => r.refuse())))).rejects.toMatchObject({ code: "refused", message: "You declined the request." });
    for (const identityCode of ["not_completed", "unavailable", "request_refused"] as const) {
      await expect(requestPocket(options(site((r) => r.fail(identityCode))))).rejects.toMatchObject({
        code: "failed", identityCode, message: HANDOFF_POCKET_FAILURE_TEXT[identityCode] });
    }
    vi.useFakeTimers();
    const slow = code(requestPocket(options(site(() => undefined), { timeoutMs: 5_000 })));
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await slow).toBe("timeout");
    const window = new FakeWindow(SITE);
    window.onOpen = (popup) => { popup.closed = true; };
    const closed = code(requestPocket(options(window)));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await closed).toBe("closed");
    const controller = new AbortController();
    const cancelled = code(requestPocket(options(site(() => undefined), { signal: controller.signal })));
    controller.abort();
    expect(await cancelled).toBe("aborted");
    expect(await code(requestPocket(options(new FakeWindow(SITE), { signal: controller.signal })))).toBe("aborted");
  });
});

describe("parseHandoffPocket and pocketPolicyWithin (backend)", () => {
  it("returns null for anything malformed", async () => {
    const body = JSON.parse(JSON.stringify((await requestPocket(options(site((r) => r.approve(approval(r)))))).toBody()));
    expect(parseHandoffPocket(body)).not.toBeNull();
    for (const broken of [null, [], "x", { ...body, proof: {} }, { ...body, publicSignals: body.publicSignals.slice(1) }, { ...body, key32Hex: "zz" },
      { ...body, key32Hex: "00".repeat(32) }, { ...body, expirySlot: 5 }, { ...body, home: "x" }, { ...body, home: "1".repeat(2_000_000) },
      { ...body, policy: null }, { ...body, policy: { ...body.policy, allowedOutMints: Array(9).fill(body.home) } },
      { ...body, authorizationEpoch: "18446744073709551616" }, { ...body, created: 1 }]) {
      expect(parseHandoffPocket(broken)).toBeNull();
    }
  });

  it("allows a lower daily limit and no other difference", () => {
    const policy = fixturePolicy();
    expect(pocketPolicyWithin(policy, policy)).toBe(true);
    expect(pocketPolicyWithin(policy, { ...policy, dailyCapUsdE6: 1n })).toBe(true);
    for (const other of [wider(policy), { ...policy, dailyCapUsdE6: 0n }, { ...policy, maxSlippageBps: 0 }, { ...policy, sessionMaxSlots: 1n },
      { ...policy, allowedOutMints: [HOME] }, { ...policy, oracleFeeds: policy.oracleFeeds.map((f) => ({ ...f, decimals: f.decimals + 1 })) }]) {
      expect(pocketPolicyWithin(policy, other)).toBe(false);
    }
  });
});

// ---- the identity app ------------------------------------------------------------

describe("listenForHandoffRequest with onPocketRequest (identity app)", () => {
  const request = (body: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) => ({
    ...HEADER, type: "pocket-request", id: "ab".repeat(32),
    request: { sessionKeyHex: bytesToHex(softwareSession().key32), sessionSlots: "9000", policy: JSON.parse(JSON.stringify(policyToDto(fixturePolicy()))), ...body },
    ...overrides,
  });
  const loginRequest = () => ({ ...HEADER, type: "login-request", id: "cd".repeat(32),
    request: { sessionKeyHex: bytesToHex(softwareSession().key32), sessionSlots: "9000" } });
  function app(pockets = true) {
    const opener = new FakeWindow(SITE), popup = new FakeWindow(ID);
    popup.opener = opener;
    const received: HandoffPocketRequest[] = [], logins: HandoffLoginRequest[] = [], onPocketRefused = vi.fn();
    listenForHandoffRequest({ window: popup.self, onRequest: (r) => logins.push(r),
      ...(pockets ? { deployment: DEPLOYMENT, onPocketRequest: (r: HandoffPocketRequest) => received.push(r), onPocketRefused } : {}) });
    return { opener, popup, received, logins, onPocketRefused, send: (message: unknown, from = opener) => popup.receive(from, message, ID) };
  }

  it("says what it accepts, and stays a login-only app without a pocket handler", () => {
    expect(app().opener.calls).toEqual([{ targetOrigin: "*", message: READY }]);
    const old = app(false);
    expect(old.opener.calls).toEqual([{ targetOrigin: "*", message: { ...HEADER, type: "ready" } }]);
    old.send(request());
    expect(old.opener.calls).toHaveLength(1); // not answered, and the page still takes a login
    old.send(loginRequest());
    expect(old.logins).toHaveLength(1);
    const popup = new FakeWindow(ID);
    popup.opener = new FakeWindow(SITE);
    expect(() => listenForHandoffRequest({ window: popup.self, onRequest: () => undefined, onPocketRequest: () => undefined })).toThrow(/deployment/);
  });

  it("passes on the browser's origin, the key, the lifetime and the rules, and nothing else a site sends", () => {
    const { send, received } = app();
    const more = { home: toBase58(HOME), wallet: toBase58(wallet), origin: OTHER, authorizationEpoch: "9", pocket: toBase58(HOME), created: false };
    send(request(more, more));
    expect(received).toHaveLength(1);
    expect(Object.keys(received[0]!).sort()).toEqual(["approve", "fail", "id", "open", "origin", "policy", "refuse", "session", "sessionSlots"]);
    expect(received[0]).toMatchObject({ origin: SITE, sessionSlots: 9_000n, open: true });
    expect(policyHash(received[0]!.policy)).toEqual(policyHash(fixturePolicy()));
  });

  it("answers a malformed, unusable or oversized proposal with request_refused, once", () => {
    const policy = JSON.parse(JSON.stringify(policyToDto(fixturePolicy())));
    const address = toBase58(HOME);
    const bad: Record<string, unknown>[] = [
      { sessionKeyHex: "zz" }, { sessionKeyHex: "01" + "00".repeat(31) }, { sessionSlots: "0" }, { sessionSlots: "01" }, { sessionSlots: 9_000 },
      { sessionSlots: (BigInt(policy.sessionMaxSlots) + 1n).toString() },
      { policy: undefined }, { policy: [] }, { policy: { ...policy, unknownRule: true } }, { policy: { ...policy, dailyCapUsdE6: "-1" } },
      { policy: { ...policy, dailyCapUsdE6: "0" } }, { policy: { ...policy, dailyCapUsdE6: "18446744073709551616" } }, { policy: { ...policy, dailyCapUsdE6: "9".repeat(5_000_000) } },
      { policy: { ...policy, bigActionThresholdUsdE6: "0" } }, { policy: { ...policy, oracleFeeds: [] } }, { policy: { ...policy, oracleFeeds: policy.oracleFeeds.slice(0, 1) } },
      { policy: { ...policy, oracleFeeds: Array(200_000).fill(policy.oracleFeeds[0]) } }, { policy: { ...policy, oracleFeeds: [policy.oracleFeeds[0], policy.oracleFeeds[0]] } },
      { policy: { ...policy, allowedOutMints: Array(9).fill(address) } }, { policy: { ...policy, allowedOutMints: [address] } }, { policy: { ...policy, allowedOutMints: ["x"] } },
      { policy: { ...policy, maxSlippageBps: 10_001 } }, { policy: { ...policy, maxSlippageBps: 1.5 } },
      { policy: { ...policy, maxPriceAgeSecs: 9 } }, { policy: { ...policy, maxPriceAgeSecs: 301 } }, { policy: { ...policy, sessionMaxSlots: "0" } },
      { policy: { ...policy, speculative: { dailyBuyCapUsdE6: "1", maxCostExposureUsdE6: "1", maxPositions: 9, baseMints: [policy.oracleFeeds[0].mint] } } },
    ];
    for (const body of bad) {
      const a = app();
      a.send(request(body));
      expect(a.received).toHaveLength(0);
      expect(a.onPocketRefused).toHaveBeenCalledExactlyOnceWith(SITE);
      expect(a.opener.calls.at(-1)).toEqual({ targetOrigin: SITE, message: { ...HEADER, type: "login-error", id: "ab".repeat(32),
        code: "request_refused", message: HANDOFF_POCKET_FAILURE_TEXT.request_refused } });
      a.send(request());
      expect(a.received).toHaveLength(0); // the refused request used up this page
      expect(a.popup.listeners.size).toBe(0);
    }
    const noBody = app();
    noBody.send(request({}, { request: null }));
    expect(noBody.onPocketRefused).toHaveBeenCalledOnce();
  });

  it("ignores requests from other windows and origins, and ones it could not answer", () => {
    const a = app();
    a.send(request(), new FakeWindow(SITE));
    for (const origin of ["null", "http://shop.example", ID]) { a.opener.origin = origin; a.send(request()); }
    a.opener.origin = SITE;
    for (const junk of [null, "x", request({}, { version: 2 }), request({}, { protocol: "x" }), request({}, { type: "pocket-result" }), request({}, { id: "short" }), request({}, { id: undefined })]) a.send(junk);
    expect(a.received).toHaveLength(0);
    expect(a.onPocketRefused).not.toHaveBeenCalled();
    expect(a.opener.calls).toHaveLength(1);
    a.send(request());
    expect(a.received).toHaveLength(1);
  });

  it("takes one request per page, whichever kind came first", () => {
    const a = app();
    a.send(request());
    a.send(request({}, { id: "ef".repeat(32) }));
    a.send(loginRequest());
    expect([a.received.length, a.logins.length]).toEqual([1, 0]);
    const b = app();
    b.send(loginRequest());
    b.send(request());
    expect([b.received.length, b.logins.length]).toEqual([0, 1]);
  });

  it("sends only an approval that matches the request, to the requesting origin, once", () => {
    const { opener, send, received } = app();
    send(request());
    const r = received[0]!;
    const refuse = (bound: Bound, more: object, reason: RegExp) => expect(() => r.approve({ ...approval(r, bound), ...more })).toThrow(reason);
    refuse({ origin: OTHER }, {}, /another origin/);
    refuse({ session: sessionPublicKey(0, softwareSession().key32) }, {}, /session key/);
    refuse({}, { home: new Uint8Array(32).fill(8) }, /another home/);
    refuse({}, { policy: wider(r.policy) }, /other rules/);
    refuse({ policy: wider(r.policy) }, {}, /not the proposed/);
    refuse({}, { authorizationEpoch: 1n }, /another epoch/);
    refuse({ epoch: 1n }, { created: true }, /epoch 0/);
    refuse({ expirySlot: NOW + ASKED + 1n }, {}, /longer than asked/);
    refuse({ expirySlot: NOW }, {}, /expired/);
    refuse({}, { currentSlot: undefined }, /slot/);
    refuse({ home: r.session.key32 }, {}, /home/);
    refuse({ home: pocketPda(approval(r).appId).address }, {}, /home/);
    // An existing pocket's own session limit counts too.
    refuse({ policy: { ...r.policy, sessionMaxSlots: 100n }, expirySlot: NOW + 101n }, { created: false }, /longer than asked/);
    // Changing the request object does not change what the site asked for.
    (r.policy as Policy).dailyCapUsdE6 += 1n;
    refuse({}, {}, /not the proposed/);
    (r.policy as Policy).dailyCapUsdE6 -= 1n;
    expect(opener.calls).toHaveLength(1); // only "ready"
    expect(r.open).toBe(true);

    r.approve(approval(r));
    expect(opener.calls).toHaveLength(2);
    const { message, targetOrigin } = opener.calls[1]!;
    expect(targetOrigin).toBe(SITE);
    expect(message).toEqual({ ...HEADER, type: "pocket-result", id: r.id, result: wire(approval(r)) });
    expect(r.open).toBe(false);
    expect(() => r.approve(approval(r))).toThrow(/already answered/);
    r.refuse();
    r.fail("not_completed");
    expect(opener.calls).toHaveLength(2);
  });

  it("is dropped by the browser when the opener has moved to another site", () => {
    const { opener, send, received } = app();
    send(request());
    opener.origin = OTHER;
    received[0]!.approve(approval(received[0]!));
    expect(opener.calls.at(-1)!.targetOrigin).toBe(SITE);
    expect(opener.inbox).toHaveLength(1);
  });
});

// ---- old and new counterparts ------------------------------------------------------

/**
 * The other side of each pair is written out as the messages of the first
 * release of protocol version 1, so these fail if the wire format moves.
 */
describe("compatibility with the first version-1 release", () => {
  const key = softwareSession(), session = sessionPublicKey(0, key.key32);
  const loginResult = (id: string) => {
    const { input } = buildLoginInput({ identity, witness, origin: SITE, session, expirySlot: 1_000n, home: new Uint8Array(32) });
    return { protocol: "ghostlink-handoff", version: 1, type: "login-result", id, result: { proof: PROOF, publicSignals: loginSignalsOf(input), expirySlot: "1000" } };
  };

  it("a new site signs in with an old identity app", async () => {
    const window = new FakeWindow(SITE);
    let popup!: FakeWindow;
    window.onOpen = (p) => { popup = p; };
    const pending = requestLogin({ identityOrigin: ID, window, session: key, sessionSlots: 500n });
    window.receive(popup, { protocol: "ghostlink-handoff", version: 1, type: "ready" }, "*");
    const { message } = popup.calls[0]!;
    expect(message).toEqual({ protocol: "ghostlink-handoff", version: 1, type: "login-request", id: expect.stringMatching(/^[0-9a-f]{64}$/),
      request: { sessionKeyHex: bytesToHex(key.key32), sessionSlots: "500" } });
    window.receive(popup, loginResult(message.id), SITE);
    expect((await pending).expirySlot).toBe(1_000n);
  });

  it("an old site signs in with a new identity app that also offers pockets", () => {
    const opener = new FakeWindow(SITE), popup = new FakeWindow(ID);
    popup.opener = opener;
    let request: HandoffLoginRequest | undefined;
    listenForHandoffRequest({ window: popup.self, deployment: DEPLOYMENT, onPocketRequest: () => undefined, onRequest: (r) => { request = r; } });
    // An old site reads the protocol, the type and the version of this, and nothing else.
    expect(opener.calls[0]!.message).toMatchObject({ protocol: "ghostlink-handoff", version: 1, type: "ready" });
    popup.receive(opener, { protocol: "ghostlink-handoff", version: 1, type: "login-request", id: "ab".repeat(32),
      request: { sessionKeyHex: bytesToHex(key.key32), sessionSlots: "500" } }, ID);
    const answer = loginResult("ab".repeat(32));
    request!.approve({ proof: { snarkjsProof: PROOF, publicSignals: answer.result.publicSignals }, expirySlot: 1_000n });
    expect(opener.calls.at(-1)).toEqual({ targetOrigin: SITE, message: answer });
  });

  it("a new site asking an old identity app for a pocket is told at once", async () => {
    const window = new FakeWindow(SITE);
    let popup!: FakeWindow;
    window.onOpen = (p) => { popup = p; };
    const pending = code(requestPocket(options(window)));
    window.receive(popup, { protocol: "ghostlink-handoff", version: 1, type: "ready" }, "*");
    expect(await pending).toBe("unsupported_request");
  });

  it("new and new exchange both kinds", async () => {
    expect((await requestPocket(options(site((r) => r.approve(approval(r)))))).created).toBe(true);
    const window = new FakeWindow(SITE);
    window.onOpen = (popup) => queueMicrotask(() => listenForHandoffRequest({ window: popup.self, deployment: DEPLOYMENT, onPocketRequest: () => undefined,
      onRequest: (r) => { const { result } = loginResult(r.id); r.approve({ proof: { snarkjsProof: PROOF, publicSignals: result.publicSignals }, expirySlot: 1_000n }); } }));
    expect((await requestLogin({ identityOrigin: ID, window, session: key })).expirySlot).toBe(1_000n);
  });
});
