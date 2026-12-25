import type { TransitCipher } from "../crypto/transit.js";

/**
 * Keyed fingerprint of `type + payload` (key order independent) used to detect idempotency-key reuse, on both
 * sides of the bus. Keyed (HMAC with a transit subkey), because payloads may carry secrets: a plain hash kept in
 * memory or Redis would be a verifiable digest of the secret.
 */
export function commandFingerprint(cipher: TransitCipher, type: string, payload: unknown): string {
  return cipher.mac(`${type}\0${stableStringify(payload)}`);
}

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${stableStringify(x)}`).join(",")}}`;
}
