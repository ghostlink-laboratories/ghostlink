import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { hexToBytes } from "@ghostlink/common";
import { GhostLink, applicationRegistryDigest, derivePocket, fundingOptions, policyToDto, sessionPublicKey, softwareSession } from "../src/index.js";
import { fixturePolicy } from "./fixture-policy.js";

const vectors = JSON.parse(readFileSync(new URL("../../common/fixtures/vectors.json", import.meta.url), "utf8"));
const wallet = hexToBytes(vectors.identity.walletPubkey);
const useless = { ...fixturePolicy(), oracleFeeds: [] };

describe("a policy that could never trade", () => {
  it("is refused wherever the SDK would build a pocket with it, before any proof", async () => {
    const prove = vi.fn();
    const client = await GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", origin: "https://app.test", prover: { prove } });
    expect(() => derivePocket(5n, wallet, useless)).toThrow(/could never trade/);
    const params = { identity: {} as never, witness: {} as never, session: sessionPublicKey(0, softwareSession().key32), expirySlot: 10n, home: wallet };
    await expect(client.authorizeSession({ ...params, policy: useless })).rejects.toThrow(/could never trade/);
    expect(prove).not.toHaveBeenCalled();
    expect(() => client.pocketFor({ appId: 5n } as never, wallet, undefined as never)).toThrow(/needs the policy/);
  });

  it("cannot enter an application registry an owner is asked to trust", () => {
    const manifest = (policy: object) => ({ version: 1, revision: 1, ownerOrigin: "https://owner.example.com",
      deployment: { cluster: "localnet", genesisHash: "9".repeat(43), pocketProgram: "HbSux9YnTupzNiRUwdR2mjTpJJryx25RV42wry4kCwiH",
        registryProgram: "54EZ5ZkUANBs1SfQoXaU5EQSR8VAaD3XDtKEZGp6KjRv", censusProgram: "CvRA16GAa5ynUE3bzgMWuPYTbHLsdvyBydJoZVft5x9d" },
      issuedAt: 1, expiresAt: 1_000, applications: [{ id: "bot", name: "Bot", appOrigin: "https://bot.example.com",
        authorizationBaseUrl: "https://bot.example.com/ghostlink/", telegramBotId: "123456", status: "enabled", policy }] });
    expect(applicationRegistryDigest(manifest(policyToDto(fixturePolicy())))).toMatch(/^[0-9a-f]{64}$/);
    expect(() => applicationRegistryDigest(manifest(policyToDto(useless)))).toThrow(/could never trade/);
  });

  it("is never made up when only the address is wanted", () => {
    const pocket = derivePocket(5n, wallet);
    expect(pocket).not.toHaveProperty("policy");
    expect(fundingOptions(pocket, "https://actions.test").address).toHaveLength(44);
    expect(derivePocket(5n, wallet, fixturePolicy()).address).toEqual(pocket.address);
  });
});
