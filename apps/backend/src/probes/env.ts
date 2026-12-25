import { inspect } from "node:util";
import { getAddress, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { z } from "zod";
import { isAllowedUrl } from "../common/url.js";
import { OrderSigner } from "../venues/polymarket/order-signing.js";
import { RelayerClient } from "../venues/polymarket/relayer.js";
import { depositWalletCandidates, type DepositWalletKind } from "../venues/polymarket/wallet.js";
import type { HttpTransport } from "../venues/transport.js";
import type { AccountSecrets, Address } from "../venues/types.js";

/**
 * Probe credentials and endpoints, read from environment variables only (never from flags, which show up in
 * the process list). The private key lives only inside the viem account / `OrderSigner`; this object never
 * serialises or prints a secret.
 */

export interface ProbeEndpoints {
  clob: string;
  gamma: string;
  data: string;
  relayer: string;
  /** Market WS URL (`…/ws/market`). */
  ws: string;
  /** Origin of `/api/geoblock`. */
  geoblock: string;
}

/** Polygon RPC of the live smoke when `POLYGON_RPC_URLS` is not set (public endpoints, no key needed). */
export const DEFAULT_RPC_URLS = ["https://polygon-bor-rpc.publicnode.com", "https://polygon.drpc.org"];

/** `POLYGON_RPC_URLS` (comma-separated) or the defaults; https only (http / ws on loopback). */
export function resolveRpcUrls(env: NodeJS.ProcessEnv): string[] {
  const list = (env.POLYGON_RPC_URLS ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  for (const u of list)
    if (!isAllowedUrl(u, ["https:", "wss:"], ["http:", "ws:"]))
      throw new ProbeEnvError("Invalid POLYGON_RPC_URLS entry");
  return list.length ? list : DEFAULT_RPC_URLS;
}

export const DEFAULT_ENDPOINTS: ProbeEndpoints = {
  clob: "https://clob.polymarket.com",
  gamma: "https://gamma-api.polymarket.com",
  data: "https://data-api.polymarket.com",
  relayer: "https://relayer-v2.polymarket.com",
  ws: "wss://ws-subscriptions-clob.polymarket.com/ws/market",
  geoblock: "https://polymarket.com",
};

/** Env names match `config/env.ts` so one override works for the app and the probes. */
const ENDPOINT_ENV: Record<keyof ProbeEndpoints, string> = {
  clob: "POLYMARKET_CLOB_URL",
  gamma: "POLYMARKET_GAMMA_URL",
  data: "POLYMARKET_DATA_URL",
  relayer: "POLYMARKET_RELAYER_URL",
  ws: "POLYMARKET_WS_MARKET_URL",
  geoblock: "POLYMARKET_GEOBLOCK_URL",
};

const httpUrl = z
  .string()
  .refine((v) => isAllowedUrl(v, ["https:"], ["http:"]), "Must be an https: URL (http: only on loopback)");
const wsUrl = z.string().refine((v) => isAllowedUrl(v, ["wss:"], ["ws:"]), "Must be a wss: URL (ws: only on loopback)");

/** Defaults ← env ← flags (`--clob-url` …). */
export function resolveEndpoints(
  env: NodeJS.ProcessEnv,
  flags: Partial<Record<keyof ProbeEndpoints, string | undefined>> = {},
): ProbeEndpoints {
  const out = { ...DEFAULT_ENDPOINTS };
  for (const k of Object.keys(out) as (keyof ProbeEndpoints)[]) {
    const v = flags[k] ?? env[ENDPOINT_ENV[k]];
    if (v === undefined || v === "") continue;
    const ok = (k === "ws" ? wsUrl : httpUrl).safeParse(v);
    if (!ok.success) throw new ProbeEnvError(`Invalid ${k} endpoint URL`);
    out[k] = v.replace(/\/+$/, "");
  }
  return out;
}

export class ProbeEnvError extends Error {
  override readonly name = "ProbeEnvError";
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const schema = z.object({
  POLYMARKET_SIGNER_ADDRESS: z.string().regex(ADDRESS),
  POLYMARKET_SIGNER_PRIVATE_KEY: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/),
  POLYMARKET_RELAYER_API_KEY: z.string().min(8),
  POLYMARKET_RELAYER_API_KEY_ADDRESS: z.string().regex(ADDRESS),
});

export const PROBE_ENV_KEYS = Object.keys(schema.shape) as (keyof z.infer<typeof schema>)[];

/**
 * The probe account. Secrets sit in `#private` fields; `toJSON` / `inspect` show the addresses only.
 */
export class ProbeCredentials {
  readonly signerAddress: Address;
  readonly relayerApiKeyAddress: Address;
  readonly account: PrivateKeyAccount;
  readonly #privateKey: Hex;
  readonly #relayerApiKey: string;

  constructor(privateKey: Hex, signerAddress: Address, relayerApiKey: string, relayerApiKeyAddress: Address) {
    this.#privateKey = privateKey;
    this.#relayerApiKey = relayerApiKey;
    this.account = privateKeyToAccount(privateKey);
    this.signerAddress = getAddress(signerAddress);
    this.relayerApiKeyAddress = getAddress(relayerApiKeyAddress);
    if (this.account.address !== this.signerAddress) {
      throw new ProbeEnvError("POLYMARKET_SIGNER_ADDRESS does not match the address of POLYMARKET_SIGNER_PRIVATE_KEY");
    }
  }

  orderSigner(wallet: Address): OrderSigner {
    return new OrderSigner({ privateKey: this.#privateKey, wallet });
  }

  relayer(
    transport: HttpTransport,
    wallet: Address,
    overrides: { apiKey?: string; apiKeyAddress?: Address } = {},
  ): RelayerClient {
    return new RelayerClient({
      transport,
      apiKey: overrides.apiKey ?? this.#relayerApiKey,
      apiKeyAddress: overrides.apiKeyAddress ?? this.relayerApiKeyAddress,
      account: this.account,
      wallet,
    });
  }

  /** Relayer auth headers for the read-only P7 checks (never logged: `Scrubber` also knows the key). */
  relayerHeaders(overrides: { apiKey?: string; apiKeyAddress?: string } = {}): Record<string, string> {
    return {
      RELAYER_API_KEY: overrides.apiKey ?? this.#relayerApiKey,
      RELAYER_API_KEY_ADDRESS: overrides.apiKeyAddress ?? this.relayerApiKeyAddress,
    };
  }

  /** Input of the Astra test connection (`PolymarketAccounts.verifyAccount`) — the live smoke only. */
  accountSecrets(wallet: Address): AccountSecrets {
    return { walletAddress: wallet, privateKey: this.#privateKey, relayerApiKey: this.#relayerApiKey };
  }

  /** Values the scrubber must replace wherever they appear. */
  secretValues(): string[] {
    return [this.#privateKey, this.#relayerApiKey];
  }

  toJSON(): { signer: Address; relayerApiKeyAddress: Address } {
    return { signer: this.signerAddress, relayerApiKeyAddress: this.relayerApiKeyAddress };
  }

  [inspect.custom](): string {
    return `ProbeCredentials(signer=${this.signerAddress})`;
  }
}

/** Reads and validates the four keys. Errors name the keys only, never the values. */
export function loadProbeCredentials(env: NodeJS.ProcessEnv): ProbeCredentials {
  const r = schema.safeParse(Object.fromEntries(PROBE_ENV_KEYS.map((k) => [k, env[k]])));
  if (!r.success) {
    const keys = [...new Set(r.error.issues.map((i) => String(i.path[0])))];
    throw new ProbeEnvError(`Missing or malformed probe env: ${keys.join(", ")}`);
  }
  const pk = r.data.POLYMARKET_SIGNER_PRIVATE_KEY;
  return new ProbeCredentials(
    (pk.startsWith("0x") ? pk : `0x${pk}`) as Hex,
    r.data.POLYMARKET_SIGNER_ADDRESS as Address,
    r.data.POLYMARKET_RELAYER_API_KEY,
    r.data.POLYMARKET_RELAYER_API_KEY_ADDRESS as Address,
  );
}

export interface ResolvedWallet {
  wallet: Address;
  kind: DepositWalletKind;
  deployed: Record<DepositWalletKind, boolean>;
}

/**
 * Deposit wallet of the signer: both CREATE2 candidates are derived and the one the Relayer
 * reports as deployed (`GET /deployed`) is used; beacon wins when both are.
 */
export async function resolveDepositWallet(
  creds: ProbeCredentials,
  relayerTransport: HttpTransport,
): Promise<ResolvedWallet> {
  const c = depositWalletCandidates(creds.signerAddress);
  const relayer = creds.relayer(relayerTransport, c.beacon);
  const deployed = { beacon: await relayer.deployed(c.beacon), uups: await relayer.deployed(c.uups) };
  if (deployed.beacon) return { wallet: c.beacon, kind: "beacon", deployed };
  if (deployed.uups) return { wallet: c.uups, kind: "uups", deployed };
  throw new ProbeEnvError(
    `No deployed deposit wallet for signer ${creds.signerAddress} (beacon ${c.beacon}, uups ${c.uups})`,
  );
}
