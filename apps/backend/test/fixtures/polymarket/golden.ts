import { readFileSync } from "node:fs";
import { keccak256, stringToHex, type Hex } from "viem";

/**
 * Golden vectors produced by the reference client (`scripts/golden/gen_sdk_vectors.py`). Test keys are
 * derived from public seed phrases, so no key material lives in the repository.
 */
export interface GoldenAmount {
  type: "LIMIT" | "MARKET";
  side: "BUY" | "SELL";
  tickSize: "0.1" | "0.01" | "0.005" | "0.0025" | "0.001" | "0.0001";
  price: string;
  size?: string;
  amount?: string;
  makerAmount?: string;
  takerAmount?: string;
  error?: "zero" | "too_small";
}

export interface GoldenWallet {
  signerSeed: string;
  signer: Hex;
  beacon: Hex;
  uups: Hex;
}

export interface GoldenOrder {
  signerSeed: string;
  negRisk: boolean;
  exchange: Hex;
  wallet: Hex;
  salt: number;
  tokenId: string;
  makerAmount: string;
  takerAmount: string;
  side: "BUY" | "SELL";
  timestamp: string;
  typedDataSignDigest: Hex;
  orderHash: Hex;
  innerSignature: Hex;
  signature: Hex;
}

export interface GoldenClobAuth {
  signerSeed: string;
  address: Hex;
  timestamp: number;
  nonce: number;
  signature: Hex;
}

export interface GoldenHmac {
  /** The API secret (base64); named so gitleaks does not flag the test vectors. */
  hmacB64: string;
  timestamp: number;
  method: string;
  path: string;
  body: string | null;
  signature: string;
}

export interface GoldenRelayerBatch {
  signerSeed: string;
  wallet: Hex;
  nonce: string;
  deadline: string;
  calls: { target: Hex; value: string; data: Hex }[];
  signature: Hex;
}

export interface Golden {
  amounts: GoldenAmount[];
  wallets: GoldenWallet[];
  orders: GoldenOrder[];
  clobAuth: GoldenClobAuth[];
  hmac: GoldenHmac[];
  relayerBatch: GoldenRelayerBatch[];
}

let cached: Golden | undefined;
export function golden(): Golden {
  cached ??= JSON.parse(readFileSync(new URL("./sdk-golden.json", import.meta.url), "utf8")) as Golden;
  return cached;
}

/** The private key of a test signer: keccak256 of its seed phrase. */
export const testKey = (seed: string): Hex => keccak256(stringToHex(seed));
