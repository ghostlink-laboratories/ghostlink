/**
 * The session keys behind "Give this site a budget". This server makes each
 * key pair; a page only ever sees the public half. The private half trades
 * with a user's money, so it is written to disk encrypted (AES-256-GCM, a key
 * from the environment) and tied to one user: a record copied to another
 * user's file does not open.
 *
 * One file per user, for one `next start` or `next dev` process. A site with
 * several server instances keeps the same records in its database, and its
 * encryption key in a key management service.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex, hexToBytes, pk } from "@ghostlink/common";
import { softwareSession, type SessionSigner } from "@ghostlink/sdk";

/** How long a key waits for the user's approval. */
export const KEY_TTL_MS = 15 * 60_000;
/** Keys kept for one user: the one in use, and any whose opening was sent and not seen to finish. */
const MAX_KEYS = 20;

interface StoredKey {
  key32Hex: string;
  createdAt: number;
  /** Set before the relayer is asked to open the pocket with this key: from then on the key may be live on chain. */
  sent: boolean;
  /** Nonce, tag and the encrypted private key, base64. */
  sealed: string;
}

export class BudgetKeys {
  readonly #secret: Uint8Array;
  constructor(readonly dir: string, secret: Uint8Array) {
    if (secret.length !== 32) throw new Error("the key encryption key must be 32 bytes");
    this.#secret = Uint8Array.from(secret);
  }

  /** Makes a key for this user and returns its public half. A key that was never used to open anything is replaced. */
  create(appId: string, now = Date.now()): Uint8Array {
    const seed = new Uint8Array(randomBytes(32));
    const { key32 } = softwareSession(seed), key32Hex = bytesToHex(key32);
    const kept = this.#read(appId).filter((k) => k.sent).slice(-(MAX_KEYS - 1));
    this.#write(appId, [...kept, { key32Hex, createdAt: now, sent: false, sealed: this.#seal(appId, key32Hex, seed) }]);
    seed.fill(0);
    return key32;
  }

  /** This user's key with that public half, if this server made it and it is still good for an opening. */
  find(appId: string, key32: Uint8Array, now = Date.now()): Uint8Array | undefined {
    const key = this.#read(appId).find((k) => k.key32Hex === bytesToHex(key32));
    return key && (key.sent || key.createdAt + KEY_TTL_MS > now) ? hexToBytes(key.key32Hex) : undefined;
  }

  /** Call before the opening is sent. If the answer is lost, the key is still here when the chain shows it. */
  markSent(appId: string, key32: Uint8Array): void {
    this.#write(appId, this.#read(appId).map((k) => k.key32Hex === bytesToHex(key32) ? { ...k, sent: true } : k));
  }

  /** The signer your bot trades with; undefined when this server does not hold that key. */
  signer(appId: string, key32: Uint8Array): SessionSigner | undefined {
    const key = this.#read(appId).find((k) => k.key32Hex === bytesToHex(key32));
    return key && softwareSession(this.#open(appId, key));
  }

  has(appId: string, key32: Uint8Array): boolean {
    return this.#read(appId).some((k) => k.key32Hex === bytesToHex(key32));
  }

  /** Deletes every key of this user. Nothing on this server can trade from their pocket afterwards. */
  forget(appId: string): void {
    rmSync(this.#file(appId), { force: true });
  }

  #file(appId: string): string {
    // Hex, not base58: some file systems do not tell upper case from lower case.
    return join(/*turbopackIgnore: true*/ this.dir, `${bytesToHex(pk(appId))}.json`);
  }

  #read(appId: string): StoredKey[] {
    let text: string;
    try {
      text = readFileSync(this.#file(appId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return (JSON.parse(text) as { keys: StoredKey[] }).keys;
  }

  #write(appId: string, keys: StoredKey[]): void {
    mkdirSync(/*turbopackIgnore: true*/ this.dir, { recursive: true, mode: 0o700 });
    const file = this.#file(appId), next = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(next, JSON.stringify({ keys }), { mode: 0o600 });
    renameSync(next, file); // a crash leaves the old file or the new one, never half of one
  }

  #aad(appId: string, key32Hex: string): Buffer {
    return Buffer.from(`ghostlink-starter/budget-key/v1|${appId}|${key32Hex}`);
  }

  #seal(appId: string, key32Hex: string, seed: Uint8Array): string {
    const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.#secret, nonce).setAAD(this.#aad(appId, key32Hex));
    const sealed = Buffer.concat([cipher.update(seed), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), sealed]).toString("base64");
  }

  #open(appId: string, key: StoredKey): Uint8Array {
    const bytes = Buffer.from(key.sealed, "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.#secret, bytes.subarray(0, 12), { authTagLength: 16 })
      .setAAD(this.#aad(appId, key.key32Hex)).setAuthTag(bytes.subarray(12, 28));
    return new Uint8Array(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]));
  }
}
