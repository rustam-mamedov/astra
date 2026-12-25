import { randomBytes } from "node:crypto";
import type { Redis } from "ioredis";
import { describe, expect, it } from "vitest";
import { TransitCipher } from "../../crypto/transit.js";
import type { VerifiedAccount } from "../../venues/types.js";
import { VerificationStore } from "./verification-store.js";

function memoryRedis() {
  const m = new Map<string, string>();
  const r = {
    m,
    set: async (k: string, v: string) => {
      m.set(k, v);
      return "OK";
    },
    getdel: async (k: string) => {
      const v = m.get(k) ?? null;
      m.delete(k);
      return v;
    },
  };
  return r;
}

const input = {
  name: "Main",
  platform: "polymarket" as const,
  walletAddress: "0x00000000000000000000000000000000000000Aa",
  privateKey: `0x${"11".repeat(32)}`,
  relayerApiKey: "relayer-key",
};
const verified: VerifiedAccount = {
  walletAddress: "0x00000000000000000000000000000000000000Aa",
  walletType: "DEPOSIT_WALLET",
  signerAddress: "0x00000000000000000000000000000000000000bB",
  clobCreds: { apiKey: "k", secret: "clob-secret-value", passphrase: "clob-passphrase" },
  cash: 12_340_000n,
  positionsValue: 5n,
  approvalsOk: true,
};

describe("VerificationStore", () => {
  const setup = () => {
    const redis = memoryRedis();
    const store = new VerificationStore(
      redis as unknown as Redis,
      new TransitCipher(randomBytes(32).toString("base64")),
    );
    return { redis, store };
  };

  it("encrypts the entry and returns it once for the same credentials (name and case ignored)", async () => {
    const { redis, store } = setup();
    const id = await store.put(input, null, verified);
    const raw = [...redis.m.values()].join();
    for (const secret of ["clob-secret-value", "clob-passphrase", input.privateKey, input.relayerApiKey])
      expect(raw).not.toContain(secret);
    const got = await store.take(
      id,
      { ...input, name: "Other", walletAddress: input.walletAddress.toLowerCase(), relayerApiKey: " relayer-key " },
      null,
    );
    expect(got).toEqual(verified);
    await expect(store.take(id, input, null)).rejects.toMatchObject({ code: "VERIFICATION_EXPIRED" });
  });

  it("refuses other credentials or another account, and burns the entry", async () => {
    const { store } = setup();
    const a = await store.put(input, null, verified);
    await expect(store.take(a, { ...input, relayerApiKey: "other" }, null)).rejects.toMatchObject({
      code: "VERIFICATION_EXPIRED",
      message: "Test the connection again before saving",
    });
    await expect(store.take(a, input, null)).rejects.toMatchObject({ code: "VERIFICATION_EXPIRED" });
    const b = await store.put(input, "acc-1", verified);
    await expect(store.take(b, input, null)).rejects.toMatchObject({ code: "VERIFICATION_EXPIRED" });
    const c = await store.put(input, "acc-1", verified);
    await expect(store.take(c, input, "acc-1")).resolves.toMatchObject({ cash: 12_340_000n });
  });

  it("refuses an entry sealed with another transit key", async () => {
    const { redis, store } = setup();
    const id = await store.put(input, null, verified);
    const other = new VerificationStore(
      redis as unknown as Redis,
      new TransitCipher(randomBytes(32).toString("base64")),
    );
    await expect(other.take(id, input, null)).rejects.toMatchObject({ code: "VERIFICATION_EXPIRED" });
  });
});
