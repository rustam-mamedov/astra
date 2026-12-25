import { privateKeyToAddress } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { golden, testKey } from "../../../test/fixtures/polymarket/golden.js";
import { classifyDepositWallet, deriveDepositWallet } from "./wallet.js";

describe("deposit wallet derivation", () => {
  const wallets = golden().wallets;
  it.each(wallets)("matches the reference client for $signerSeed", (w) => {
    expect(privateKeyToAddress(testKey(w.signerSeed))).toBe(w.signer);
    expect(deriveDepositWallet(w.signer, "beacon")).toBe(w.beacon);
    expect(deriveDepositWallet(w.signer, "uups")).toBe(w.uups);
    expect(deriveDepositWallet(w.signer.toLowerCase() as `0x${string}`, "beacon")).toBe(w.beacon);
  });

  it("classifies a wallet against its signer", () => {
    const [a, b] = wallets as [(typeof wallets)[0], (typeof wallets)[0]];
    expect(classifyDepositWallet(a.signer, a.beacon)).toBe("beacon");
    expect(classifyDepositWallet(a.signer, a.uups.toLowerCase() as `0x${string}`)).toBe("uups");
    expect(classifyDepositWallet(a.signer, b.beacon)).toBeNull();
    expect(classifyDepositWallet(a.signer, a.signer)).toBeNull();
  });
});
