import { createHmac, type KeyObject, createSecretKey } from "node:crypto";
import type { PrivateKeyAccount } from "viem/accounts";
import type { Address, ClobCredentials, Hex } from "../types.js";
import { CHAIN_ID, CLOB_AUTH_DOMAIN_NAME, CLOB_AUTH_DOMAIN_VERSION, CLOB_AUTH_MESSAGE } from "./constants.js";

/**
 * CLOB authentication.
 * - L1: EIP-712 `ClobAuth` signed by the owner EOA → `POLY_ADDRESS/SIGNATURE/TIMESTAMP/NONCE`; used only
 *   to create / derive the API key.
 * - L2: HMAC-SHA256 over `timestamp + METHOD + path (+ body)` with the url-safe base64 secret →
 *   `POLY_ADDRESS/API_KEY/PASSPHRASE/SIGNATURE/TIMESTAMP`. `path` has no query string; `body` is the exact
 *   bytes sent. `POLY_ADDRESS` is the signer EOA, not the deposit wallet.
 */

export type L1Headers = Record<"POLY_ADDRESS" | "POLY_SIGNATURE" | "POLY_TIMESTAMP" | "POLY_NONCE", string>;
export type L2Headers = Record<
  "POLY_ADDRESS" | "POLY_API_KEY" | "POLY_PASSPHRASE" | "POLY_SIGNATURE" | "POLY_TIMESTAMP",
  string
>;

export const CLOB_AUTH_TYPES = {
  ClobAuth: [
    { name: "address", type: "address" },
    { name: "timestamp", type: "string" },
    { name: "nonce", type: "uint256" },
    { name: "message", type: "string" },
  ],
} as const;

export async function signClobAuth(
  account: PrivateKeyAccount,
  timestampSec: number,
  nonce = 0,
  chainId = CHAIN_ID,
): Promise<Hex> {
  return account.signTypedData({
    domain: { name: CLOB_AUTH_DOMAIN_NAME, version: CLOB_AUTH_DOMAIN_VERSION, chainId },
    types: CLOB_AUTH_TYPES,
    primaryType: "ClobAuth",
    message: {
      address: account.address,
      timestamp: String(timestampSec),
      nonce: BigInt(nonce),
      message: CLOB_AUTH_MESSAGE,
    },
  });
}

export async function l1Headers(
  account: PrivateKeyAccount,
  timestampSec: number,
  nonce = 0,
  chainId = CHAIN_ID,
): Promise<L1Headers> {
  return {
    POLY_ADDRESS: account.address,
    POLY_SIGNATURE: await signClobAuth(account, timestampSec, nonce, chainId),
    POLY_TIMESTAMP: String(timestampSec),
    POLY_NONCE: String(nonce),
  };
}

/** Url-safe (or standard) base64, padding optional — what the venue issues as `secret`. */
export function decodeSecret(secret: string): Buffer {
  const std = secret.replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(std)) throw new TypeError("API secret is not base64");
  return Buffer.from(std, "base64");
}

/** Url-safe base64 with padding (the reference client's `urlsafe_b64encode`). */
const urlsafe = (b: Buffer): string => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_");

export function hmacSignature(
  key: KeyObject | Buffer,
  timestampSec: number,
  method: string,
  path: string,
  body?: string | null,
): string {
  const h = createHmac("sha256", key);
  h.update(`${timestampSec}${method}${path}`);
  if (body !== undefined && body !== null) h.update(body);
  return urlsafe(h.digest());
}

/**
 * L2 signer of one API key. The decoded secret is kept as a `KeyObject` (not a string) and never
 * serialised; `toJSON` / inspection show only the key id.
 */
export class L2Signer {
  private readonly key: KeyObject;
  readonly apiKey: string;
  private readonly passphrase: string;

  constructor(
    readonly address: Address,
    creds: ClobCredentials,
  ) {
    this.key = createSecretKey(decodeSecret(creds.secret));
    this.apiKey = creds.apiKey;
    this.passphrase = creds.passphrase;
  }

  headers(timestampSec: number, method: string, path: string, body?: string | null): L2Headers {
    return {
      POLY_ADDRESS: this.address,
      POLY_API_KEY: this.apiKey,
      POLY_PASSPHRASE: this.passphrase,
      POLY_SIGNATURE: hmacSignature(this.key, timestampSec, method, path, body),
      POLY_TIMESTAMP: String(timestampSec),
    };
  }

  toJSON(): { apiKey: string } {
    return { apiKey: this.apiKey };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `L2Signer(${this.apiKey})`;
  }
}
