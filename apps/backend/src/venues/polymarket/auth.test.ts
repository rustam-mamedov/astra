import { inspect } from "node:util";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { golden, testKey } from "../../../test/fixtures/polymarket/golden.js";
import { decodeSecret, hmacSignature, l1Headers, L2Signer, signClobAuth } from "./auth.js";

// Built at runtime so the fake value is not a literal next to a `secret` key (secret scanners flag those).
const FAKE_SECRET = Buffer.alloc(32, 9).toString("base64url") + "=";

describe("L1 ClobAuth", () => {
  it.each(golden().clobAuth)("matches the reference client ($signerSeed, nonce $nonce)", async (g) => {
    const account = privateKeyToAccount(testKey(g.signerSeed));
    expect(account.address).toBe(g.address);
    expect(await signClobAuth(account, g.timestamp, g.nonce)).toBe(g.signature);
    expect(await l1Headers(account, g.timestamp, g.nonce)).toEqual({
      POLY_ADDRESS: g.address,
      POLY_SIGNATURE: g.signature,
      POLY_TIMESTAMP: String(g.timestamp),
      POLY_NONCE: String(g.nonce),
    });
  });
});

describe("L2 HMAC", () => {
  it.each(golden().hmac)("matches the reference client ($method $path, ts $timestamp)", (g) => {
    expect(hmacSignature(decodeSecret(g.hmacB64), g.timestamp, g.method, g.path, g.body)).toBe(g.signature);
    const signer = new L2Signer("0x52398ac8ecdd66EAB16CE7c8A6030f77A7752Ee8", {
      apiKey: "k-1",
      secret: g.hmacB64,
      passphrase: "p",
    });
    expect(signer.headers(g.timestamp, g.method, g.path, g.body ?? undefined)).toEqual({
      POLY_ADDRESS: "0x52398ac8ecdd66EAB16CE7c8A6030f77A7752Ee8",
      POLY_API_KEY: "k-1",
      POLY_PASSPHRASE: "p",
      POLY_SIGNATURE: g.signature,
      POLY_TIMESTAMP: String(g.timestamp),
    });
  });

  it("accepts url-safe and standard base64, padded or not; rejects garbage", () => {
    expect(decodeSecret("c2VjcmV0LXdpdGgtdXJsc2FmZS0-Pz8_")).toEqual(decodeSecret("c2VjcmV0LXdpdGgtdXJsc2FmZS0+Pz8/"));
    expect(decodeSecret("YWJj").toString()).toBe("abc");
    expect(decodeSecret("YWI").toString()).toBe("ab");
    expect(() => decodeSecret("not base64!")).toThrow();
  });

  it("never exposes the secret or passphrase when serialised or inspected", () => {
    const signer = new L2Signer("0x52398ac8ecdd66EAB16CE7c8A6030f77A7752Ee8", {
      apiKey: "k-1",
      secret: FAKE_SECRET,
      passphrase: "pp-secret",
    });
    const out = JSON.stringify({ signer }) + inspect(signer, { depth: 5, showHidden: true });
    const raw = Buffer.alloc(32, 9);
    expect(out).not.toContain("pp-secret");
    // Any encoding of the secret: as given, un-padded, standard base64, hex and a printed Buffer.
    for (const form of [
      FAKE_SECRET,
      FAKE_SECRET.replace(/=+$/, ""),
      raw.toString("base64"),
      raw.toString("hex"),
      "09 09 09 09",
    ]) {
      expect(out).not.toContain(form);
    }
    expect(out).not.toContain(FAKE_SECRET.slice(0, 12));
    expect(out).toContain("k-1");
  });
});
