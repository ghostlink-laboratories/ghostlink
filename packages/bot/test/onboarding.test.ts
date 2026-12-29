import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request, type ClientRequest } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { intentHash } from "@ghostlink/common";
import { BotKeyStore, BotOnboarding, createBotAuthorizationServer, type BotAuthorizationServerOptions, type BotConsent } from "../src/index.js";
import { deployment, initData, NOW, pocketAccount, policy, TOKEN, USER } from "./helpers.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const f of cleanup.reverse()) await f(); cleanup.length = 0; });

function world() {
  const dir = mkdtempSync(join(tmpdir(), "ghostlink-bot-test-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "bot.sqlite");
  const key = randomBytes(32);
  const stores: BotKeyStore[] = [];
  cleanup.push(() => { for (const s of stores) s.close(); });
  const store = (file = path, encryptionKey = key) => { const s = new BotKeyStore(file, encryptionKey); stores.push(s); return s; };
  let now = NOW;
  let head = 100;
  let context = 100;
  let genesis = deployment.genesisHash;
  let info: ReturnType<typeof pocketAccount> | null = null;
  let wait: (() => Promise<void>) | undefined;
  const chain = {
    getGenesisHash: async () => genesis,
    getSlot: async () => head,
    getAccountInfoAndContext: async (_address: PublicKey, config: { minContextSlot?: number }) => {
      expect(config.minContextSlot).toBe(head);
      await wait?.();
      return { context: { slot: context }, value: info };
    },
  };
  const options = { botToken: TOKEN, chain, appOrigin: "https://bot.example.com", deployment, policy, nowSeconds: () => now };
  const manager = (s = store()) => new BotOnboarding({ ...options, store: s });
  const input = { requestKey: "ab".repeat(16), appId: "23", home: new PublicKey(randomBytes(32)).toBase58(), sessionExpirySlot: "1000" };
  const intent = { nonce: 7n, inMint: new Uint8Array(32).fill(2), inMax: 10n, outMint: new Uint8Array(32).fill(3), outMin: 9n, deadlineSlot: 500n };
  return { path, key, store, manager, options, input, intent, chain, stores,
    activate: (c: BotConsent) => { info = pocketAccount(c); },
    setInfo: (value: typeof info) => { info = value; },
    setNow: (value: number) => { now = value; }, setHead: (value: number) => { head = value; },
    setContext: (value: number) => { context = value; }, setGenesis: (value: string) => { genesis = value; },
    setWait: (value: typeof wait) => { wait = value; },
  };
}

describe("durable bot authorization", () => {
  it("pairs disjoint browsers with exact origins and confirms only independently observed chain authority", async () => {
    const w = world(), m = w.manager(), owner = "https://owner.example.com", bot = "https://bot.example.com";
    const server = createBotAuthorizationServer(m, owner);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("no address");
    const endpoint = `http://127.0.0.1:${address.port}`;
    // HMAC verifies server authentication here; production Ed25519 refusal is tested in the SDK/owner boundary.
    const raw = initData(42, NOW, {signature:"synthetic-owner-must-reject"});
    const token = "ac".repeat(32), tokenHash = createHash("sha256").update(Buffer.from(token,"hex")).digest("hex");
    const code = `GLP1.12345.42.${token}`, claimId = "bd".repeat(32);
    const post = (path:string, body:unknown, origin:string, auth=raw) => fetch(endpoint+path, {
      method:"POST",headers:{origin,authorization:"tma "+auth,"content-type":"application/json"},body:JSON.stringify(body),
    });
    for (const [operation, origin] of [["create",bot],["claim",owner],["status",bot]]) {
      const preflight = await fetch(endpoint+"/pairings/"+operation,{method:"OPTIONS",headers:{origin:origin!}});
      expect(preflight.status).toBe(204);expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
      expect(preflight.headers.get("vary")).toBe("Origin");
    }
    expect((await post("/pairings/create",{tokenHash},owner)).status).toBe(403);
    expect((await post("/pairings/create?credential=forbidden",{tokenHash},bot)).status).toBe(403);
    const created = await post("/pairings/create",{tokenHash},bot);
    expect(created.status).toBe(200);expect(created.headers.get("cache-control")).toBe("no-store");
    expect(await created.json()).toEqual({botId:"12345",userId:"42",expiresAt:NOW+120});
    expect((await post("/pairings/claim",{code,claimId},bot)).status).toBe(403);
    const claim = await post("/pairings/claim",{code,claimId},owner);
    expect(claim.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await claim.json()).toEqual({initData:raw,expiresAt:NOW+120});
    expect((await post("/pairings/claim",{code,claimId},owner)).status).toBe(200);
    expect((await post("/pairings/claim",{code,claimId:"cd".repeat(32)},owner)).status).toBe(403);
    expect((await post("/pairings/status",{tokenHash},bot,initData(43))).status).toBe(403);
    const input={...w.input,pairing:{tokenHash,claimId}};
    const response=await post("/requests",input,owner);expect(response.status).toBe(200);
    const {consent}=await response.json() as {consent:BotConsent};
    expect((await post("/requests",input,owner)).status).toBe(200);
    expect((await post("/requests",{...input,sessionExpirySlot:"1001"},owner)).status).toBe(403);
    const status=()=>post("/pairings/status",{tokenHash},bot).then(r=>r.json());
    expect(await status()).toEqual({state:"unavailable"});
    w.activate(consent);
    expect(await status()).toEqual({state:"confirmed",consentId:consent.id,pocket:consent.pocket});
    w.activate({...consent,sessionExpirySlot:"0"});
    expect(await status()).toEqual({state:"unavailable"});
    w.setNow(NOW+300);
    expect((await post("/pairings/status",{tokenHash},bot,initData(42,NOW+300))).status).toBe(403);
  });

  it("retires restored keys, preserves order reservations, and requires fresh owner consent after a real backup", async () => {
    const w = world(), store = w.store(), manager = w.manager(store);
    const { consent: old } = await manager.create(initData(), w.input);
    w.activate(old); await manager.confirm(initData(), old.id);
    await manager.signIntent(old.id, USER, w.intent);
    const archive = w.path + ".enc"; await store.backupTo(archive);
    // This still-valid signature exists outside the backup and the chain's unused nonce bitmap.
    await manager.signIntent(old.id, USER, { ...w.intent, nonce: 8n });
    const restoredPath = BotKeyStore.restoreBackup(archive, w.path + "-restored", w.key);
    const restored = w.manager(w.store(restoredPath));
    expect(restored.status(initData(), old.id).state).toBe("cancelled");
    await expect(restored.signIntent(old.id, USER, { ...w.intent, outMint: w.intent.inMint })).rejects.toThrow(/invalid intent amounts, mints/);
    await expect(restored.signIntent(old.id, USER, w.intent)).rejects.toThrow(/not active/);
    await expect(restored.confirm(initData(), old.id)).rejects.toThrow(/no longer pending/);
    const { consent: fresh } = await restored.create(initData(), { ...w.input, requestKey: "dc".repeat(16), sessionExpirySlot: "1100" });
    expect(fresh.sessionKeyHex).not.toBe(old.sessionKeyHex);
    await expect(restored.confirm(initData(), fresh.id)).rejects.toThrow(/permissions/);
    w.activate(fresh); await restored.confirm(initData(), fresh.id);
    await expect(restored.signIntent(fresh.id, USER, w.intent)).rejects.toThrow(/nonce/);
    const signed = await restored.signIntent(fresh.id, USER, { ...w.intent, nonce: 8n });
    const publicKey = createPublicKey({ format: "der", type: "spki", key: Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(fresh.sessionKeyHex, "hex"),
    ]) });
    expect(verify(null, intentHash(signed.intent), publicKey, signed.signature.signature)).toBe(true);
    // Ordinary restart does not cancel newly installed consent; another RESTORE must do so.
    expect(w.manager(w.store(restoredPath)).status(initData(), fresh.id).state).toBe("confirmed");
    const nextKey = randomBytes(32); w.store(restoredPath).rotateKey(nextKey);
    const rotated = w.store(restoredPath, nextKey);
    expect(w.manager(rotated).status(initData(), fresh.id).state).toBe("confirmed");
    const againArchive = w.path + ".again.enc"; await rotated.backupTo(againArchive);
    const again = BotKeyStore.restoreBackup(againArchive, w.path + "-again", nextKey);
    expect(w.manager(w.store(again, nextKey)).status(initData(), fresh.id).state).toBe("cancelled");
  });

  it("keeps one encrypted key across duplicate requests and process-style restart, then signs only after chain confirmation", async () => {
    const w = world(); const manager = w.manager();
    const a = await manager.create(initData(), w.input);
    expect(a.state).toBe("pending");
    await expect(manager.signIntent(a.consent.id, USER, w.intent)).rejects.toThrow(/not active/);
    await expect(manager.confirm(initData(), a.consent.id)).rejects.toThrow(/unavailable/);
    const secondStore = w.store(); const restarted = w.manager(secondStore);
    const duplicate = await restarted.create(initData(), w.input);
    expect(duplicate).toMatchObject(a);
    expect(duplicate.observedSlot).toBe(100); // The failed chain read also established a freshness floor.
    await expect(restarted.create(initData(), { ...w.input, sessionExpirySlot: "1001" })).rejects.toThrow(/different permissions/);
    w.activate(a.consent);
    const [one, two] = await Promise.all([manager.confirm(initData(), a.consent.id), restarted.confirm(initData(), a.consent.id)]);
    expect(one).toEqual(two); expect(one.state).toBe("confirmed");
    const signed = await restarted.signIntent(a.consent.id, USER, w.intent);
    const key = createPublicKey({ format: "der", type: "spki", key: Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(a.consent.sessionKeyHex, "hex"),
    ]) });
    expect(verify(null, intentHash(signed.intent), key, signed.signature.signature)).toBe(true);
    expect(JSON.stringify(manager)).toBe("{}");
    expect(JSON.stringify(secondStore)).toBe("{}");
    expect(JSON.stringify(a)).not.toMatch(/private|seed|encrypted_key|botToken|witness/);
    expect(readFileSync(w.path).includes(w.key)).toBe(false);
    expect(() => new BotKeyStore(w.path, randomBytes(32))).toThrow();
    restarted.cancel(initData(), a.consent.id);
    await expect(manager.confirm(initData(), a.consent.id)).rejects.toThrow(/no longer pending/);
    await expect(manager.signIntent(a.consent.id, USER, w.intent)).rejects.toThrow(/not active/);
  });

  it("refuses another user, expired requests and caller-substituted chain identity or permissions", async () => {
    const w = world(); const m = w.manager();
    const { consent: c } = await m.create(initData(), w.input);
    expect(() => m.status(initData(43), c.id)).toThrow(/not found/);
    await expect(m.confirm(initData(43), c.id)).rejects.toThrow(/not found/);
    for (const altered of [
      { ...c, home: new PublicKey(randomBytes(32)).toBase58() },
      { ...c, appOrigin: "https://other.example.com" },
      { ...c, sessionKeyHex: "11".repeat(32) },
      { ...c, sessionExpirySlot: "999" },
      { ...c, policy: { ...c.policy, dailyCapUsdE6: "1" } },
    ]) {
      w.activate(altered);
      await expect(m.confirm(initData(), c.id)).rejects.toThrow(/permissions/);
    }
    const foreign = pocketAccount(c); foreign.owner = new PublicKey(randomBytes(32)); w.setInfo(foreign);
    await expect(m.confirm(initData(), c.id)).rejects.toThrow(/Pocket/);
    w.activate(c); w.setContext(99);
    await expect(m.confirm(initData(), c.id)).rejects.toThrow(/stale/);
    w.setContext(100); w.setGenesis(new PublicKey(randomBytes(32)).toBase58());
    await expect(m.confirm(initData(), c.id)).rejects.toThrow(/genesis/);
    w.setGenesis(deployment.genesisHash); w.setNow(NOW + 301);
    expect(m.status(initData(42, NOW + 301), c.id).state).toBe("expired");
    await expect(m.confirm(initData(42, NOW + 301), c.id)).rejects.toThrow(/no longer pending/);
  });

  it("rechecks cancellation during RPC and revocation/replacement before each signature", async () => {
    const w = world(); const m = w.manager();
    const { consent: c } = await m.create(initData(), w.input); w.activate(c);
    let release!: () => void;
    w.setWait(() => new Promise<void>(resolve => { release = resolve; }));
    const confirming = m.confirm(initData(), c.id);
    // Advance promises until the actual RPC read is paused.
    while (!release) await new Promise(resolve => setImmediate(resolve));
    m.cancel(initData(), c.id); release();
    await expect(confirming).rejects.toThrow(/no longer pending/);
    w.setWait(undefined);
    const { consent: next } = await m.create(initData(), { ...w.input, requestKey: "cd".repeat(16) }); w.activate(next);
    await m.confirm(initData(), next.id);
    w.activate({ ...next, sessionExpirySlot: "0" });
    await expect(m.signIntent(next.id, USER, w.intent)).rejects.toThrow(/permissions/);
    w.activate({ ...next, sessionKeyHex: "22".repeat(32) });
    await expect(m.signIntent(next.id, USER, w.intent)).rejects.toThrow(/permissions/);
    w.activate(next); w.setContext(1000); w.setHead(1000);
    await expect(m.signIntent(next.id, USER, w.intent)).rejects.toThrow(/permissions/);
  });

  it("protects the HTTP boundary and accepts no claimed transaction, policy or private identity", async () => {
    const w = world(); const m = w.manager();
    const server = createBotAuthorizationServer(m, "https://owner.example.com");
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("no address");
    const endpoint = `http://127.0.0.1:${address.port}`;
    const post = (path: string, body: unknown, origin = "https://owner.example.com", user = 42) => fetch(endpoint + path, {
      method: "POST", headers: { origin, authorization: "tma " + initData(user), "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect((await post("/requests", w.input, "https://evil.example.com")).status).toBe(403);
    expect((await post("/requests", { ...w.input, policy: {} })).status).toBe(403);
    const response = await post("/requests", w.input);
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
    const { consent } = await response.json() as { consent: BotConsent };
    expect((await post(`/requests/${consent.id}/confirm`, { signature: "pretend-confirmed" })).status).toBe(403);
    expect((await post(`/requests/${consent.id}/confirm`, {}, "https://owner.example.com", 43)).status).toBe(403);
    w.activate(consent);
    expect((await post(`/requests/${consent.id}/confirm`, {})).status).toBe(200);
    expect((await post(`/requests/${consent.id}/sign`, {})).status).toBe(404);
  });

  it("refuses excess concurrent HTTP work while RPC is paused, then recovers without a queued request", async () => {
    const w = world(); const m = w.manager();
    const { consent } = await m.create(initData(), w.input); w.activate(consent);
    const releases: (() => void)[] = [];
    w.setWait(() => new Promise<void>(resolve => releases.push(resolve)));
    const server = createBotAuthorizationServer(m, "https://owner.example.com");
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("no address");
    const post = () => fetch(`http://127.0.0.1:${address.port}/requests/${consent.id}/confirm`, {
      method: "POST", headers: { origin: "https://owner.example.com", authorization: "tma " + initData(), "content-type": "application/json" }, body: "{}",
    });
    const requests = Array.from({ length: 8 }, post);
    try {
      const deadline = Date.now() + 2000;
      while (releases.length < 8 && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve));
      expect(releases).toHaveLength(8);
      expect((await post()).status).toBe(503);
    } finally { w.setWait(undefined); for (const release of releases) release(); }
    expect((await Promise.all(requests)).map(r => r.status)).toEqual(Array(8).fill(200));
    expect((await post()).status).toBe(200);
  });
});

describe("request allowances", () => {
  const owner = "https://owner.example.com", bot = "https://bot.example.com";
  async function serve(options?: BotAuthorizationServerOptions) {
    const w = world(), m = w.manager();
    const server = createBotAuthorizationServer(m, owner, options);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("no address");
    // Every request comes from one address, as behind a proxy.
    const post = async (path: string, auth: string | undefined, body: unknown = {}, headers: Record<string, string> = {}, origin = owner) =>
      (await fetch(`http://127.0.0.1:${address.port}${path}`, { method: "POST",
        headers: { origin, "content-type": "application/json", ...(auth === undefined ? {} : { authorization: `tma ${auth}` }), ...headers }, body: JSON.stringify(body) })).status;
    return { w, m, post, server, port: address.port };
  }

  it("lets nobody without a sign-in use up a signed-in user's allowance", async () => {
    const { w, m, post } = await serve();
    const { consent } = await m.create(initData(), w.input);
    const forged = initData(42, NOW, {}, "12345:" + "b".repeat(32));
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) statuses.push(await post("/requests", i % 2 ? undefined : forged, w.input));
    expect(statuses.slice(0, 30).every(s => s === 401 || s === 403)).toBe(true);
    expect(statuses.slice(30)).toEqual(Array(10).fill(429));
    expect(await post(`/requests/${consent.id}/status`, initData())).toBe(200);
    expect(await post(`/requests/${consent.id}/cancel`, initData())).toBe(200);
  });

  it("counts each Telegram user separately, and lets a real pairing claim through a flood of guesses", async () => {
    const { m, w, post } = await serve({ userRequestsPerMinute: 3 });
    const { consent } = await m.create(initData(), w.input), status = `/requests/${consent.id}/status`;
    expect([await post(status, initData()), await post(status, initData()), await post(status, initData()), await post(status, initData())]).toEqual([200, 200, 200, 429]);
    // Fresh sign-in data does not buy a new allowance; another user has their own.
    expect(await post(status, initData(42, NOW - 1))).toBe(429);
    const raw = initData(43, NOW, { signature: "synthetic-owner-must-reject" }), token = "ac".repeat(32);
    const tokenHash = createHash("sha256").update(Buffer.from(token, "hex")).digest("hex");
    expect(await post("/pairings/create", raw, { tokenHash }, {}, bot)).toBe(200);
    const guess = { code: `GLP1.12345.43.${"00".repeat(32)}`, claimId: "bd".repeat(32) };
    for (let i = 0; i < 31; i++) expect(await post("/pairings/claim", undefined, guess)).toBe(i < 30 ? 403 : 429);
    expect(await post("/pairings/claim", undefined, { ...guess, code: `GLP1.12345.43.${token}` })).toBe(200);
  });

  it("reads the client address from the proxy only when told to", async () => {
    const from = (ip: string) => ({ "x-forwarded-for": `203.0.113.9, ${ip}` });
    const trusting = await serve({ trustProxy: true, failedRequestsPerMinute: 1 });
    expect([await trusting.post("/requests", undefined, {}, from("192.0.2.1")), await trusting.post("/requests", undefined, {}, from("192.0.2.1")),
      await trusting.post("/requests", undefined, {}, from("192.0.2.2"))]).toEqual([401, 429, 401]);
    const direct = await serve({ failedRequestsPerMinute: 1 });
    expect([await direct.post("/requests", undefined, {}, from("192.0.2.1")), await direct.post("/requests", undefined, {}, from("192.0.2.2"))]).toEqual([401, 429]);
    expect(() => createBotAuthorizationServer(direct.m, owner, { userRequestsPerMinute: 0 })).toThrow(/rate limits/);
  });
  it.each([true, false])("limits unfinished bodies and connections by the client the proxy names (trusted proxy: %s)", async trustProxy => {
    const { port, server, post } = await serve({ trustProxy }), open: ClientRequest[] = [];
    try {
      // One slow client with as many unfinished bodies as one may have.
      for (let i = 0; i < 8; i++) {
        const arrived = once(server, "request"), slow = request({ port, host: "127.0.0.1", path: "/requests", method: "POST", agent: false, headers: { "content-length": "100", "x-forwarded-for": "192.0.2.1" } });
        slow.on("error", () => {}); open.push(slow); slow.write("{"); await arrived;
      }
      expect(await post("/requests", undefined, {}, { "x-forwarded-for": "192.0.2.1" })).toBe(429);
      // Everyone else behind the same proxy is somebody else, if the proxy may say so.
      expect(await post("/requests", undefined, {}, { "x-forwarded-for": "192.0.2.2" })).toBe(trustProxy ? 401 : 429);
      let seen = 0; server.on("connection", () => { seen++; });
      const sockets = Array.from({ length: 70 }, () => connect(port, "127.0.0.1").on("error", () => {}));
      try {
        await vi.waitFor(() => expect(seen).toBe(70), 5000);
        const count = await new Promise<number>(resolve => server.getConnections((_, n) => resolve(n)));
        if (trustProxy) expect(count).toBeGreaterThanOrEqual(78); else expect(count).toBeLessThanOrEqual(64);
      } finally { for (const socket of sockets) socket.destroy(); }
    } finally { for (const slow of open) slow.destroy(); server.closeAllConnections(); }
  });
});

describe("bot deployments", () => {
  const DEVNET = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
  const own = { cluster: "devnet" as const, genesisHash: DEVNET, pocketProgram: new PublicKey(new Uint8Array(32).fill(3)).toBase58(),
    registryProgram: new PublicKey(new Uint8Array(32).fill(1)).toBase58(), censusProgram: new PublicKey(new Uint8Array(32).fill(2)).toBase58() };

  it("refuses to offer owners a policy that could never trade", () => {
    const w = world();
    expect(() => new BotOnboarding({ ...w.options, store: w.store(), policy: { ...policy, oracleFeeds: [] } })).toThrow(/could never trade/);
  });

  it("refuses public genesis with the built-in programs and malformed identities", () => {
    const w = world(), store = w.store();
    const make = (d: unknown) => () => new BotOnboarding({ ...w.options, deployment: d as typeof deployment, store });
    expect(make({ ...deployment, genesisHash: DEVNET })).toThrow(/localnet deployment cannot name the devnet genesis/);
    expect(make({ ...deployment, cluster: "devnet", genesisHash: DEVNET })).toThrow(/built-in program ID.*preserved V1/);
    expect(make({ ...own, genesisHash: deployment.genesisHash })).toThrow(/not the devnet genesis/);
    expect(make({ ...own, pocketProgram: "not-an-address" })).toThrow(/pocketProgram must be a canonical/);
    expect(make({ ...own, extra: true })).toThrow(/exactly cluster/);
    expect(make(own)).not.toThrow();
  });

  it("creates and confirms consent for a deployment's own pocket program", async () => {
    const w = world();
    w.setGenesis(DEVNET);
    const m = new BotOnboarding({ ...w.options, deployment: own, store: w.store() });
    const { consent } = await m.create(initData(), w.input);
    expect(consent.deployment).toEqual(own);
    const { pocketPda } = await import("@ghostlink/common");
    expect(consent.pocket).toBe(new PublicKey(pocketPda(23n, new PublicKey(own.pocketProgram).toBytes()).address).toBase58());
    w.activate(consent);
    expect((await m.confirm(initData(), consent.id)).state).toBe("confirmed");
    // The same account owned by the built-in pocket program is not this deployment's pocket.
    w.setInfo({ ...pocketAccount(consent), owner: new PublicKey(deployment.pocketProgram) });
    await expect(m.confirm(initData(), consent.id)).rejects.toThrow();
  });
});
