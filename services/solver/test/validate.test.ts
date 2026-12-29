/** Intent validation against the shared fixtures. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { createHash } from "node:crypto";
import bs58 from "bs58";
import { bytesToHex, hexToBytes, type IntentRequest } from "@ghostlink/common";
import { validateIntent } from "../src/validate.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const vectors = JSON.parse(
  readFileSync(join(root, "packages/common/fixtures/vectors.json"), "utf8"),
);

function fixtureRequest(): IntentRequest {
  const f = vectors.intent.fields;
  const seed = hexToBytes(vectors.identity.sessionSeed);
  const hash = hexToBytes(vectors.intent.hash);
  const signature = ed25519.sign(hash, seed);
  return {
    pocket: bs58.encode(hexToBytes(f.pocket)),
    nonce: f.nonce,
    inMint: bs58.encode(hexToBytes(f.inMint)),
    inMax: f.inMax,
    outMint: bs58.encode(hexToBytes(f.outMint)),
    outMin: f.outMin,
    deadlineSlot: f.deadlineSlot,
    policyHashHex: f.policyHash,
    sessionKind: 0,
    signatureHex: bytesToHex(signature),
    sessionKeyHex: vectors.identity.sessionPubkey,
  };
}

const passkey = new Uint8Array(32).fill(4);

/** The fixture intent, signed the way a browser's passkey signs it. */
function passkeyRequest(options: { flags?: number; challenge?: string; type?: string; lowS?: boolean } = {}): IntentRequest {
  const authenticatorData = new Uint8Array(37).fill(3);
  authenticatorData[32] = options.flags ?? 0x05;
  const challenge = options.challenge ?? Buffer.from(vectors.intent.hash, "hex").toString("base64url");
  const clientDataJsonUtf8 = JSON.stringify({ type: options.type ?? "webauthn.get", challenge, origin: "https://app.test" });
  const message = new Uint8Array([...authenticatorData, ...createHash("sha256").update(clientDataJsonUtf8).digest()]);
  // An authenticator signs SHA-256(message). Half of all signatures have a high S.
  const digest = createHash("sha256").update(message).digest();
  const low = p256.Signature.fromBytes(p256.sign(digest, passkey, { prehash: false, lowS: true }));
  const signature = options.lowS === false ? new p256.Signature(low.r, p256.Point.Fn.ORDER - low.s) : low;
  return {
    ...fixtureRequest(), sessionKind: 1, signatureHex: bytesToHex(signature.toBytes()),
    sessionKeyHex: bytesToHex(p256.getPublicKey(passkey, true)),
    webauthn: { authenticatorDataHex: bytesToHex(authenticatorData), clientDataJsonUtf8 },
  };
}

describe("validateIntent with a passkey", () => {
  it("accepts an assertion over the intent", () => {
    const v = validateIntent(passkeyRequest());
    expect(v.sessionKind).toBe(1);
    expect(bytesToHex(v.hash)).toBe(vectors.intent.hash);
  });

  it("refuses a high S, which the chain would refuse after the fee is spent", () => {
    expect(() => validateIntent(passkeyRequest({ lowS: false }))).toThrow(/does not verify/);
  });

  it("refuses another key, another signature and data changed after signing", () => {
    const good = passkeyRequest();
    const other = bytesToHex(p256.getPublicKey(new Uint8Array(32).fill(5), true));
    expect(() => validateIntent({ ...good, sessionKeyHex: other })).toThrow(/does not verify/);
    expect(() => validateIntent({ ...good, signatureHex: passkeyRequest({ type: "webauthn.get", flags: 0x1d }).signatureHex })).toThrow(/does not verify/);
    const webauthn = { ...good.webauthn!, clientDataJsonUtf8: good.webauthn!.clientDataJsonUtf8.replace("app.test", "app.evil") };
    expect(() => validateIntent({ ...good, webauthn })).toThrow(/does not verify/);
  });

  it("refuses an assertion for another intent, another ceremony, or without the user present and verified", () => {
    expect(() => validateIntent(passkeyRequest({ challenge: Buffer.alloc(32).toString("base64url") }))).toThrow(/challenge does not match/);
    expect(() => validateIntent(passkeyRequest({ type: "webauthn.create" }))).toThrow(/not a webauthn.get/);
    for (const flags of [0x00, 0x01, 0x04]) expect(() => validateIntent(passkeyRequest({ flags }))).toThrow(/user-presence and user-verification/);
  });
});

describe("validateIntent", () => {
  it("accepts a correctly signed fixture intent", () => {
    const v = validateIntent(fixtureRequest());
    expect(bytesToHex(v.hash)).toBe(vectors.intent.hash);
    expect(v.intent.nonce.toString()).toBe(vectors.intent.fields.nonce);
  });

  it("rejects a signature by another key", () => {
    const req = fixtureRequest();
    const other = new Uint8Array(32).fill(5);
    req.signatureHex = bytesToHex(ed25519.sign(hexToBytes(vectors.intent.hash), other));
    expect(() => validateIntent(req)).toThrow(/does not verify/);
  });

  it("rejects tampered intent fields", () => {
    const req = fixtureRequest();
    req.outMin = "1";
    expect(() => validateIntent(req)).toThrow(/does not verify/);
  });

  it("refuses a token bought with itself", () => {
    const req = fixtureRequest();
    expect(() => validateIntent({ ...req, outMint: req.inMint })).toThrow("inMint and outMint must differ");
  });

  it("refuses an over-long address in any field without decoding it", () => {
    // Base58 decoding is quadratic: this is what decoding the same text once costs on this machine.
    const long = "z".repeat(40_000), started = performance.now();
    bs58.decode(long);
    const decoding = performance.now() - started;
    for (const field of ["pocket", "inMint", "outMint"] as const) {
      const checked = performance.now();
      expect(() => validateIntent({ ...fixtureRequest(), [field]: long })).toThrow(`${field} must be a base58 32-byte address`);
      expect(performance.now() - checked).toBeLessThan(decoding / 2);
      for (const value of [undefined, 7, "", "0OIl", bs58.encode(new Uint8Array(31).fill(9))]) {
        expect(() => validateIntent({ ...fixtureRequest(), [field]: value } as IntentRequest)).toThrow(`${field} must be a base58 32-byte address`);
      }
    }
  }, 60_000);

  it("refuses ambiguous numeric wire values and unknown session kinds", () => {
    for (const nonce of [7, "07", "7.0", "0x07", "-1", "1".repeat(100)]) {
      expect(() => validateIntent({ ...fixtureRequest(), nonce } as IntentRequest)).toThrow(/decimal string/);
    }
    expect(() => validateIntent({ ...fixtureRequest(), sessionKind: 2 } as unknown as IntentRequest)).toThrow(/sessionKind/);
  });
});
