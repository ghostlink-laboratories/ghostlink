import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { REGISTRY_PROGRAM_ID, bytesToHex, fieldToBytes32, hexToBytes, pk, relayerRequestDigest, toBase58 } from "@ghostlink/common";
import {
  GhostLink, buildRegistration, identityMessageBytes, registrationClusterTag, type ChainReader, type PreparedRelayerOperation,
} from "../src/index.js";

// Published development vectors, never a user identity.
const vectors = JSON.parse(readFileSync(new URL("../../common/fixtures/vectors.json", import.meta.url), "utf8"));
const identity = {
  secret: hexToBytes(vectors.identity.sBytes), sField: BigInt(vectors.identity.sField), commitment: BigInt(vectors.identity.commitment),
  deterministic: true, method: "signMessage" as const, withFactor: false,
};
const seed = hexToBytes(vectors.identity.walletSeed), wallet = hexToBytes(vectors.identity.walletPubkey);
const sign = async (message: Uint8Array) => ed25519.sign(message, seed);

/**
 * `canonical_message` in programs/registry/src/lib.rs. `CLUSTER` is "mainnet-beta" in the
 * `mainnet` feature build and "devnet" in the default build, which a local validator runs.
 */
const registryAccepts = (cluster: "devnet" | "mainnet-beta") =>
  `ghostlink:register:v1\ncommitment:${bytesToHex(fieldToBytes32(identity.commitment))}` +
  `\nwallet:${vectors.identity.walletBase58}\nprogram:${REGISTRY_PROGRAM_ID}\ncluster:${cluster}`;

describe("registration message", () => {
  it("signs exactly the text each registry build accepts, so localnet registration is not rejected", async () => {
    for (const [cluster, tag] of [["localnet", "devnet"], ["devnet", "devnet"], ["mainnet-beta", "mainnet-beta"]] as const) {
      const { message, signature } = await buildRegistration(identity, wallet, pk(REGISTRY_PROGRAM_ID), cluster, sign);
      expect(registrationClusterTag(cluster)).toBe(tag);
      expect(new TextDecoder().decode(message), cluster).toBe(registryAccepts(tag));
      expect(ed25519.verify(signature, message, wallet)).toBe(true);
    }
    // The very bytes the Rust flow tests replay against the registry program.
    const local = await buildRegistration(identity, wallet, pk(REGISTRY_PROGRAM_ID), "localnet", sign);
    expect(bytesToHex(local.message)).toBe(vectors.registration.messageHex);
    expect(() => registrationClusterTag("testnet" as never)).toThrow(/unknown cluster/);
    await expect(buildRegistration(identity, wallet.subarray(0, 31), pk(REGISTRY_PROGRAM_ID), "localnet", sign)).rejects.toThrow(/32-byte/);
  });

  it("keeps the identity sign-in text on the real cluster name", () => {
    const text = new TextDecoder().decode(identityMessageBytes({ cluster: "localnet", domain: "app.ghostlink.test", address: vectors.identity.walletBase58 }));
    expect(text).toContain("\nChain ID: localnet");
  });
});

describe("a registration that never landed", () => {
  type Fate = "lands" | "stays pending" | "expires" | "had expired";
  /** A relayer that keeps one packet per request ID, as the reference one does; `fates` are those of each new ID in turn. */
  function relayer(...fates: Fate[]) {
    const packets = new Map<string, { fate: Fate; looks: number }>(), posts: Record<string, string>[] = [];
    const answer = (id: string) => {
      const packet = packets.get(id)!, receipt = { requestIdHex: id, signature: "1".repeat(64) };
      if (packet.fate === "lands") return Response.json({ ...receipt, state: "confirmed", slot: 50, confirmationStatus: "confirmed" });
      if (packet.fate === "had expired" || (packet.fate === "expires" && packet.looks++ > 0)) {
        packet.fate = "had expired";
        return Response.json({ ...receipt, state: "unknown", reason: "expired_without_landing" }, { status: 202 });
      }
      return Response.json({ ...receipt, state: "pending" }, { status: 202 });
    };
    const fetchFn = vi.fn(async (url: unknown, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (!init?.body) return answer(path.split("/").pop()!);
      const body = JSON.parse(String(init.body)) as Record<string, string>;
      expect(path).toBe("/register");
      if (posts.at(-1)?.requestIdHex !== body.requestIdHex) posts.push(body);
      if (!packets.has(body.requestIdHex!)) packets.set(body.requestIdHex!, { fate: fates.shift() ?? "stays pending", looks: 0 });
      return answer(body.requestIdHex!);
    });
    return { fetchFn, packets, posts, ids: () => posts.map((p) => p.requestIdHex!) };
  }
  const connect = (fetchFn: typeof fetch, chain?: ChainReader) =>
    GhostLink.init({ cluster: "localnet", indexer: "https://indexer.test", relayer: "https://relayer.test", origin: "https://id.example.com", fetchFn, chain });
  // On a busy machine a wait of 2 ms can take far longer. Only a request that stays pending uses all of `waits`.
  const timing = { timeoutMs: 10_000, pollMs: 2 }, waits = { timeoutMs: 400, pollMs: 2 };

  it("is sent again once by itself, as the same request under a fresh ID", async () => {
    for (const first of ["expires", "had expired"] as const) {
      const r = relayer(first, "lands"), signMessage = vi.fn(sign), save = vi.fn((_operation: PreparedRelayerOperation) => undefined);
      const receipt = await (await connect(r.fetchFn)).register({ identity, wallet, signMessage }, { ...timing, save });
      const [dead, fresh, ...more] = r.posts;
      expect(more).toEqual([]);
      const { requestIdHex: deadId, ...request } = dead!, { requestIdHex: freshId, ...again } = fresh!;
      expect(deadId).toBe(relayerRequestDigest("/register", request));
      expect(freshId).not.toBe(deadId);
      expect(again).toEqual(request);
      expect(receipt).toMatchObject({ state: "confirmed", requestIdHex: freshId });
      // The wallet is asked once, and both operations could be saved before they were sent.
      expect(signMessage).toHaveBeenCalledOnce();
      expect(save.mock.calls.map(([operation]) => operation.requestIdHex)).toEqual([deadId, freshId]);
    }
  });

  it("is never sent beside one that can still land, also by a later call or another page", async () => {
    // Nothing proves the first one dead: every call asks about that one.
    const waiting = relayer("stays pending");
    for (let i = 0; i < 2; i++) {
      await expect((await connect(waiting.fetchFn)).register({ identity, wallet, signMessage: sign }, waits)).rejects.toMatchObject({ name: "RelayerOperationPendingError" });
    }
    expect(waiting.packets.size).toBe(1);
    // The first one is dead and its replacement is on its way: every call finds the replacement.
    const r = relayer("expires", "stays pending");
    for (let i = 0; i < 3; i++) {
      await expect((await connect(r.fetchFn)).register({ identity, wallet, signMessage: sign }, waits)).rejects.toMatchObject({ name: "RelayerOperationPendingError" });
      expect(r.packets.size).toBe(2);
    }
    const [, replacement] = [...r.packets.values()];
    replacement!.fate = "lands";
    await expect((await connect(r.fetchFn)).register({ identity, wallet, signMessage: sign }, timing)).resolves.toMatchObject({ state: "confirmed" });
    expect(r.packets.size).toBe(2);
  });

  it("is reported as not landed when the second one expires too, and can be tried again", async () => {
    const r = relayer("expires", "expires", "lands");
    const client = await connect(r.fetchFn);
    await expect(client.register({ identity, wallet, signMessage: sign }, timing)).rejects.toMatchObject({ name: "RelayerOperationExpiredError", alreadyExpired: false });
    expect(r.packets.size).toBe(2);
    await expect(client.register({ identity, wallet, signMessage: sign }, timing)).resolves.toMatchObject({ state: "confirmed" });
    expect(new Set(r.ids()).size).toBe(3);
  });

  it("does not follow a relayer that calls everything expired for ever", async () => {
    const r = relayer(...Array<Fate>(100).fill("had expired"));
    await expect((await connect(r.fetchFn)).register({ identity, wallet, signMessage: sign }, timing)).rejects.toMatchObject({ name: "RelayerOperationExpiredError" });
    expect(r.packets.size).toBe(20);
  });

  it("is not sent again when the chain shows the wallet registered after all", async () => {
    const r = relayer("had expired", "lands");
    const data = new Uint8Array(48);
    data.set(fieldToBytes32(identity.commitment), 16);
    const getAccount = vi.fn<ChainReader["getAccount"]>(async () => ({ owner: pk(REGISTRY_PROGRAM_ID), data, lamports: 1n })).mockResolvedValueOnce(null);
    const chain: ChainReader = { getGenesisHash: async () => toBase58(new Uint8Array(32).fill(7)), getSlot: async () => 1_000n, getAccount };
    await expect((await connect(r.fetchFn, chain)).register({ identity, wallet, signMessage: sign }, timing)).rejects.toThrow(/already registered with this identity/);
    expect(r.packets.size).toBe(1);
  });
});
