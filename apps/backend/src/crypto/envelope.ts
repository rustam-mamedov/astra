import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Envelope encryption of account secrets at rest:
 * - a random 256-bit data key (DEK) per record, wrapped by the master key (AES-256-GCM, AAD `accountId|dek|keyId`);
 * - every secret field encrypted by the DEK (AES-256-GCM, random 96-bit IV, AAD `accountId|<field>`);
 * - stored as UTF-8 JSON `{ v: 1, keyId, wrappedDek, fields: { <field>: { iv, tag, ct } } }` (base64 parts).
 *
 * `keyId` identifies the master key that wrapped the DEK, so several master keys can be read during a
 * rotation (`scripts/rotate-master-key.ts` rewraps the DEKs; the secrets themselves are not re-encrypted).
 * The AAD binds every ciphertext to its account and field: a blob copied to another row does not open.
 */

export interface KeyProvider {
  /** Id of the key new records are wrapped with. */
  readonly currentKeyId: string;
  /** Key bytes by id, `undefined` when unknown. */
  key(keyId: string): Buffer | undefined;
}

/** Id of a master key: first 16 hex chars of SHA-256 over a domain tag and the key. Not secret. */
export function masterKeyId(key: Buffer): string {
  return createHash("sha256").update("astra/master-key-id/v1\0").update(key).digest("hex").slice(0, 16);
}

function decodeKey(b64: string): Buffer {
  const k = Buffer.from(b64.trim(), "base64");
  if (k.length !== 32) throw new Error("Master key must be 32 bytes, base64");
  return k;
}

/**
 * Master keys from the environment (`ASTRA_MASTER_KEY`, docker secret in prod). `previous` keys are read-only:
 * they open records not yet rewrapped by a rotation.
 */
export class EnvKeyProvider implements KeyProvider {
  readonly currentKeyId: string;
  private readonly keys = new Map<string, Buffer>();

  constructor(current: string, previous: readonly string[] = []) {
    const k = decodeKey(current);
    this.currentKeyId = masterKeyId(k);
    this.keys.set(this.currentKeyId, k);
    for (const p of previous) {
      const pk = decodeKey(p);
      const id = masterKeyId(pk);
      if (!this.keys.has(id)) this.keys.set(id, pk);
    }
  }

  key(keyId: string): Buffer | undefined {
    return this.keys.get(keyId);
  }

  toJSON(): { currentKeyId: string } {
    return { currentKeyId: this.currentKeyId };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `EnvKeyProvider(${this.currentKeyId})`;
  }
}

interface Sealed {
  iv: string;
  tag: string;
  ct: string;
}

interface EnvelopeV1 {
  v: 1;
  keyId: string;
  wrappedDek: string;
  fields: Record<string, Sealed>;
}

export class EnvelopeError extends Error {
  override readonly name = "EnvelopeError";
}

function seal(key: Buffer, plaintext: Buffer, aad: string): Sealed {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ct: ct.toString("base64") };
}

function open(key: Buffer, s: Sealed, aad: string): Buffer {
  const iv = Buffer.from(s.iv, "base64");
  const tag = Buffer.from(s.tag, "base64");
  if (iv.length !== 12 || tag.length !== 16) throw new EnvelopeError("Malformed envelope part");
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(tag);
  try {
    return Buffer.concat([d.update(Buffer.from(s.ct, "base64")), d.final()]);
  } catch {
    throw new EnvelopeError("Envelope authentication failed");
  }
}

const packWrapped = (s: Sealed) =>
  Buffer.concat([Buffer.from(s.iv, "base64"), Buffer.from(s.tag, "base64"), Buffer.from(s.ct, "base64")]).toString(
    "base64",
  );

function unpackWrapped(b64: string): Sealed {
  const b = Buffer.from(b64, "base64");
  if (b.length !== 12 + 16 + 32) throw new EnvelopeError("Malformed wrapped data key");
  return {
    iv: b.subarray(0, 12).toString("base64"),
    tag: b.subarray(12, 28).toString("base64"),
    ct: b.subarray(28).toString("base64"),
  };
}

const dekAad = (accountId: string, keyId: string) => `${accountId}|dek|${keyId}`;
const fieldAad = (accountId: string, field: string) => `${accountId}|${field}`;

function parseEnvelope(blob: Uint8Array): EnvelopeV1 {
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(blob).toString("utf8"));
  } catch {
    throw new EnvelopeError("Envelope is not JSON");
  }
  const e = v as Partial<EnvelopeV1> | null;
  if (
    !e ||
    e.v !== 1 ||
    typeof e.keyId !== "string" ||
    typeof e.wrappedDek !== "string" ||
    typeof e.fields !== "object" ||
    !e.fields
  ) {
    throw new EnvelopeError("Unsupported envelope");
  }
  return e as EnvelopeV1;
}

export class SecretBox {
  constructor(private readonly keys: KeyProvider) {}

  get currentKeyId(): string {
    return this.keys.currentKeyId;
  }

  /** Encrypts `fields` of one account under a fresh data key. */
  seal(accountId: string, fields: Readonly<Record<string, string>>): Buffer {
    const keyId = this.keys.currentKeyId;
    const master = this.keys.key(keyId);
    if (!master) throw new EnvelopeError("Current master key is not loaded");
    const dek = randomBytes(32);
    try {
      const env: EnvelopeV1 = {
        v: 1,
        keyId,
        wrappedDek: packWrapped(seal(master, dek, dekAad(accountId, keyId))),
        fields: {},
      };
      for (const [name, value] of Object.entries(fields))
        env.fields[name] = seal(dek, Buffer.from(value, "utf8"), fieldAad(accountId, name));
      return Buffer.from(JSON.stringify(env), "utf8");
    } finally {
      dek.fill(0);
    }
  }

  /** Decrypts every field. Throws `EnvelopeError` on a wrong account, tampering or an unknown master key. */
  open(accountId: string, blob: Uint8Array): Record<string, string> {
    const env = parseEnvelope(blob);
    const dek = this.unwrap(accountId, env);
    try {
      const out: Record<string, string> = {};
      for (const [name, s] of Object.entries(env.fields))
        out[name] = open(dek, s, fieldAad(accountId, name)).toString("utf8");
      return out;
    } finally {
      dek.fill(0);
    }
  }

  /** Master key id a record is wrapped with. */
  keyIdOf(blob: Uint8Array): string {
    return parseEnvelope(blob).keyId;
  }

  /** Re-wraps the data key with the current master key (rotation); the field ciphertexts are unchanged. */
  rewrap(accountId: string, blob: Uint8Array): Buffer {
    const env = parseEnvelope(blob);
    const keyId = this.keys.currentKeyId;
    if (env.keyId === keyId) return Buffer.from(blob);
    const master = this.keys.key(keyId);
    if (!master) throw new EnvelopeError("Current master key is not loaded");
    const dek = this.unwrap(accountId, env);
    try {
      // Every field must still open with this DEK before the old wrapping is dropped.
      for (const [name, s] of Object.entries(env.fields)) open(dek, s, fieldAad(accountId, name)).fill(0);
      const next: EnvelopeV1 = { ...env, keyId, wrappedDek: packWrapped(seal(master, dek, dekAad(accountId, keyId))) };
      return Buffer.from(JSON.stringify(next), "utf8");
    } finally {
      dek.fill(0);
    }
  }

  private unwrap(accountId: string, env: EnvelopeV1): Buffer {
    const master = this.keys.key(env.keyId);
    if (!master) throw new EnvelopeError(`Master key ${env.keyId} is not loaded`);
    const dek = open(master, unpackWrapped(env.wrappedDek), dekAad(accountId, env.keyId));
    if (dek.length !== 32) throw new EnvelopeError("Malformed data key");
    return dek;
  }
}
