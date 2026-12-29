/** Approving a pocket: what is proved and sent, and everything that stops it. Both sides of the handoff are the real ones. */
import { describe, expect, it, vi } from "vitest";
import { LOCALNET_DEPLOYMENT, TOKEN_2022_PROGRAM_ID, pk, pocketPda, policyHash, toBase58, type Policy } from "@ghostlink/common";
import { IndexerRequestError, WitnessPendingError, type HandoffPocketRequest, type PocketState } from "@ghostlink/sdk";
import { checkHome, parseHome } from "../lib/home";
import { lookupPocket } from "../lib/owner";
import { PocketStop, approvePocket, explainPocketFailure, findPocket, pocketFacts, refusedRequest } from "../lib/pocket";
import { secrets, wallet } from "./context";
import { NOW, SITE, SOL, STRANGE, USDC, asked, feed, freshAddress, hex, mintAccount, proposal, record, systemAccount, world, type World } from "./pocket-fixtures";

const tokens = [SOL, USDC];

/** Shows the request to the user and approves what is on screen. */
async function approve(w: World, request: HandoffPocketRequest, choice?: Partial<{ home: string; accepted: string[]; dailyCapUsdE6: bigint }>, between?: () => void) {
  const found = await findPocket(w.client, w.identity, request, tokens);
  between?.();
  return approvePocket({ client: w.client, identity: w.identity, wallet: wallet.publicKey, request, found,
    ...(found.view.state && !choice ? {} : { choice: { home: freshAddress(), accepted: [], dailyCapUsdE6: request.policy.dailyCapUsdE6, ...choice } }) });
}
const stopped = (promise: Promise<unknown>) => promise.then(() => { throw new Error("this was not stopped"); }, (error: unknown) => explainPocketFailure(error));

describe("approving a new pocket", () => {
  it("sends the site the home the user entered, the lower daily limit and nothing about the wallet", async () => {
    const w = await world(), home = freshAddress(), site = await asked();
    const done = await approve(w, site.request, { home: ` ${home} `, dailyCapUsdE6: 25_000_000n });
    const outcome = await site.outcome;
    if (!("pocket" in outcome)) throw new Error(`the site refused it: ${outcome.code}`);
    const { pocket } = outcome;
    expect(toBase58(pocket.home)).toBe(home);
    expect(hex(policyHash(pocket.policy))).toBe(hex(policyHash(proposal({ dailyCapUsdE6: 25_000_000n }))));
    expect(pocket).toMatchObject({ created: true, authorization: { authorizationEpoch: 0n, expirySlot: NOW + 9_000n } });
    expect(done).toEqual({ appId: pocket.authorization.appIdBase58, pocket: pocket.pocket, created: true });
    expect(site.answers()).toHaveLength(1);
    for (const secret of [...secrets, hex(w.identity.secret), w.identity.sField.toString()]) if (secret !== "http") expect(JSON.stringify(site.answers())).not.toContain(secret);
  });

  it("never raises a limit", async () => {
    const w = await world(), site = await asked();
    for (const dailyCapUsdE6 of [100_000_001n, 0n, -1n]) {
      expect(await stopped(approve(w, site.request, { dailyCapUsdE6 }))).toMatchObject({ code: "not_completed", message: expect.stringMatching(/only be lowered/) });
    }
    expect(w.proofs).toBe(0);
    expect(site.answers()).toEqual([]);
  });

  it("needs a home that was checked just before proving, and warnings the user accepted", async () => {
    const w = await world(), site = await asked();
    expect(await stopped(approve(w, site.request, { home: "" }))).toMatchObject({ message: expect.stringMatching(/not a Solana address/) });
    expect(await stopped(approve(w, site.request, { home: wallet.address }))).toMatchObject({ message: expect.stringMatching(/Check the home address again/) });
    const home = freshAddress();
    // The address becomes something else after the user looked at it.
    expect(await stopped(approve(w, site.request, { home }, () => w.chain.accounts.set(home, mintAccount(6))))).toMatchObject({ message: expect.stringMatching(/not a wallet/) });
    expect(w.proofs).toBe(0);
    expect(site.answers()).toEqual([]);
    const { warnings } = await checkHome(w.client.config.chain!, wallet.address, { pocket: "", sessionKey: site.request.session.key32, wallet: wallet.publicKey }) as { warnings: string[] };
    await approve(w, site.request, { home: wallet.address, accepted: warnings });
    expect(site.answers()).toMatchObject([{ type: "pocket-result", result: { home: wallet.address } }]);
  });
});

describe("a site that has a pocket already", () => {
  it("gets a new key under the home and rules on record, not the ones it asked for", async () => {
    const w = await world(), site = await asked({ policy: proposal({ dailyCapUsdE6: 9_000_000_000n, maxSlippageBps: 5_000 }) });
    const state = w.chain.state = record();
    // Even a choice someone passes along is not used.
    await approve(w, site.request, { home: freshAddress(), dailyCapUsdE6: 1n });
    const outcome = await site.outcome;
    if (!("pocket" in outcome)) throw new Error(`the site refused it: ${outcome.code}`);
    expect(outcome.pocket).toMatchObject({ created: false, home: state.home, authorization: { authorizationEpoch: 3n } });
    expect(hex(policyHash(outcome.pocket.policy))).toBe(hex(policyHash(state.policy)));
    // It asked for 9,000 slots; the rules on record allow 5,000.
    expect(outcome.pocket.authorization.expirySlot).toBe(NOW + 5_000n);
  });

  it("is not told that its request failed because of what is on record", async () => {
    const w = await world(), site = await asked();
    const unusable: [Partial<PocketState>, RegExp][] = [
      [{ maxSessionExpirySlot: NOW + 100_000n }, /that approval still lasts about 5 hours 40 minutes, longer than the new one would.*end it on this app's home page/],
      [{ policy: { ...proposal(), oracleFeeds: [feed(SOL)] } }, /allow this site no trade/],
      [{ policy: { ...proposal(), bigActionThresholdUsdE6: 0n } }, /allow this site no trade/],
      [{ policy: proposal({ oracleFeeds: [feed(SOL), feed({ ...USDC, feedIdHex: "0b".repeat(32) })] }) }, /price of USDC from another place/],
      [{ policy: proposal({ oracleFeeds: [feed(SOL), feed({ ...STRANGE, decimals: 2 })] }) }, /count the units of token .* wrongly/],
    ];
    for (const [over, message] of unusable) {
      w.chain.state = record(over);
      expect(await stopped(findPocket(w.client, w.identity, site.request, tokens))).toMatchObject({ code: "not_completed", message: expect.stringMatching(message) });
    }
    expect(site.answers()).toEqual([]);
  });
});

describe("a chain that moves", () => {
  const moves: [string, PocketState | null, (now: PocketState | null) => PocketState | null][] = [
    ["a pocket appears", null, () => record()],
    ["the pocket is gone", record(), () => null],
    ["a revoke raises the epoch", record(), (now) => ({ ...now!, authorizationEpoch: 4n })],
    ["the home changes, which leaves the epoch alone", record(), (now) => ({ ...now!, home: pk(freshAddress()) })],
    ["the rules change", record(), (now) => ({ ...now!, policy: { ...now!.policy, dailyCapUsdE6: 1n } })],
    ["another key is opened", record(), (now) => ({ ...now!, maxSessionExpirySlot: NOW + 11n })],
    ["a change of the rules is staged", record(), (now) => ({ ...now!, pending: { id: 0n } as never })],
  ];
  it.each(moves)("sends nothing when %s between the look at it and the approval", async (_name, before, move) => {
    const w = await world(), site = await asked();
    w.chain.state = before;
    expect(await stopped(approve(w, site.request, undefined, () => { w.chain.state = move(before); }))).toMatchObject({ code: "not_completed", message: expect.stringMatching(/changed while you were deciding/) });
    expect(w.proofs).toBe(0);
    expect(site.answers()).toEqual([]);
  });
  it.each(moves)("sends nothing when %s while the proof is made", async (_name, before, move) => {
    const w = await world(), site = await asked();
    w.chain.state = before;
    w.whileProving.push(() => { w.chain.state = move(before); });
    expect(await stopped(approve(w, site.request))).toMatchObject({ code: "not_completed", message: expect.stringMatching(/changed while you were deciding/) });
    expect(w.proofs).toBe(1);
    expect(site.answers()).toEqual([]);
    expect(site.request.open).toBe(true);
  });
  it("sends nothing when the pocket cannot be read again after proving", async () => {
    const w = await world(), site = await asked();
    w.whileProving.push(() => { w.chain.down = true; });
    expect(await stopped(approve(w, site.request))).toMatchObject({ code: "unavailable" });
    expect(w.proofs).toBe(1);
    expect(site.answers()).toEqual([]);
  });
});

describe("the home of a new pocket", () => {
  const context = { pocket: toBase58(pocketPda(5n, pk(LOCALNET_DEPLOYMENT.pocketProgram)).address), sessionKey: pk(freshAddress()), wallet: wallet.publicKey };
  const noKey = toBase58(pocketPda(6n, pk(LOCALNET_DEPLOYMENT.pocketProgram)).address);

  it("is a whole address and no other text", () => {
    // Fixed and as long as an address gets: a short random one can still be an address with a "1" added.
    const address = toBase58(new Uint8Array(32).fill(255));
    expect(address).toHaveLength(44);
    expect(parseHome(`  ${address}\n`)).toEqual(pk(address));
    for (const text of ["", address.slice(0, 20), `${address} ${address}`, `${address}1`, "0OIl", "shop.example", "1".repeat(31)]) expect(parseHome(text), text).toBeNull();
  });

  it("is never an address the user could not take money out of", async () => {
    const w = await world(), chain = w.client.config.chain!, someone = freshAddress();
    const refused: [string, RegExp][] = [
      ["1".repeat(32), /empty address/], [context.pocket, /the pocket itself/], [toBase58(context.sessionKey), /site's own key/],
      [LOCALNET_DEPLOYMENT.pocketProgram, /not a wallet/], [USDC.mint, /not a wallet/], [someone, /not a wallet/], [noKey, /No wallet can have this address/], ["x", /not a Solana address/],
    ];
    w.chain.accounts.set(LOCALNET_DEPLOYMENT.pocketProgram, { owner: pk("BPFLoaderUpgradeab1e11111111111111111111111"), data: new Uint8Array(36), lamports: 1n });
    w.chain.accounts.set(someone, { ...systemAccount, data: new Uint8Array(80) }); // A nonce account belongs to the system program too.
    for (const [address, problem] of refused) await expect(checkHome(chain, address, context), address).resolves.toEqual({ ok: false, problem: expect.stringMatching(problem) });
    w.chain.accounts.set(context.pocket, systemAccount); // Someone sent SOL to the pocket's address before it was opened.
    await expect(checkHome(chain, context.pocket, context)).resolves.toMatchObject({ ok: false });
    w.chain.accounts.set(someone, { ...mintAccount(6), owner: pk(TOKEN_2022_PROGRAM_ID) });
    await expect(checkHome(chain, someone, context)).resolves.toMatchObject({ ok: false });
  });

  it("may be new or in use, and warns about the registered wallet and shared wallets", async () => {
    const w = await world(), chain = w.client.config.chain!, used = freshAddress();
    w.chain.accounts.set(used, systemAccount);
    for (const address of [used, freshAddress()]) await expect(checkHome(chain, address, context)).resolves.toEqual({ ok: true, home: pk(address), warnings: [] });
    await expect(checkHome(chain, wallet.address, context)).resolves.toMatchObject({ ok: true, warnings: [expect.stringMatching(/anyone can see that this wallet and your ID at this site/)] });
    w.chain.accounts.set(noKey, systemAccount);
    await expect(checkHome(chain, noKey, context)).resolves.toMatchObject({ ok: true, warnings: [expect.stringMatching(/shared or program-run wallet/)] });
  });

  it("is not used while it cannot be checked", async () => {
    const w = await world(), site = await asked();
    await expect(checkHome({ getAccount: async () => { throw new TypeError("fetch failed"); } }, freshAddress(), context)).rejects.toThrow("fetch failed");
    expect(await stopped(approve(w, site.request, {}, () => { vi.spyOn(w.client.config.chain!, "getAccount").mockRejectedValue(new TypeError("fetch failed")); }))).toMatchObject({ code: "unavailable" });
    expect(site.answers()).toEqual([]);
  });
});

describe("a request this app does not take", () => {
  const refused = (over: { sessionSlots?: bigint; policy?: Policy }) =>
    refusedRequest({ sessionSlots: 9_000n, policy: proposal(), ...over }, { maxSessionSlots: 216_000n, tokens });

  it("asks for a longer session than the app allows, or prices a known token from somewhere else", () => {
    expect(refused({})).toBeNull();
    expect(refused({ sessionSlots: 216_000n })).toBeNull();
    expect(refused({ sessionSlots: 216_001n })).toMatch(/This app allows about 12 hours at most/);
    const lies = [{ ...SOL, feedIdHex: USDC.feedIdHex }, { ...SOL, decimals: 6 }];
    for (const sol of lies) expect(refused({ policy: proposal({ oracleFeeds: [feed(USDC), feed(sol)] }) })).toMatch(/price of SOL from another place/);
    // Nothing is known about this one, so the screen warns instead.
    expect(refused({ policy: proposal({ oracleFeeds: [feed(USDC), feed(STRANGE)] }) })).toBeNull();
  });

  it("counts a token's units wrongly, or names one that does not exist", async () => {
    const w = await world(), policy = (token: typeof STRANGE) => proposal({ oracleFeeds: [feed(SOL), feed(token)] }), newer = freshAddress();
    w.chain.accounts.set(newer, { ...mintAccount(STRANGE.decimals), owner: pk(TOKEN_2022_PROGRAM_ID) });
    await expect(pocketFacts(w.client, policy(STRANGE), tokens)).resolves.toEqual({ slotMs: 200, priced: [{ mint: SOL.mint, symbol: "SOL" }, { mint: STRANGE.mint, symbol: null }] });
    const wrong: [typeof STRANGE, RegExp][] = [[{ ...STRANGE, decimals: 0 }, /units of token .* wrongly/], [{ ...STRANGE, mint: freshAddress() }, /does not exist on this chain/],
      [{ ...STRANGE, mint: newer }, /no pocket can hold/]];
    for (const [token, message] of wrong) {
      expect(await stopped(pocketFacts(w.client, policy(token), tokens))).toMatchObject({ code: "request_refused", message: expect.stringMatching(message) });
    }
    w.chain.down = true;
    expect(await stopped(pocketFacts(w.client, policy(STRANGE), tokens))).toMatchObject({ code: "unavailable" });
  });
});

describe("what the site learns from a failure", () => {
  it("is the same for every reason that is about the user", () => {
    const reasons = [new WitnessPendingError(`/registry/binding/${wallet.address}`, 9n), new IndexerRequestError(`/registry/binding/${wallet.address}`, 404, "not found"),
      new Error("this wallet is registered with a different identity"), new PocketStop("changed"), new Error("the prover ran out of memory"), "odd"];
    expect(new Set(reasons.map((error) => explainPocketFailure(error).code))).toEqual(new Set(["not_completed"]));
    expect(reasons.every((error) => !explainPocketFailure(error).canSnapshot)).toBe(true);
  });

  it("looks the pocket up for the site that asked, on this app's own connection", async () => {
    const w = await world(), site = await asked();
    const view = await lookupPocket(w.client, w.identity, site.request.origin);
    expect(view.origin).toBe(SITE);
    await approve(w, site.request);
    expect(await site.outcome).toMatchObject({ pocket: { origin: SITE, pocket: view.address, authorization: { appIdBase58: view.appId } } });
  });
});
