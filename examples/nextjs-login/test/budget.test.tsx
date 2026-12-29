/**
 * "Give this site a budget", server side, with a real approval: the
 * repository's renewal fixture is a proof for https://app.example.com, one
 * session key, one home and one policy, exactly what an identity app sends.
 * The RPC, the indexer and the relayer are stubbed; the checks are the code
 * the site runs.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { LOCALNET_DEPLOYMENT, POCKET_ACCOUNT_SIZE, bytesToHex, conservativePolicy, fieldToBytes32, hexToBytes, pk, pocketPda, toBase58,
  type Policy } from "@ghostlink/common";
import { appIdToBase58, pocketChangeBorsh, policyToDto, softwareSession } from "@ghostlink/sdk";
import { renderToStaticMarkup } from "react-dom/server";

const next = vi.hoisted(() => ({ seeds: [] as Uint8Array[], cookie: undefined as string | undefined }));
// The server draws its session keys from here; the fixture's proof is bound to one known key.
vi.mock("node:crypto", async (original) => {
  const crypto = await original<typeof import("node:crypto")>();
  return { ...crypto, randomBytes: (n: number) => (n === 32 && next.seeds.length > 0 ? Buffer.from(next.seeds.shift()!) : crypto.randomBytes(n)) };
});
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (next.cookie ? { value: next.cookie } : undefined) }) }));
vi.mock("next/navigation", () => ({
  notFound: () => { throw new Error("404"); }, redirect: (to: string) => { throw new Error(`to ${to}`); }, useRouter: () => ({ refresh() {} }),
}));

import { POST as forgetRoute } from "../app/api/ghostlink/budget/forget/route";
import { POST as keyRoute } from "../app/api/ghostlink/budget/key/route";
import { POST as openRoute } from "../app/api/ghostlink/budget/open/route";
import BudgetPage from "../app/budget/page";
import { readBudget, type BudgetContext } from "../lib/budget";
import { BudgetKeys, KEY_TTL_MS } from "../lib/budget-keys";
import { budgetConfig, siteConfig } from "../lib/config";
import { SESSION_COOKIE, store } from "../lib/store";

const vectors = JSON.parse(readFileSync(new URL("../../../packages/common/fixtures/vectors.json", import.meta.url), "utf8"));
const proofOf = (name: string) => JSON.parse(readFileSync(new URL(`../../../circuits/keys/${name}`, import.meta.url), "utf8"));
const renewal = proofOf("login_renewal_proof.json"), afterRevoke = proofOf("login_after_revoke_proof.json");
const SITE = vectors.identity.origin as string;
const appId = BigInt(vectors.identity.appId), user = appIdToBase58(appId), stranger = appIdToBase58(12345n);
const seed = hexToBytes(vectors.identity.sessionSeed), key = softwareSession(seed);
const home = hexToBytes(vectors.identity.homeAddress);
const policy = conservativePolicy({ oracleFeeds: vectors.policyWithFeeds.feeds.map((f: { mint: string; feedId: string; decimals: number }) => ({
  mint: hexToBytes(f.mint), feedId: hexToBytes(f.feedId), decimals: f.decimals })) });
const expirySlot = BigInt(renewal.expirySlot);
const address = pocketPda(appId, pk(LOCALNET_DEPLOYMENT.pocketProgram)).address;

/** What the page posts after the identity app answered. */
/** A policy as a JSON body carries it: an absent rule has no key. */
const onTheWire = (p: Policy) => JSON.parse(JSON.stringify(policyToDto(p)));
const approval = (over: Record<string, unknown> = {}) => ({ proof: renewal.proof, publicSignals: renewal.publicSignals, key32Hex: bytesToHex(key.key32),
  expirySlot: renewal.expirySlot, home: toBase58(home), policy: policyToDto(policy), authorizationEpoch: "0", created: true, ...over });

interface OnChain { sessionKey: Uint8Array; expiry: bigint; epoch: bigint; home: Uint8Array; policy: Policy }
function account(state: OnChain): Uint8Array {
  const out = new Uint8Array(POCKET_ACCOUNT_SIZE);
  let off = 0;
  const put = (bytes: Uint8Array) => { out.set(bytes, off); off += bytes.length; };
  const u64 = (v: bigint) => put(new Uint8Array(new BigUint64Array([v]).buffer));
  put(new Uint8Array(createHash("sha256").update("account:PocketV4").digest()).subarray(0, 8));
  put(fieldToBytes32(appId));
  put(fieldToBytes32(BigInt(vectors.identity.domainHash)));
  put(state.home);
  put(new Uint8Array(1)); put(state.sessionKey); put(new Uint8Array(1)); u64(state.expiry); u64(state.epoch);
  put(pocketChangeBorsh({ policy: state.policy }).subarray(1));
  return out;
}

let dir: string, slot: bigint, slotSeconds: number, chain: OnChain | null, rpcUp: boolean;
let relayed: Record<string, string>[], answer: (request: Record<string, string>) => Response;
const receipt = (request: Record<string, string>, over: object = {}) => Response.json({ requestIdHex: request.requestIdHex, state: "confirmed",
  signature: "1".repeat(64), slot: 50, confirmationStatus: "confirmed", ...over });
/** The relayer lands the transaction: the chain now holds what was asked for. */
const land = (request: Record<string, string>) => {
  chain = { sessionKey: hexToBytes(request.sessionKeyHex!).slice(0, 32), expiry: BigInt(request.sessionExpirySlot!), epoch: chain?.epoch ?? 0n,
    home: chain?.home ?? pk(request.home!), policy: chain?.policy ?? policy };
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ghostlink-budget-"));
  slot = expirySlot - 100_000n;
  slotSeconds = 0.2;
  chain = null;
  rpcUp = true;
  relayed = [];
  answer = (request) => { land(request); return receipt(request); };
  next.seeds = [];
  next.cookie = undefined;
  writeFileSync(join(dir, "policy.json"), JSON.stringify(policyToDto(policy)));
  for (const name of ["GATE_MINT", "GHOSTLINK_DEPLOYMENT", "LOGIN_VERIFYING_KEY", "BUDGET_SESSION_SLOTS"]) delete process.env[name];
  Object.assign(process.env, { SITE_ORIGIN: SITE, IDENTITY_ORIGIN: "https://id.example", GHOSTLINK_INDEXER_URL: "https://indexer.test",
    GHOSTLINK_RPC_URL: "https://rpc.test", GHOSTLINK_RELAYER_URL: "https://relayer.test", BUDGET_POLICY: join(dir, "policy.json"),
    BUDGET_KEY_SECRET: "ab".repeat(32), BUDGET_KEY_DIR: join(dir, "keys") });
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input), body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url === "https://rpc.test") {
      if (!rpcUp) return new Response("down", { status: 503 });
      const result: Record<string, unknown> = { getGenesisHash: toBase58(new Uint8Array(32).fill(7)), getSlot: Number(slot),
        getRecentPerformanceSamples: [{ numSlots: 60 / slotSeconds, samplePeriodSecs: 60 }],
        getAccountInfo: { context: { slot: Number(slot) }, value: chain && { owner: LOCALNET_DEPLOYMENT.pocketProgram, lamports: 1, executable: false,
          rentEpoch: 0, data: [Buffer.from(account(chain)).toString("base64"), "base64"] } } };
      return Response.json({ jsonrpc: "2.0", id: body.id, result: result[body.method] });
    }
    if (url === "https://indexer.test/roots/registry") return Response.json({ roots: [renewal.publicSignals[0]] });
    if (url === "https://indexer.test/roots/census") return Response.json({ roots: ["1"] });
    if (url === "https://relayer.test/open-session") { relayed.push(body); return answer(body); }
    throw new Error(`unexpected fetch ${url}`);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
  for (const name of ["BUDGET_POLICY", "BUDGET_KEY_SECRET", "BUDGET_KEY_DIR", "BUDGET_SESSION_SLOTS", "GHOSTLINK_RELAYER_URL"]) delete process.env[name];
});

const signIn = (id = user) => `${SESSION_COOKIE}=${store().createSession({ appId: id, expiresAt: Date.now() + 60_000 })}`;
const post = (route: (r: Request) => Promise<Response>, cookie: string | null, body: unknown = {}, origin = SITE) =>
  route(new Request(`${SITE}/api`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { origin, ...(cookie ? { cookie } : {}) } }));
const keys = () => new BudgetKeys(budgetConfig()!.keyDir, budgetConfig()!.keySecret);
const context = (id = user): BudgetContext => ({ config: siteConfig(), budget: budgetConfig()!, keys: keys(), appId: id });
/** Signs in and lets the server make the key the fixture's proof is bound to. */
async function askedFor(id = user, from = seed) {
  const cookie = signIn(id);
  next.seeds = [from];
  expect((await post(keyRoute, cookie)).status).toBe(200);
  return cookie;
}
const code = async (response: Response) => ({ status: response.status, ...await response.json() as object });

describe("the switch and who may ask", () => {
  it("is off unless configured: the page and every route answer 404", async () => {
    delete process.env.BUDGET_POLICY;
    for (const route of [keyRoute, openRoute, forgetRoute]) expect((await post(route, signIn())).status).toBe(404);
    await expect(BudgetPage()).rejects.toThrow("404");
  });

  it("answers only this site's own pages, and only someone who is signed in", async () => {
    for (const route of [keyRoute, openRoute, forgetRoute]) {
      expect(await code(await post(route, signIn(), {}, "https://other.example"))).toEqual({ status: 403, code: "cross_origin" });
      expect(await code(await post(route, null))).toEqual({ status: 401, code: "signed_out" });
    }
    await expect(BudgetPage()).rejects.toThrow("to /");
    expect(existsSync(join(dir, "keys"))).toBe(false);
  });

  it("says what is wrong with a setting without repeating a secret", () => {
    const wrong = (name: string, value: string, message: RegExp) => {
      const before = process.env[name];
      process.env[name] = value;
      expect(() => budgetConfig()).toThrow(message);
      process.env[name] = before;
    };
    wrong("BUDGET_KEY_SECRET", "", /BUDGET_KEY_SECRET must be 64 hex/);
    wrong("BUDGET_KEY_SECRET", "ab".repeat(31), /^BUDGET_KEY_SECRET must be 64 hex characters \(openssl rand -hex 32\)$/);
    wrong("BUDGET_KEY_DIR", "", /BUDGET_KEY_DIR/);
    wrong("GHOSTLINK_RELAYER_URL", "http://relayer.example.com", /must use https/);
    wrong("BUDGET_SESSION_SLOTS", "216001", /longer than sessionMaxSlots/);
    writeFileSync(join(dir, "policy.json"), JSON.stringify({ ...policyToDto(policy), oracleFeeds: [] }));
    expect(() => budgetConfig()).toThrow(/^BUDGET_POLICY is not a policy that can trade/);
  });

  it("ships an example policy that can trade", () => {
    process.env.BUDGET_POLICY = fileURLToPath(new URL("../budget.example.json", import.meta.url));
    expect(budgetConfig()!.policy.dailyCapUsdE6).toBe(50_000_000n);
  });
});

describe("the session key", () => {
  it("stays on the server: the page gets the public half, the disk an encrypted record", async () => {
    const cookie = signIn();
    next.seeds = [seed];
    const response = await post(keyRoute, cookie);
    expect(await response.json()).toEqual({ sessionKeyHex: bytesToHex(key.key32) });
    const files = readdirSync(join(dir, "keys"));
    expect(files).toEqual([`${bytesToHex(fieldToBytes32(appId))}.json`]);
    const text = readFileSync(join(dir, "keys", files[0]!), "utf8");
    for (const secret of [bytesToHex(seed), Buffer.from(seed).toString("base64"), toBase58(seed)]) expect(text).not.toContain(secret);
    const digest = new Uint8Array(32).fill(9);
    const { signature } = await keys().signer(user, key.key32)!.sign(digest);
    expect(ed25519.verify(signature, digest, key.key32)).toBe(true);
  });

  it("opens only with the right encryption key, and only for the user it was made for", async () => {
    await askedFor();
    const file = (id: bigint) => join(dir, "keys", `${bytesToHex(fieldToBytes32(id))}.json`);
    expect(() => new BudgetKeys(join(dir, "keys"), new Uint8Array(32)).signer(user, key.key32)).toThrow();
    writeFileSync(file(12345n), readFileSync(file(appId)));
    expect(() => keys().signer(stranger, key.key32)).toThrow();
    expect(keys().signer(user, new Uint8Array(32))).toBeUndefined();
  });

  it("waits a quarter of an hour for the approval, and is kept once its opening was sent", () => {
    const store = keys(), now = Date.now(), first = store.create(user, now);
    expect(store.find(user, first, now + KEY_TTL_MS - 1)).toEqual(first);
    expect(store.find(user, first, now + KEY_TTL_MS)).toBeUndefined();
    expect(store.find(stranger, first, now)).toBeUndefined();
    const second = store.create(user, now); // the first was never used: replaced
    expect([store.has(user, first), store.has(user, second)]).toEqual([false, true]);
    store.markSent(user, second);
    const third = store.create(user, now); // the second may be live on chain: kept beside it
    expect([store.has(user, second), store.has(user, third)]).toEqual([true, true]);
    expect(store.find(user, second, now + 10 * KEY_TTL_MS)).toEqual(second);
  });
});

describe("opening", () => {
  it("opens the pocket the user approved and reports what the chain says", async () => {
    const cookie = await askedFor();
    expect(await code(await post(openRoute, cookie, approval()))).toEqual({ status: 200, pocket: toBase58(address) });
    expect(relayed).toHaveLength(1);
    expect(relayed[0]).toMatchObject({ sessionKeyHex: `${bytesToHex(key.key32)}00`, sessionKind: 0, sessionExpirySlot: renewal.expirySlot,
      home: toBase58(home), policy: onTheWire(policy), claimHoldings: false });
    const now = await readBudget(context());
    expect(now).toMatchObject({ state: "open", address: toBase58(address), pocket: { home: toBase58(home), sessionExpirySlot: expirySlot } });
    expect(now.pocket!.endsInMs).toBe(100_000 * 200);
    // The same approval again finds the work done and sends nothing.
    expect((await post(openRoute, cookie, approval())).status).toBe(200);
    expect(relayed).toHaveLength(1);
  });

  it("opens only for a key it made for this user, and only when the approver is the one signed in", async () => {
    expect(await code(await post(openRoute, signIn(), approval()))).toEqual({ status: 400, code: "unknown_key" });
    await askedFor();
    expect(await code(await post(openRoute, signIn(stranger), approval()))).toEqual({ status: 400, code: "unknown_key" });
    expect(await code(await post(openRoute, await askedFor(stranger), approval()))).toEqual({ status: 403, code: "other_user" });
    expect(relayed).toHaveLength(0);
  });

  it("takes a new pocket's rules only within its own proposal, and only as the proof binds them", async () => {
    const cookie = await askedFor();
    const lower = { ...policy, dailyCapUsdE6: policy.dailyCapUsdE6 - 1n };
    // The proof stands for the higher limit: the lower one in the body is not what was approved.
    expect(await code(await post(openRoute, cookie, approval({ policy: policyToDto(lower) })))).toEqual({ status: 401, code: "wrong_authorization" });
    writeFileSync(join(dir, "policy.json"), JSON.stringify(policyToDto(lower)));
    expect(await code(await post(openRoute, cookie, approval()))).toEqual({ status: 401, code: "wrong_rules" });
    writeFileSync(join(dir, "policy.json"), JSON.stringify(policyToDto(policy)));
    expect(await code(await post(openRoute, cookie, approval({ home: toBase58(key.key32) })))).toMatchObject({ status: 401, code: "wrong_home" });
    expect(relayed).toHaveLength(0);
  });

  it("takes an existing pocket's rules, home and epoch from the chain, not from the page", async () => {
    const other = { ...policy, dailyCapUsdE6: 1_000_000n };
    writeFileSync(join(dir, "policy.json"), JSON.stringify(policyToDto(other)));
    const old: OnChain = { sessionKey: new Uint8Array(32).fill(3), expiry: 1n, epoch: 0n, home, policy };
    const cookie = await askedFor();
    chain = { ...old, epoch: 1n };
    expect(await code(await post(openRoute, cookie, approval({ created: false })))).toEqual({ status: 401, code: "wrong_authorization" });
    chain = { ...old, policy: other };
    expect(await code(await post(openRoute, cookie, approval({ created: false })))).toEqual({ status: 401, code: "wrong_authorization" });
    chain = { ...old, home: new Uint8Array(32).fill(4) };
    expect(await code(await post(openRoute, cookie, approval({ created: false })))).toEqual({ status: 401, code: "wrong_home" });
    expect(relayed).toHaveLength(0);
    // The pocket's own rules differ from today's proposal; the user approved a new session under them.
    chain = old;
    expect((await post(openRoute, cookie, approval({ created: false, policy: policyToDto(other) }))).status).toBe(200);
    expect(relayed[0]).toMatchObject({ home: toBase58(home), policy: onTheWire(policy) });
  });

  it("accepts an approval made after a revoke, for the epoch the chain shows", async () => {
    const cookie = await askedFor(user, hexToBytes(afterRevoke.seed));
    slot = BigInt(afterRevoke.expirySlot) - 1_000n;
    const body = approval({ proof: afterRevoke.proof, publicSignals: afterRevoke.publicSignals, key32Hex: afterRevoke.sessionPubkey,
      expirySlot: afterRevoke.expirySlot, authorizationEpoch: "1", created: false });
    expect(await code(await post(openRoute, cookie, body))).toEqual({ status: 401, code: "wrong_authorization" }); // no pocket: epoch 0
    chain = { sessionKey: new Uint8Array(32), expiry: 0n, epoch: 1n, home, policy };
    expect((await post(openRoute, cookie, body)).status).toBe(200);
  });

  it("refuses a session longer than it asked for, and one that is over", async () => {
    const cookie = await askedFor();
    process.env.BUDGET_SESSION_SLOTS = "99999";
    expect(await code(await post(openRoute, cookie, approval()))).toEqual({ status: 401, code: "session_too_long" });
    slot = expirySlot;
    expect(await code(await post(openRoute, cookie, approval()))).toEqual({ status: 401, code: "session_expired" });
  });

  it("refuses bodies that are no approval, and an approval that also claims a balance", async () => {
    const cookie = await askedFor(), claiming = proofOf("login_proof.json");
    for (const body of ["{", "null", {}, approval({ home: undefined }), approval({ authorizationEpoch: -1 }), "x".repeat(40_000),
      approval({ proof: claiming.proof, publicSignals: claiming.publicSignals, expirySlot: vectors.identity.expirySlot })]) {
      expect(await (await post(openRoute, cookie, body)).json()).toEqual({ code: "malformed_request" });
    }
    expect(relayed).toHaveLength(0);
  });

  it("keeps the key when the relayer refuses, fails or cannot be believed", async () => {
    const cookie = await askedFor();
    rpcUp = false;
    expect(await code(await post(openRoute, cookie, approval()))).toEqual({ status: 503, code: "rpc_unavailable" });
    rpcUp = true;
    answer = () => Response.json({ error: "not a partner" }, { status: 403 });
    expect(await code(await post(openRoute, cookie, approval()))).toEqual({ status: 502, code: "relayer_refused" });
    // An earlier try is still on its way, so nobody can say yet that nothing happened.
    answer = () => Response.json({ error: "an equivalent request is still in progress; retry it under its original request ID, or this one later", code: "duplicate_request" }, { status: 409 });
    expect(await code(await post(openRoute, cookie, approval()))).toEqual({ status: 503, code: "not_confirmed" });
    answer = (request) => receipt(request, { state: "failed" });
    expect(await code(await post(openRoute, cookie, approval()))).toEqual({ status: 502, code: "not_opened" });
    // "Confirmed" with nothing on chain is not a budget.
    answer = (request) => receipt(request);
    expect(await code(await post(openRoute, cookie, approval()))).toEqual({ status: 503, code: "not_confirmed" });
    expect((await readBudget(context())).state).toBe("none");
    // The answer is lost, but it landed: asking again finds it on chain.
    answer = (request) => { land(request); return Response.json({ error: "gone" }, { status: 504 }); };
    expect(await code(await post(openRoute, cookie, approval()))).toEqual({ status: 503, code: "not_confirmed" });
    const sent = relayed.length;
    expect((await post(openRoute, cookie, approval())).status).toBe(200);
    expect(relayed).toHaveLength(sent);
  }, 30_000);

  it("keeps a key whose opening was sent when the user starts again before the chain shows it", async () => {
    const cookie = await askedFor();
    let late: Record<string, string> | undefined;
    answer = (request) => { late = request; return Response.json({ error: "gone" }, { status: 504 }); };
    expect(await code(await post(openRoute, cookie, approval()))).toEqual({ status: 503, code: "not_confirmed" });
    expect((await post(keyRoute, cookie)).status).toBe(200);
    land(late!);
    expect((await readBudget(context())).state).toBe("open");
    expect(keys().signer(user, key.key32)?.key32).toEqual(key.key32);
  }, 30_000);

  it("sends the request once more under a new ID when the first one provably never landed", async () => {
    const cookie = await askedFor();
    answer = (request) => {
      if (relayed.length === 1) return receipt(request, { state: "unknown", reason: "expired_without_landing", confirmationStatus: undefined });
      land(request);
      return receipt(request);
    };
    expect((await post(openRoute, cookie, approval())).status).toBe(200);
    expect(relayed).toHaveLength(2);
    expect(relayed[1]!.requestIdHex).not.toBe(relayed[0]!.requestIdHex);
    expect({ ...relayed[1], requestIdHex: "" }).toEqual({ ...relayed[0], requestIdHex: "" });
  });
});

describe("stopping and the page", () => {
  const render = async (cookie: string) => {
    next.cookie = cookie.split("=")[1];
    return renderToStaticMarkup(await BudgetPage()).replace(/&#x27;/g, "'");
  };

  it("forgets the key: this server cannot trade again, whatever the chain still says", async () => {
    const cookie = await askedFor();
    await post(openRoute, cookie, approval());
    const response = await post(forgetRoute, cookie);
    expect([response.status, response.headers.get("location")]).toEqual([303, `${SITE}/budget`]);
    expect(keys().signer(user, key.key32)).toBeUndefined();
    expect(readdirSync(join(dir, "keys"))).toEqual([]);
    expect((await readBudget(context())).state).toBe("lost");
    expect(await code(await post(openRoute, cookie, approval()))).toEqual({ status: 400, code: "unknown_key" });
    expect(await render(cookie)).toContain("this site does not hold its key");
  });

  it("does not name a limit for one trade that the daily limit already rules out", async () => {
    writeFileSync(join(dir, "policy.json"), JSON.stringify(policyToDto({ ...policy, dailyCapUsdE6: 20_000_000n })));
    const page = await render(signIn());
    expect(page).toContain("$20.00 in any 24 hours. One trade may use all of it.");
    expect(page).not.toContain("$50.00");
  });

  it("shows the proposal first, then what the chain says, with both ways to stop", async () => {
    const cookie = await askedFor();
    const before = await render(cookie);
    expect(before).toContain("Set up a budget");
    expect(before).toContain("$200.00 in any 24 hours, and at most $50.00 in one trade");
    expect(before).toContain("about 12 hours");
    expect(before).not.toContain("Forget the key");
    slotSeconds = 0.4; // a slower chain makes the same session longer
    expect(await render(cookie)).toContain("about 24 hours");
    slotSeconds = 0.2;
    await post(openRoute, cookie, approval());
    const after = await render(cookie);
    expect(after).toContain("This site can trade from your pocket</strong> for about 6 hours");
    for (const part of [toBase58(address), toBase58(home), "Forget the key", "https://id.example", "Revoke session", "Sweep funds"]) expect(after).toContain(part);
    expect(after).not.toContain("Set up a budget");
    slot = expirySlot;
    expect(await render(cookie)).toContain("session with your pocket is over");
    rpcUp = false;
    expect(await render(cookie)).toContain("cannot be read right now");
  });
});

describe("what a visitor's browser gets", () => {
  it("no component that runs there reaches the server's modules", () => {
    const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, "..");
    const seen = new Set<string>(), outside = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, "utf8");
      for (const [, names, from] of text.matchAll(/^(?:import|export)\s+(?!type\b)([^;]*?from\s+)?["']([^"']+)["']/gm)) {
        void names;
        if (!from!.startsWith(".")) { outside.add(from!); continue; }
        const base = resolve(dirname(file), from!);
        walk([`${base}.ts`, `${base}.tsx`].find(existsSync)!);
      }
    };
    for (const name of readdirSync(join(root, "components"))) walk(join(root, "components", name));
    const files = [...seen].map((f) => f.slice(root.length + 1).replaceAll("\\", "/")).sort();
    expect(files).toEqual(["components/budget.tsx", "components/sign-in.tsx", "lib/styles.ts"]);
    expect([...outside].filter((m) => m.startsWith("node:") || m === "@ghostlink/verify")).toEqual([]);
  });
});
