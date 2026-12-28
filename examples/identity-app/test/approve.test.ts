import { describe, expect, it, vi } from "vitest";
import { IndexerRequestError, WitnessPendingError, type GhostLink, type HandoffLoginRequest } from "@ghostlink/sdk";
import { RequestTimeoutError, pk } from "@ghostlink/common";
import { NATIVE_MINT, approveLogin, explainFailure, snapshotFor } from "../lib/approve";
import { derive, secrets, wallet } from "./context";

const mint = new Uint8Array(32).fill(9);
const proof = { proof: "stand-in" };

async function setUp(sessionSlots: bigint) {
  const identity = await derive(), steps: string[] = [];
  const authorizeLogin = vi.fn(async (_params: Record<string, unknown>) => ({ proof, expirySlot: 1_500n, appIdBase58: "AppId", secret: identity.secret }));
  const client = { witness: vi.fn(async () => "the witness"), currentSlot: vi.fn(async () => 1_000n), forOrigin: vi.fn(() => ({ authorizeLogin })) };
  const request = { origin: "https://app.example", claim: { mint, threshold: 5n, maxAgeSlots: 9_000n }, session: { key32: mint }, sessionSlots, approve: vi.fn() };
  const run = () => approveLogin({ client: client as unknown as GhostLink, identity, wallet: wallet.publicKey, request: request as unknown as HandoffLoginRequest,
    maxSessionSlots: 9_000n, onStep: (step) => steps.push(step) });
  return { identity, steps, authorizeLogin, client, request, run };
}

describe("approving a sign-in", () => {
  it("proves for the site the browser named and sends it the proof and its expiry, nothing else", async () => {
    const t = await setUp(500n);
    await expect(t.run()).resolves.toBe("AppId");
    expect(t.client.forOrigin).toHaveBeenCalledWith("https://app.example");
    expect(t.client.witness).toHaveBeenCalledWith({ identity: t.identity, wallet: wallet.publicKey, mint, wait: undefined });
    expect(t.authorizeLogin.mock.calls[0]![0]).toMatchObject({ witness: "the witness", claim: t.request.claim, session: t.request.session, currentSlot: 1_000n, expirySlot: 1_500n });
    expect(t.request.approve.mock.calls).toEqual([[{ proof, expirySlot: 1_500n }]]);
    expect(t.steps).toEqual(["witness", "proving", "sending"]);
  });

  it("grants no longer a session than this app allows", async () => {
    const t = await setUp(200_000n);
    await t.run();
    expect(t.authorizeLogin.mock.calls[0]![0]).toMatchObject({ expirySlot: 10_000n });
  });

  it("sends nothing when a step fails", async () => {
    const t = await setUp(500n);
    t.authorizeLogin.mockRejectedValueOnce(new Error("no proof"));
    await expect(t.run()).rejects.toThrow("no proof");
    expect(t.request.approve).not.toHaveBeenCalled();
  });

  it("snapshots the wallet itself for SOL and the token's account for a token", () => {
    expect(snapshotFor(wallet.publicKey, pk(NATIVE_MINT))).toEqual({ wallet: wallet.publicKey, holding: wallet.publicKey });
    expect(snapshotFor(wallet.publicKey, mint)).toEqual({ wallet: wallet.publicKey, mint });
  });
});

describe("explaining a failure", () => {
  const cases: [string, unknown, string, RegExp, boolean][] = [
    ["a new registration", new WitnessPendingError(`/registry/binding/${wallet.address}`, 9n), "not_completed", /cannot be proved yet/, false],
    ["no registration", new IndexerRequestError(`/registry/binding/${wallet.address}`, 404, "not found"), "not_completed", /No registration was found for this wallet\. If you registered a moment ago/, false],
    ["no snapshot", new IndexerRequestError(`/census/${wallet.address}/x`, 404, "not found"), "not_completed", /no snapshot of this token/, true],
    ["too small a balance", new Error("the snapshot does not satisfy the holdings claim"), "not_completed", /too old or below/, true],
    ["another identity", new Error("this wallet is registered with a different identity (another domain)"), "not_completed", /different identity/, false],
    ["a busy indexer", new IndexerRequestError(`/registry/binding/${wallet.address}`, 503, "reconciling"), "unavailable", /did not answer/, false],
    ["a silent indexer", new RequestTimeoutError(10_000), "unavailable", /did not answer/, false],
    ["no network", new TypeError(`fetch failed: https://indexer.test/${wallet.address}`), "unavailable", /did not answer/, false],
    ["anything else", new Error("the prover ran out of memory"), "not_completed", /ran out of memory/, false],
    ["not even an error", "odd", "not_completed", /odd/, false],
  ];
  it.each(cases)("%s", (_name, error, code, message, canSnapshot) => {
    const failure = explainFailure(error);
    expect(failure).toMatchObject({ code, canSnapshot });
    expect(failure.message).toMatch(message);
    if (code === "unavailable") for (const secret of secrets) expect(failure.message).not.toContain(secret);
  });

  it("gives a site the same code for every reason that is about the user", () => {
    expect(new Set(cases.filter(([, , code]) => code !== "unavailable").map(([, error]) => explainFailure(error).code))).toEqual(new Set(["not_completed"]));
  });
});
