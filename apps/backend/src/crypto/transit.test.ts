import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { TransitCipher } from "./transit.js";

describe("TransitCipher", () => {
  const c = new TransitCipher(randomBytes(32).toString("base64"));

  it("round-trips and binds the AAD", () => {
    const blob = c.encrypt("hello", "id|type");
    expect(c.decrypt(blob, "id|type")).toBe("hello");
    expect(() => c.decrypt(blob, "id|other")).toThrow();
    expect(c.encrypt("hello", "id|type")).not.toBe(blob);
  });

  it("rejects tampering, other keys and short keys", () => {
    const blob = Buffer.from(c.encrypt("hello", "a"), "base64");
    blob[blob.length - 1]! ^= 1;
    expect(() => c.decrypt(blob.toString("base64"), "a")).toThrow();
    expect(() => new TransitCipher(randomBytes(32).toString("base64")).decrypt(c.encrypt("x", "a"), "a")).toThrow();
    expect(() => new TransitCipher(randomBytes(16).toString("base64"))).toThrow(/32 bytes/);
  });

  it("mac is deterministic per key, differs across keys and is not a plain hash", () => {
    const other = new TransitCipher(randomBytes(32).toString("base64"));
    expect(c.mac("payload")).toBe(c.mac("payload"));
    expect(c.mac("payload")).toMatch(/^[0-9a-f]{64}$/);
    expect(c.mac("payload")).not.toBe(c.mac("payload2"));
    expect(other.mac("payload")).not.toBe(c.mac("payload"));
    expect(c.mac("payload")).not.toBe(createHash("sha256").update("payload").digest("hex"));
  });
});
