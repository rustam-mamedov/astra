import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EnvelopeError, EnvKeyProvider, masterKeyId, SecretBox } from "./envelope.js";

const k1 = randomBytes(32).toString("base64");
const k2 = randomBytes(32).toString("base64");
const ACC = "0192a3b4-0000-7000-8000-000000000001";
const FIELDS = {
  privateKey: "0x" + "ab".repeat(32),
  relayerApiKey: "relayer-key-1234",
  clobCreds: '{"apiKey":"k","secret":"s","passphrase":"p"}',
};

describe("SecretBox", () => {
  it("round-trips fields and never stores a plaintext", () => {
    const box = new SecretBox(new EnvKeyProvider(k1));
    const blob = box.seal(ACC, FIELDS);
    const text = blob.toString("utf8");
    for (const v of Object.values(FIELDS)) expect(text).not.toContain(v);
    expect(text).not.toContain(k1);
    expect(box.open(ACC, blob)).toEqual(FIELDS);
    const env = JSON.parse(text) as { v: number; keyId: string; fields: Record<string, unknown> };
    expect(env.v).toBe(1);
    expect(env.keyId).toBe(masterKeyId(Buffer.from(k1, "base64")));
    expect(Object.keys(env.fields).sort()).toEqual(["clobCreds", "privateKey", "relayerApiKey"]);
  });

  it("uses a fresh data key and IV per record", () => {
    const box = new SecretBox(new EnvKeyProvider(k1));
    const a = JSON.parse(box.seal(ACC, FIELDS).toString()) as {
      wrappedDek: string;
      fields: { privateKey: { ct: string } };
    };
    const b = JSON.parse(box.seal(ACC, FIELDS).toString()) as typeof a;
    expect(a.wrappedDek).not.toBe(b.wrappedDek);
    expect(a.fields.privateKey.ct).not.toBe(b.fields.privateKey.ct);
  });

  it("binds ciphertexts to the account and the field (AAD)", () => {
    const box = new SecretBox(new EnvKeyProvider(k1));
    const blob = box.seal(ACC, FIELDS);
    expect(() => box.open("0192a3b4-0000-7000-8000-000000000002", blob)).toThrow(EnvelopeError);
    const env = JSON.parse(blob.toString()) as { fields: Record<string, unknown> };
    // Swap two fields: each opens only under its own name.
    const swapped = {
      ...env,
      fields: { ...env.fields, privateKey: env.fields.relayerApiKey, relayerApiKey: env.fields.privateKey },
    };
    expect(() => box.open(ACC, Buffer.from(JSON.stringify(swapped)))).toThrow(EnvelopeError);
  });

  it("rejects tampering and unknown master keys", () => {
    const blob = new SecretBox(new EnvKeyProvider(k1)).seal(ACC, FIELDS);
    const env = JSON.parse(blob.toString()) as { fields: { privateKey: { ct: string } } };
    const ct = Buffer.from(env.fields.privateKey.ct, "base64");
    ct[0] = (ct[0] ?? 0) ^ 1;
    env.fields.privateKey.ct = ct.toString("base64");
    const box = new SecretBox(new EnvKeyProvider(k1));
    expect(() => box.open(ACC, Buffer.from(JSON.stringify(env)))).toThrow(EnvelopeError);
    expect(() => new SecretBox(new EnvKeyProvider(k2)).open(ACC, blob)).toThrow(/not loaded/);
    expect(() => box.open(ACC, Buffer.from("{}"))).toThrow(EnvelopeError);
  });

  it("rotates: reads with the previous key, rewraps the data key under the new one", () => {
    const old = new SecretBox(new EnvKeyProvider(k1));
    const blob = old.seal(ACC, FIELDS);
    const rotating = new SecretBox(new EnvKeyProvider(k2, [k1]));
    expect(rotating.open(ACC, blob)).toEqual(FIELDS);
    const next = rotating.rewrap(ACC, blob);
    expect(rotating.keyIdOf(next)).toBe(rotating.currentKeyId);
    expect(new SecretBox(new EnvKeyProvider(k2)).open(ACC, next)).toEqual(FIELDS);
    // Field ciphertexts are unchanged; only the wrapping moved.
    const a = JSON.parse(blob.toString()) as { fields: unknown };
    const b = JSON.parse(next.toString()) as { fields: unknown };
    expect(b.fields).toEqual(a.fields);
    expect(rotating.rewrap(ACC, next).equals(next)).toBe(true);
  });

  it("does not expose keys through JSON or inspection", () => {
    const p = new EnvKeyProvider(k1);
    expect(JSON.stringify(p)).not.toContain(k1);
    expect(JSON.stringify({ box: new SecretBox(p) })).not.toContain(k1);
  });
});
