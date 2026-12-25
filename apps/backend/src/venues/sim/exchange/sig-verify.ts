import { secp256k1 } from "@noble/curves/secp256k1";
import { getAddress, recoverPublicKey, type Hex } from "viem";
import { publicKeyToAddress } from "viem/accounts";
import type { Address } from "../../types.js";

type Point = InstanceType<typeof secp256k1.ProjectivePoint>;

const N = secp256k1.CURVE.n;
const modN = (a: bigint): bigint => {
  const r = a % N;
  return r < 0n ? r + N : r;
};
/** Inverse mod the (prime) group order, extended Euclid. */
function invN(a: bigint): bigint {
  let [t0, t1, r0, r1] = [0n, 1n, N, modN(a)];
  while (r1 !== 0n) {
    const q = r0 / r1;
    [t0, t1] = [t1, t0 - q * t1];
    [r0, r1] = [r1, r0 - q * r1];
  }
  return modN(t0);
}

/**
 * Checks that a 65-byte `r‖s‖v` signature of `hash` recovers to `expected` (as viem's `recoverAddress` would), in a
 * third of the time (signature recovery was the paper worker's second-largest CPU cost). A signer's
 * public key is recovered once and kept with an 8-bit precomputed window; later signatures of that signer are checked
 * by `R′ = (h·G + r·Q) / s`: they recover to `Q` exactly when `R′` is the point `(r, parity v)` — the same verdict as a
 * recovery. Anything outside that fast path (unknown signer, `v` not 27/28, `r` or `s` out of range) goes through
 * the recovery.
 */
export class SignerKeys {
  private readonly keys = new Map<string, Point>();

  // A key with its precomputed window is ~340 KB: 256 signers ≈ 90 MB at most (the paper accounts in play).
  constructor(private readonly max = 256) {}

  async recoversTo(hash: Hex, sig: Uint8Array, expected: Address): Promise<boolean> {
    const q = this.keys.get(expected);
    const v = sig[64]!;
    if (q && (v === 27 || v === 28)) {
      const r = bytesToBig(sig, 0);
      const s = bytesToBig(sig, 32);
      if (r > 0n && r < N && s > 0n && s < N) {
        const w = invN(s);
        const R = secp256k1.ProjectivePoint.BASE.multiply(modN(BigInt(hash) * w)).add(q.multiply(modN(r * w)));
        if (R.equals(secp256k1.ProjectivePoint.ZERO)) return false;
        const a = R.toAffine();
        return a.x === r && Number(a.y & 1n) === v - 27;
      }
    }
    const pub = await recoverPublicKey({ hash, signature: `0x${Buffer.from(sig).toString("hex")}` });
    const ok = getAddress(publicKeyToAddress(pub)) === expected;
    if (ok && !q) this.remember(expected, pub);
    return ok;
  }

  private remember(address: Address, pub: Hex): void {
    if (this.keys.size >= this.max) this.keys.delete(this.keys.keys().next().value!);
    const p = secp256k1.ProjectivePoint.fromHex(pub.slice(2));
    p._setWindowSize(8);
    this.keys.set(address, p);
  }
}

function bytesToBig(b: Uint8Array, at: number): bigint {
  return BigInt(`0x${Buffer.from(b.subarray(at, at + 32)).toString("hex")}`);
}
