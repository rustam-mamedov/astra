import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak256, recoverAddress, toHex, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { SignerKeys } from "./sig-verify.js";

const bytes = (h: Hex) => Uint8Array.from(Buffer.from(h.slice(2), "hex"));
const hashOf = (i: number) => keccak256(toHex(`order ${i}`));

/** The verdict of the previous check: `recoverAddress` equals the expected signer (a throw = invalid). */
async function reference(hash: Hex, sig: Uint8Array, expected: string): Promise<boolean> {
  try {
    return (await recoverAddress({ hash, signature: toHex(sig) })) === expected;
  } catch {
    return false;
  }
}

async function verdict(k: SignerKeys, hash: Hex, sig: Uint8Array, expected: `0x${string}`): Promise<boolean> {
  try {
    return await k.recoversTo(hash, sig, expected);
  } catch {
    return false;
  }
}

describe("SignerKeys", () => {
  it("agrees with recoverAddress: valid, tampered, other signer, v variants, r/s out of range", async () => {
    const a = privateKeyToAccount(generatePrivateKey());
    const b = privateKeyToAccount(generatePrivateKey());
    const k = new SignerKeys();
    const N = secp256k1.CURVE.n;
    const cases: [Hex, Uint8Array, `0x${string}`][] = [];
    for (let i = 0; i < 40; i++) {
      const hash = hashOf(i);
      const sig = bytes(await a.sign({ hash }));
      cases.push([hash, sig, a.address]); // valid (the first one warms the key)
      cases.push([hashOf(i + 1000), sig, a.address]); // another hash
      cases.push([hash, sig, b.address]); // another signer
      const flip = sig.slice();
      flip[64] = flip[64] === 27 ? 28 : 27; // the other parity
      cases.push([hash, flip, a.address]);
      const v01 = sig.slice();
      v01[64] = sig[64]! - 27; // v as 0/1
      cases.push([hash, v01, a.address]);
      const s = sig.slice();
      s[40] = s[40]! ^ 1; // a bit of s
      cases.push([hash, s, a.address]);
      const r = sig.slice();
      r[5] = r[5]! ^ 1; // a bit of r
      cases.push([hash, r, a.address]);
    }
    const big = (x: bigint) => Uint8Array.from(Buffer.from(x.toString(16).padStart(64, "0"), "hex"));
    const valid = bytes(await a.sign({ hash: hashOf(0) }));
    for (const [rr, ss] of [
      [0n, 1n],
      [1n, 0n],
      [N, 1n],
      [1n, N],
      [N + 1n, 5n],
    ] as const) {
      const sig = new Uint8Array(65);
      sig.set(big(rr), 0);
      sig.set(big(ss), 32);
      sig[64] = 27;
      cases.push([hashOf(0), sig, a.address]);
    }
    const hi = valid.slice(); // high-s twin: (r, n − s, other parity) recovers the same key
    hi.set(big(N - BigInt(toHex(valid.subarray(32, 64)))), 32);
    hi[64] = valid[64] === 27 ? 28 : 27;
    cases.push([hashOf(0), hi, a.address]);

    let valids = 0;
    for (const [hash, sig, who] of cases) {
      const want = await reference(hash, sig, who);
      if (want) valids++;
      expect(await verdict(k, hash, sig, who)).toBe(want);
    }
    expect(valids).toBeGreaterThanOrEqual(40);
  });
});
