import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";

/**
 * AES-256-GCM with the transit key `COMMAND_TRANSIT_KEY`: protects secrets inside commands while
 * they sit in the Redis stream. Not the storage master key. Output: base64(`v1` | iv(12) | tag(16) | ct).
 */
const VERSION = Buffer.from([1]);

export class TransitCipher {
  private readonly key: Buffer;
  /** Separate subkey for `mac` (HKDF), so the encryption key is never used for anything else. */
  private readonly macKey: Buffer;

  constructor(keyBase64: string) {
    this.key = Buffer.from(keyBase64, "base64");
    if (this.key.length !== 32) throw new Error("Transit key must be 32 bytes");
    this.macKey = Buffer.from(hkdfSync("sha256", this.key, Buffer.alloc(0), "astra/command-fingerprint/v1", 32));
  }

  /**
   * Keyed fingerprint (HMAC-SHA256, hex). Used for command payloads that may carry secrets: a plain hash of a
   * payload stored in Redis would be a verifiable digest of the secret.
   */
  mac(data: string): string {
    return createHmac("sha256", this.macKey).update(data, "utf8").digest("hex");
  }

  encrypt(plaintext: string, aad: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(Buffer.from(aad, "utf8"));
    const ct = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
    return Buffer.concat([VERSION, iv, c.getAuthTag(), ct]).toString("base64");
  }

  decrypt(blob: string, aad: string): string {
    const buf = Buffer.from(blob, "base64");
    if (buf.length < 29 || buf[0] !== 1) throw new Error("Unsupported transit envelope");
    const d = createDecipheriv("aes-256-gcm", this.key, buf.subarray(1, 13));
    d.setAAD(Buffer.from(aad, "utf8"));
    d.setAuthTag(buf.subarray(13, 29));
    return Buffer.concat([d.update(buf.subarray(29)), d.final()]).toString("utf8");
  }
}
