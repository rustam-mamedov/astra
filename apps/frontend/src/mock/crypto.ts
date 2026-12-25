import { mulberry32 } from "./rng";

/** cyrb53-style 32-bit string hash (deterministic, not cryptographic). */
export function hashString(input: string): number {
  let h1 = 0xdeadbeef ^ input.length;
  let h2 = 0x41c6ce57 ^ input.length;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h1 ^ h2) >>> 0;
}

function hexFrom(seed: number, length: number): string {
  const gen = mulberry32(seed);
  let s = "";
  for (let i = 0; i < length; i++) s += Math.floor(gen() * 16).toString(16);
  return s;
}

/** Deterministic fake EVM address "derived" from a private key (demo only — no real crypto). */
export function fakeSignerAddress(privateKey: string): string {
  const normalized = privateKey.trim().toLowerCase().replace(/^0x/, "");
  return `0x${hexFrom(hashString(`signer:${normalized}`), 40)}`;
}

/** Deterministic fake wallet address for a given label. */
export function fakeAddress(label: string): string {
  return `0x${hexFrom(hashString(`addr:${label}`), 40)}`;
}

/** Masks a secret the way the UI shows stored credentials: `••••a3f9`. */
export function maskSecret(secret: string): string {
  const s = secret.trim();
  return `••••${s.slice(-4).toLowerCase()}`;
}
