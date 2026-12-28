/** The rules around the passkey. The WebAuthn calls are stand-ins here; the SDK tests the calls themselves. */
import { describe, expect, it, vi } from "vitest";
import { PasskeyFactorError, type createPasskeyFactor, type passkeyFactor } from "@ghostlink/sdk";
import { WrongPasskeyError, browserPasskeyIds, passkeyStillAnswers, unlockIdentity, type UnlockParams } from "../lib/passkey";
import { derive, wallet } from "./context";

const answer = new Uint8Array(32).fill(5), id = Uint8Array.of(1, 2, 255);

function setUp(over: Partial<UnlockParams> = {}) {
  const saved = new Map<string, string>();
  const ids = browserPasskeyIds({ getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => { saved.set(k, v); } });
  const create = vi.fn<typeof createPasskeyFactor>(async () => ({ factor: Uint8Array.from(answer), credentialId: id }));
  const read = vi.fn<typeof passkeyFactor>(async () => Uint8Array.from(answer));
  const params: UnlockParams = { wallet, choice: "wallet", registered: null, cluster: "localnet", domain: "id.example.com", ids, passkeys: { create, read }, ...over };
  return { params, ids, create, read, saved };
}

describe("unlocking an identity", () => {
  it("with a new passkey makes a different identity than the wallet alone, and the same one when the passkey is read later", async () => {
    const t = setUp({ choice: "new-passkey" });
    const { identity, factor } = await unlockIdentity(t.params);
    expect(identity.withFactor).toBe(true);
    expect(factor).toEqual(answer);
    expect(identity.commitment).toBe((await derive(answer)).commitment);
    expect(identity.commitment).not.toBe((await derive()).commitment);
    expect(t.create.mock.calls[0]![0]).toEqual({ userName: expect.stringContaining(wallet.address.slice(0, 4)) });
    // Next time, exactly that passkey is asked for. The browser keeps its public ID and nothing else.
    expect(t.ids.load(wallet.address)).toEqual(id);
    expect([...t.saved.values()].join()).not.toContain("05050505");
    const again = await unlockIdentity({ ...t.params, choice: "passkey", registered: identity.commitment });
    expect(t.read).toHaveBeenCalledWith(undefined, id);
    expect(again.identity.commitment).toBe(identity.commitment);
  });

  it("never creates a passkey for a wallet that has registered, nor a second one on the same device", async () => {
    const t = setUp({ choice: "new-passkey", registered: 5n });
    await expect(unlockIdentity(t.params)).rejects.toThrow(/only before that/);
    expect(t.create).not.toHaveBeenCalled();
    t.ids.save(wallet.address, id);
    t.create.mockRejectedValueOnce(new PasskeyFactorError("exists", "raw platform text"));
    await expect(unlockIdentity({ ...t.params, registered: null })).rejects.toThrow(/already has a passkey/);
    expect(t.create.mock.calls[0]![0]).toMatchObject({ excludeCredentialIds: [id] });
  });

  it("refuses an identity the wallet did not register, and says what to try", async () => {
    const plain = await derive(), protectedOne = await derive(answer);
    const t = setUp({ registered: protectedOne.commitment });
    await expect(unlockIdentity(t.params)).rejects.toThrow(/unlock it with the passkey/);
    t.read.mockResolvedValueOnce(new Uint8Array(32).fill(6));
    await expect(unlockIdentity({ ...t.params, choice: "passkey" })).rejects.toThrow(/not the passkey this wallet registered with/);
    await expect(unlockIdentity({ ...t.params, registered: plain.commitment })).resolves.toMatchObject({ factor: null, identity: { withFactor: false } });
  });

  it("forgets a remembered passkey that does not open the registered identity, so the right one can be picked", async () => {
    const wrong = new Uint8Array(32).fill(6), registered = (await derive(answer)).commitment, other = "another wallet";
    const t = setUp({ choice: "passkey", registered });
    t.ids.save(wallet.address, id);
    t.ids.save(other, id);
    // The platform is asked for the remembered one only, so it can never offer the right one.
    t.read.mockImplementation(async (_rpId, credentialId) => Uint8Array.from(credentialId ? wrong : answer));
    await expect(unlockIdentity(t.params)).rejects.toThrow(WrongPasskeyError);
    expect(t.read).toHaveBeenLastCalledWith(undefined, id);
    expect(t.ids.load(wallet.address)).toBeUndefined();
    expect(t.ids.load(other)).toEqual(id);
    await expect(unlockIdentity(t.params)).resolves.toMatchObject({ identity: { commitment: registered }, factor: answer });
    expect(t.read).toHaveBeenLastCalledWith(undefined, undefined);
  });

  it("asks for any passkey when the user wants another one, and refuses that one too when it is wrong", async () => {
    const registered = (await derive(answer)).commitment;
    const t = setUp({ choice: "another-passkey", registered });
    // Not given: the remembered one stays.
    t.ids.save(wallet.address, id);
    t.read.mockRejectedValueOnce(new PasskeyFactorError("not-allowed", "raw platform text"));
    await expect(unlockIdentity(t.params)).rejects.toThrow(/was not used/);
    expect(t.ids.load(wallet.address)).toEqual(id);
    const wrong = new Uint8Array(32).fill(6);
    t.read.mockResolvedValueOnce(wrong);
    await expect(unlockIdentity(t.params)).rejects.toThrow(/Press “Use another passkey”/);
    // Nothing made with the wrong passkey is kept, not even its answer.
    expect(wrong).toEqual(new Uint8Array(32));
    t.ids.save(wallet.address, id);
    await expect(unlockIdentity(t.params)).resolves.toMatchObject({ identity: { commitment: registered } });
    for (const call of t.read.mock.calls) expect(call).toEqual([undefined, undefined]);
    // The check before registering asks for the one just used, not for the remembered one.
    expect(t.ids.load(wallet.address)).toBeUndefined();
  });

  it("asks for the passkey before the wallet, and for neither again when the passkey is not given", async () => {
    const order: string[] = [];
    const slow = { ...wallet, signer: { signMessage: async (m: Uint8Array) => { order.push("wallet"); return wallet.signer.signMessage(m); } } };
    const t = setUp({ wallet: slow, choice: "passkey" });
    t.read.mockImplementation(async () => { order.push("passkey"); return Uint8Array.from(answer); });
    await unlockIdentity(t.params);
    expect(order).toEqual(["passkey", "wallet", "wallet"]);
    order.length = 0;
    for (const [code, text] of [["not-allowed", /was not used/], ["no-prf", /cannot protect an identity/], ["unavailable", /does not offer passkeys/]] as const) {
      t.read.mockRejectedValueOnce(new PasskeyFactorError(code, "raw platform text"));
      await expect(unlockIdentity(t.params)).rejects.toThrow(text);
    }
    expect(order).toEqual([]);
  });

  it("checks before registering that the passkey still gives the same answer", async () => {
    const { ids, read } = setUp();
    ids.save(wallet.address, id);
    await expect(passkeyStillAnswers(wallet.address, answer, ids, read)).resolves.toBe(true);
    read.mockResolvedValueOnce(new Uint8Array(32).fill(6));
    await expect(passkeyStillAnswers(wallet.address, answer, ids, read)).resolves.toBe(false);
    read.mockRejectedValueOnce(new PasskeyFactorError("not-allowed", "raw platform text"));
    await expect(passkeyStillAnswers(wallet.address, answer, ids, read)).rejects.toThrow(/was not used/);
  });

  it("survives storage that is blocked or holds something else", () => {
    const blocked = browserPasskeyIds({ getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } });
    expect(() => blocked.save(wallet.address, id)).not.toThrow();
    expect(() => blocked.forget(wallet.address)).not.toThrow();
    expect(blocked.load(wallet.address)).toBeUndefined();
    for (const junk of ["{", "[]", "null", `{"${wallet.address}":7}`, `{"${wallet.address}":"xyz"}`]) {
      expect(browserPasskeyIds({ getItem: () => junk, setItem: () => undefined }).load(wallet.address), junk).toBeUndefined();
    }
  });
});
