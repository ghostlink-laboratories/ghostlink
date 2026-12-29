/**
 * The whole "Continue with GhostLink" journey against a local validator,
 * without a browser: the identity app's request handler and approval code
 * (examples/identity-app/lib) and this site's route handlers (app/api),
 * joined by the SDK's real handoff code over a simulated pair of windows.
 *
 *   1. A fresh wallet derives an identity, registers it and snapshots its SOL.
 *   2. The site calls requestLogin; the identity app receives the request with
 *      the site's origin taken from the (simulated) browser, proves on this
 *      machine with the real circuit, and answers.
 *   3. The site's nonce and verify routes accept the sign-in, with a token gate.
 *   4. Replays, other sites and refusals fail as they should.
 *   5. The site asks for a pocket: its server makes the session key, the
 *      identity app proves the approval with the user's home and a lower daily
 *      limit, the site's server verifies it and opens the pocket through the
 *      relayer, and the chain shows the approved rules.
 *   6. The identity app's owner actions work on that pocket (look up, revoke,
 *      sweep), and the site can ask for a new session after the revoke.
 *
 * Needs the local stack: GHOSTLINK_KEEP_RUNNING=1 bash scripts/localnet-e2e.sh
 * (docs/SETUP.md) and circuits/build. Run: pnpm --filter @ghostlink/example-nextjs-login e2e
 */
import { readFile } from "node:fs/promises";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import { LOCALNET_DEPLOYMENT, bytesToHex, conservativePolicy, hexToBytes, policyHash, toBase58 } from "@ghostlink/common";
import {
  GhostLink, HandoffError, deriveIdentity, jsonRpcChainReader, listenForHandoffRequest, policyToDto, requestLogin, requestPocket,
  type HandoffLoginRequest, type HandoffMessageEvent, type HandoffPocketRequest, type HandoffPopup,
} from "@ghostlink/sdk";
import { createProver } from "@ghostlink/prover-wasm";
import { NATIVE_MINT, approveLogin, explainFailure } from "../../identity-app/lib/approve";
import { lookupPocket, revokePocket, sweepPocket } from "../../identity-app/lib/owner";
import { approvePocket, explainPocketFailure } from "../../identity-app/lib/pocket";
import { POST as forgetRoute } from "../app/api/ghostlink/budget/forget/route";
import { POST as keyRoute } from "../app/api/ghostlink/budget/key/route";
import { POST as openRoute } from "../app/api/ghostlink/budget/open/route";
import { POST as nonceRoute } from "../app/api/ghostlink/nonce/route";
import { POST as verifyRoute } from "../app/api/ghostlink/verify/route";
import { readBudget } from "../lib/budget";
import { BudgetKeys } from "../lib/budget-keys";
import { budgetConfig, siteConfig } from "../lib/config";
import { SESSION_COOKIE, sessionCookieId, store } from "../lib/store";

const RPC = process.env.GHOSTLINK_RPC_URL ?? "http://127.0.0.1:8899";
const INDEXER = process.env.GHOSTLINK_INDEXER_URL ?? "http://127.0.0.1:8787";
const RELAYER = process.env.GHOSTLINK_RELAYER_URL ?? "http://127.0.0.1:8788";
const SITE = "http://localhost:3000";
const OTHER_SITE = "http://localhost:3002";
const ID = "http://localhost:3001";
const SOL = 1_000_000_000n;

const ok = (step: string) => console.log(`ok - ${step}`);
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

// ---- two windows, as a browser connects them -------------------------------------
// A message reaches a window only when targetOrigin is "*" or that window's
// current origin; the receiver sees the sender's real origin and window.

type Listener = (event: HandoffMessageEvent) => void;
class Win {
  listeners = new Set<Listener>();
  opener: Win | null = null;
  closed = false;
  onOpen?: (popup: Win) => void;
  /** Every message delivered to this window, when set. */
  log?: unknown[];
  #proxies = new Map<Win, HandoffPopup>();
  constructor(public origin: string) {}
  get location() { return { origin: this.origin }; }
  addEventListener(_: "message", l: Listener) { this.listeners.add(l); }
  removeEventListener(_: "message", l: Listener) { this.listeners.delete(l); }
  proxyFor(viewer: Win): HandoffPopup {
    let proxy = this.#proxies.get(viewer);
    if (!proxy) {
      const target = this;
      proxy = { get closed() { return target.closed; }, close: () => { target.closed = true; },
        postMessage: (message: unknown, targetOrigin: string) => target.deliver(viewer, message, targetOrigin) };
      this.#proxies.set(viewer, proxy);
    }
    return proxy;
  }
  deliver(sender: Win, message: unknown, targetOrigin: string) {
    if (this.closed || (targetOrigin !== "*" && targetOrigin !== this.origin)) return;
    const event = { data: structuredClone(message), origin: sender.origin, source: sender.proxyFor(this) };
    this.log?.push(event.data);
    setTimeout(() => { for (const l of [...this.listeners]) l(event); }, 0);
  }
  open(url: string) {
    const popup = new Win(new URL(url).origin);
    popup.opener = this;
    setTimeout(() => this.onOpen?.(popup), 0);
    return popup.proxyFor(this);
  }
}
const identityWindow = (popup: Win) => ({
  get location() { return { origin: popup.origin }; },
  get opener() { return popup.opener ? popup.opener.proxyFor(popup) : null; },
  addEventListener: (t: "message", l: Listener) => popup.addEventListener(t, l),
  removeEventListener: (t: "message", l: Listener) => popup.removeEventListener(t, l),
});

// ---- chain helpers --------------------------------------------------------------

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const response = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = await response.json() as { result?: T; error?: { message?: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}
async function airdrop(address: string, lamports: bigint) {
  const signature = await rpc<string>("requestAirdrop", [address, Number(lamports)]);
  for (let i = 0; i < 60; i++) {
    const { value } = await rpc<{ value: ({ confirmationStatus?: string } | null)[] }>("getSignatureStatuses", [[signature]]);
    if (["confirmed", "finalized"].includes(value[0]?.confirmationStatus ?? "")) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("airdrop did not confirm");
}
const balance = async (address: string) => BigInt((await rpc<{ value: number }>("getBalance", [address, { commitment: "confirmed" }])).value);

async function main() {
  for (const url of [RPC, INDEXER, RELAYER]) {
    if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)) throw new Error(`${url} is not a local service: this check runs on a local validator only`);
  }
  const build = new URL("../../../circuits/build/", import.meta.url);
  const file = (name: string) => fileURLToPath(new URL(name, build));
  for (const name of ["login_js/login.wasm", "login_dev.zkey", "owner_js/owner.wasm", "owner_dev.zkey"]) {
    if (!existsSync(file(name))) throw new Error(`missing circuits/build/${name}: build the circuits first (docs/SETUP.md)`);
  }
  // The same prover the identity app runs in its worker, here on this thread, reading local files.
  const prover = createProver({
    login: { wasmUrl: "file:login.wasm", zkeyUrl: "file:login.zkey" },
    owner: { wasmUrl: "file:owner.wasm", zkeyUrl: "file:owner.zkey" },
    fetchFn: async (input) => {
      const paths: Record<string, string> = { "file:login.wasm": "login_js/login.wasm", "file:login.zkey": "login_dev.zkey",
        "file:owner.wasm": "owner_js/owner.wasm", "file:owner.zkey": "owner_dev.zkey" };
      return new Response(await readFile(file(paths[String(input)]!)));
    },
  });
  const client = await GhostLink.init({ cluster: "localnet", indexer: INDEXER, relayer: RELAYER, chain: jsonRpcChainReader(RPC), origin: ID, prover });
  await client.currentSlot(); // also checks the validator's genesis against the deployment
  ok("local stack reachable");

  // ---- 1. identity -------------------------------------------------------------
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const wallet = ed25519.getPublicKey(seed);
  const signMessage = async (message: Uint8Array) => ed25519.sign(message, seed);
  await airdrop(toBase58(wallet), 3n * SOL);
  const identity = await deriveIdentity(signMessage, { cluster: "localnet", domain: new URL(ID).host, address: toBase58(wallet) });
  await client.register({ identity, wallet, signMessage });
  await client.snapshot({ wallet, holding: wallet });
  ok(`registered a fresh wallet and snapshotted its SOL (${toBase58(wallet).slice(0, 8)}…)`);

  // ---- 2. the handoff -----------------------------------------------------------
  Object.assign(process.env, { SITE_ORIGIN: SITE, IDENTITY_ORIGIN: ID, GHOSTLINK_INDEXER_URL: INDEXER, GHOSTLINK_RPC_URL: RPC,
    LOGIN_SESSION_SLOTS: "9000", GATE_MINT: NATIVE_MINT, GATE_THRESHOLD: SOL.toString(), GATE_MAX_AGE_SLOTS: "432000" });
  const claim = { mint: NATIVE_MINT, threshold: SOL, maxAgeSlots: 432_000n };
  const sent: unknown[] = [];
  async function signInAt(siteOrigin: string, answer: (r: HandoffLoginRequest) => Promise<void>) {
    const site = new Win(siteOrigin);
    site.log = sent; // everything the site's window receives
    site.onOpen = (popup) => {
      listenForHandoffRequest({ window: identityWindow(popup), onRequest: (r) => void answer(r).catch((e) => { console.error(e); r.fail("not_completed"); }) });
    };
    return requestLogin({ identityOrigin: ID, window: site as never, claim, sessionSlots: 9_000n, timeoutMs: 600_000 });
  }
  let seenOrigin = "";
  const approve = async (r: HandoffLoginRequest) => {
    seenOrigin = r.origin;
    await approveLogin({ client, identity, wallet, request: r, maxSessionSlots: 9_000n, wait: { timeoutMs: 300_000 } });
  };
  const started = Date.now();
  const login = await signInAt(SITE, approve);
  check(seenOrigin === SITE, "the identity app saw the site's origin from the browser");
  check(login.claim?.threshold === SOL, "the proof makes the requested holdings claim");
  ok(`identity app proved for ${seenOrigin} and answered (${Math.round((Date.now() - started) / 1000)} s including the registration bucket)`);
  const leaked = JSON.stringify(sent);
  for (const secret of [bytesToHex(identity.secret), identity.sField.toString(), identity.commitment.toString(), toBase58(wallet), bytesToHex(wallet)]) {
    check(!leaked.includes(secret), "no identity secret, commitment or wallet address reached the site");
  }
  ok("the site received no identity secret, commitment or wallet address");

  // ---- 3. the site's routes -------------------------------------------------------
  const post = (route: (r: Request) => Promise<Response>, body: unknown, origin = SITE) =>
    route(new Request(`${SITE}/api`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) }));
  const { challengeId, nonce } = await (await post(nonceRoute, {})).json() as { challengeId: string; nonce: string };
  const body = { challengeId, ...await login.signChallenge(hexToBytes(nonce)) };
  const verified = await post(verifyRoute, body);
  const answer = await verified.json() as { appId?: string; code?: string };
  check(verified.status === 200 && answer.appId, `verify route accepted the sign-in (got ${verified.status} ${answer.code ?? ""})`);
  const session = store().session(sessionCookieId(verified.headers.get("set-cookie")));
  check(session?.appId === answer.appId, "the session cookie maps to the user's ID");
  const view = await lookupPocket(client, identity, SITE);
  check(view.appId === answer.appId, "the site's ID equals the identity app's own derivation for that origin");
  ok(`site verified the proof with its own RPC and indexer and signed the user in as ${answer.appId}`);

  // ---- 4. what must fail ---------------------------------------------------------
  const replay = await (await post(verifyRoute, body)).json() as { code?: string };
  check(replay.code === "unknown_challenge", "a replayed sign-in is refused");
  const other = await signInAt(OTHER_SITE, approve);
  check(other.appId !== login.appId, "another site gets a different ID");
  const second = await (await post(nonceRoute, {})).json() as { challengeId: string; nonce: string };
  const foreign = await (await post(verifyRoute, { challengeId: second.challengeId, ...await other.signChallenge(hexToBytes(second.nonce)) })).json() as { code?: string };
  check(foreign.code === "wrong_domain", `another site's proof is refused here (got ${foreign.code})`);
  const refusal = await signInAt(SITE, async (r) => r.refuse()).catch((e: unknown) => e);
  check(refusal instanceof HandoffError && refusal.code === "refused", "a refusal reaches the site as refused");
  const tooRich = await (async () => {
    const site = new Win(SITE);
    site.onOpen = (popup) => listenForHandoffRequest({ window: identityWindow(popup), onRequest: (r) =>
      void approveLogin({ client, identity, wallet, request: r, maxSessionSlots: 9_000n }).catch((e) => r.fail(explainFailure(e).code)) });
    return requestLogin({ identityOrigin: ID, window: site as never, claim: { ...claim, threshold: 1_000n * SOL } }).catch((e: unknown) => e);
  })();
  check(tooRich instanceof HandoffError && tooRich.code === "failed" && tooRich.identityCode === "not_completed", "an unmet claim tells the site only that the sign-in was not completed");
  ok("replay, another site's proof, a refusal and an unmet claim all fail as expected");

  // ---- 5. a budget for the site ----------------------------------------------------
  // Nothing trades in this run and these mints do not exist, so the feeds only have to make the policy a usable one.
  // The identity app's screen would refuse such tokens (lib/pocket.ts, findPocket); its proving code is what runs here.
  const policy = conservativePolicy({ oracleFeeds: [1, 2].map((n) => ({
    mint: new Uint8Array(32).fill(n), feedId: new Uint8Array(32).fill(n + 100), decimals: 9 })) });
  const files = mkdtempSync(join(tmpdir(), "ghostlink-budget-e2e-"));
  try {
    writeFileSync(join(files, "policy.json"), JSON.stringify(policyToDto(policy)));
    Object.assign(process.env, { BUDGET_POLICY: join(files, "policy.json"), BUDGET_KEY_DIR: join(files, "keys"), BUDGET_SESSION_SLOTS: "5000",
      BUDGET_KEY_SECRET: bytesToHex(crypto.getRandomValues(new Uint8Array(32))), GHOSTLINK_RELAYER_URL: RELAYER });
    const cookie = `${SESSION_COOKIE}=${sessionCookieId(verified.headers.get("set-cookie"))}`;
    const asUser = (route: (r: Request) => Promise<Response>, body: unknown = {}) =>
      route(new Request(`${SITE}/api`, { method: "POST", headers: { origin: SITE, cookie }, body: JSON.stringify(body) }));
    const home = ed25519.getPublicKey(crypto.getRandomValues(new Uint8Array(32)));
    const dailyCapUsdE6 = policy.dailyCapUsdE6 / 4n;
    async function askForPocket(sessionKey: Uint8Array, answer: (r: HandoffPocketRequest) => Promise<unknown>) {
      const site = new Win(SITE);
      site.log = sent;
      site.onOpen = (popup) => {
        listenForHandoffRequest({ window: identityWindow(popup), deployment: client.deployment, onRequest: (r) => r.fail("not_completed"),
          onPocketRequest: (r) => void answer(r).catch((e) => { console.error(e); r.fail(explainPocketFailure(e).code); }) });
      };
      return requestPocket({ identityOrigin: ID, window: site as never, deployment: LOCALNET_DEPLOYMENT, sessionKey, sessionSlots: 5_000n, policy,
        currentSlot: () => client.currentSlot(), timeoutMs: 600_000 });
    }
    const approveBudget = async (r: HandoffPocketRequest) => approvePocket({ client, identity, wallet, request: r, wait: { timeoutMs: 300_000 },
      found: { view: await lookupPocket(client, identity, r.origin), sessionSlots: r.sessionSlots },
      choice: { home: toBase58(home), accepted: [], dailyCapUsdE6 } });
    const newKey = async () => hexToBytes((await (await asUser(keyRoute)).json() as { sessionKeyHex: string }).sessionKeyHex);

    const sessionKey = await newKey();
    const pocket = await askForPocket(sessionKey, approveBudget);
    check(pocket.created && pocket.policy.dailyCapUsdE6 === dailyCapUsdE6, "the site got the approval, with the lower daily limit the user chose");
    const opening = await asUser(openRoute, pocket.toBody());
    check(opening.status === 200, `the site verified the approval and opened the pocket (got ${opening.status} ${await opening.clone().text()})`);
    const opened = await lookupPocket(client, identity, SITE);
    check(opened.state && opened.state.sessionExpirySlot === pocket.authorization.expirySlot && opened.address === pocket.pocket, "the pocket has the approved session");
    check(bytesToHex(opened.state.home) === bytesToHex(home), "the pocket's home is the one the user entered");
    check(bytesToHex(policyHash(opened.state.policy)) === bytesToHex(policyHash({ ...policy, dailyCapUsdE6 })), "the pocket has the approved rules");
    const budget = budgetConfig()!, keys = new BudgetKeys(budget.keyDir, budget.keySecret), context = { config: siteConfig(), budget, keys, appId: answer.appId };
    check((await readBudget(context)).state === "open" && keys.signer(answer.appId, sessionKey), "the site holds the key the chain shows");
    const declined = await askForPocket(sessionKey, async (r) => r.refuse()).catch((e: unknown) => e);
    check(declined instanceof HandoffError && declined.code === "refused", "declining a pocket reaches the site as refused");
    const leakedByPocket = JSON.stringify(sent);
    for (const secret of [bytesToHex(identity.secret), identity.sField.toString(), identity.commitment.toString(), toBase58(wallet), bytesToHex(wallet)]) {
      check(!leakedByPocket.includes(secret), "no identity secret, commitment or wallet address reached the site with the pocket");
    }
    ok(`the site asked for a budget, the user approved it with a lower limit, and the site's server opened ${pocket.pocket}`);

    // ---- 6. owner actions at the site's origin ---------------------------------------
    await airdrop(opened.address, SOL / 2n);
    await revokePocket({ client, identity, wallet, origin: SITE });
    const revoked = await lookupPocket(client, identity, SITE);
    check(revoked.state?.sessionExpirySlot === 0n, "revoke ended the session");
    const stale = await asUser(openRoute, pocket.toBody());
    check(stale.status === 401, `the approval from before the revoke opens nothing (got ${stale.status})`);
    const homeBefore = await balance(toBase58(home));
    await sweepPocket({ client, identity, wallet, origin: SITE, mints: [] });
    const homeAfter = await balance(toBase58(home));
    check(homeAfter - homeBefore >= SOL / 2n - 10_000_000n, `sweep returned the pocket's SOL home (${homeAfter - homeBefore} lamports)`);
    ok(`owner actions for ${SITE} from the identity app: lookup, revoke, sweep (${homeAfter - homeBefore} lamports home)`);

    const again = await askForPocket(await newKey(), approveBudget);
    check(!again.created && again.policy.dailyCapUsdE6 === dailyCapUsdE6, "a second approval keeps the pocket's own rules");
    const reopening = await asUser(openRoute, again.toBody());
    check(reopening.status === 200 && (await readBudget(context)).state === "open", `the site opened a new session after the revoke (got ${reopening.status})`);
    await asUser(forgetRoute);
    check((await readBudget(context)).state === "lost", "after forgetting its key the site cannot use the session");
    ok("a new session after the revoke, under the rules on record; then the site forgot its key");
  } finally {
    rmSync(files, { recursive: true, force: true });
  }
  console.log("handoff end-to-end: all checks passed");
}

main().then(() => process.exit(0), (error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
