import Fastify, { type FastifyInstance } from "fastify";
import { getAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { deriveDepositWallet } from "../../src/venues/polymarket/wallet.js";
import { TestWsServer } from "../../src/venues/ws/test-server.js";
import { testKey } from "../fixtures/polymarket/golden.js";
import { FakeClob, type FakeMarket, type FakeVenueRules } from "./fake-clob.js";

/**
 * Local fakes of the non-CLOB services the probes touch: `/api/geoblock`, the Relayer read
 * endpoints (`/deployed`, `/v1/account/transactions/params` with `RELAYER_API_KEY` + `RELAYER_API_KEY_ADDRESS`),
 * Gamma `/markets/keyset` + `/markets/slug/:slug` and the Data API `/trades`, `/v2/positions`, `/v2/value` — one
 * Fastify app on port 0.
 * `startProbeVenue()` wires them with a `FakeClob` and a market-WS `TestWsServer` for probe dry-runs.
 */

export interface RecordedCall {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
}

export class FakeProbeServices {
  readonly app: FastifyInstance;
  url = "";
  geoblock: { blocked: boolean; country: string; region: string; ip: string } = {
    blocked: false,
    country: "ZZ",
    region: "00",
    ip: "203.0.113.7",
  };
  readonly deployed = new Set<string>();
  /** The relayer key pair the fake accepts. */
  relayer: { apiKey: string; address: string } = { apiKey: "", address: "" };
  /** Whether the nonce endpoint also checks `RELAYER_API_KEY_ADDRESS`. */
  relayerChecksAddress = true;
  /** Raw Gamma markets (`gammaMarket()`). */
  readonly gamma: Record<string, unknown>[] = [];
  readonly dataTrades: unknown[] = [];
  /** Raw `/v2/positions` rows of a user (wired to the FakeClob balances by `startProbeVenue`). */
  positions: (user: string) => Record<string, unknown>[] = () => [];
  readonly calls: RecordedCall[] = [];

  constructor() {
    this.app = Fastify({ logger: false });
    this.app.addHook("onRequest", async (req) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers))
        if (k.toLowerCase().startsWith("relayer")) headers[k.toUpperCase()] = String(v);
      this.calls.push({
        method: req.method,
        path: req.url.split("?")[0]!,
        query: req.query as Record<string, string>,
        headers,
      });
    });
    this.app.get("/api/geoblock", async () => this.geoblock);
    this.app.get("/deployed", async (req) => {
      const q = req.query as Record<string, string>;
      return { deployed: this.deployed.has(String(q.address).toLowerCase()) };
    });
    this.app.get("/v1/account/transactions/params", async (req, reply) => {
      const key = String(req.headers.relayer_api_key ?? "");
      const addr = String(req.headers.relayer_api_key_address ?? "");
      if (!key) return reply.code(401).send({ error: "missing api key" });
      if (key !== this.relayer.apiKey) return reply.code(401).send({ error: "invalid api key" });
      if (this.relayerChecksAddress && addr.toLowerCase() !== this.relayer.address.toLowerCase())
        return reply.code(401).send({ error: "api key address mismatch" });
      return { address: (req.query as Record<string, string>).address, nonce: "0" };
    });
    this.app.get("/markets/keyset", async (req) => {
      const q = req.query as Record<string, string>;
      const limit = Number(q.limit ?? 100);
      const from = Number(q.after_cursor ?? 0);
      const page = this.gamma.slice(from, from + limit);
      const next = from + limit < this.gamma.length ? String(from + limit) : undefined;
      return next ? { markets: page, next_cursor: next } : { markets: page };
    });
    this.app.get("/markets/slug/:slug", async (req, reply) => {
      const m = this.gamma.find((x) => x.slug === (req.params as { slug: string }).slug);
      return m ?? reply.code(404).send({ error: "not found" });
    });
    this.app.get("/trades", async () => this.dataTrades);
    this.app.get("/v2/positions", async (req) => {
      const q = req.query as Record<string, string>;
      const conditions = q.condition_id ? q.condition_id.toLowerCase().split(",") : null;
      const rows = this.positions(String(q.user)).filter(
        (r) => !conditions || conditions.includes(String(r.condition_id).toLowerCase()),
      );
      return { data: rows, pagination: { has_more: false, next_cursor: null } };
    });
    this.app.get("/v2/value", async (req) => {
      const rows = this.positions(String((req.query as Record<string, string>).user));
      return { data: { value: dec(rows.reduce((a, r) => a + micros(String(r.current_value)), 0n)) } };
    });
  }

  async start(): Promise<string> {
    this.url = await this.app.listen({ host: "127.0.0.1", port: 0 });
    return this.url;
  }

  async stop(): Promise<void> {
    await this.app.close();
  }
}

/** Gamma record of a fake CLOB market. */
export function gammaMarket(m: FakeMarket, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conditionId: m.conditionId,
    question: `Fake market ${m.conditionId.slice(0, 10)}?`,
    slug: `fake-${m.conditionId.slice(2, 10)}`,
    clobTokenIds: JSON.stringify(m.tokens),
    outcomes: JSON.stringify(["Up", "Down"]),
    negRisk: m.negRisk,
    orderPriceMinTickSize: Number(m.tickSize),
    orderMinSize: Number(m.minOrderSize),
    acceptingOrders: true,
    closed: false,
    active: true,
    feesEnabled: true,
    secondsDelay: 0,
    ...extra,
  };
}

export const PROBE_SEED = "probe-owner";
export const PROBE_RELAYER_KEY = "0f0f0f0f-1111-2222-3333-444455556666";

export interface ProbeVenue {
  clob: FakeClob;
  services: FakeProbeServices;
  ws: TestWsServer;
  signer: Address;
  wallet: Address;
  privateKey: Hex;
  /** Env for `run.ts` (test keys only). */
  env: NodeJS.ProcessEnv;
  /** `--*-url` flags pointing at the fakes. */
  urlFlags: string[];
  endpoints: { clob: string; gamma: string; data: string; relayer: string; ws: string; geoblock: string };
  setCash(usd: string): void;
  setShares(token: string, shares: string): void;
  addMarket(m: FakeMarket, gamma?: Record<string, unknown>): void;
  close(): Promise<void>;
}

const dec = (v: bigint): string => `${v / 1_000_000n}.${(v % 1_000_000n).toString().padStart(6, "0")}`;

const micros = (s: string): bigint => {
  const [i, f = ""] = s.split(".");
  return BigInt(i!) * 1_000_000n + BigInt(f.padEnd(6, "0").slice(0, 6));
};

/** FakeClob (with `rules`) + service fakes + WS server, an account with a deployed beacon wallet and $`cash`. */
export async function startProbeVenue(
  o: { rules?: FakeVenueRules; cash?: string; pageSize?: number } = {},
): Promise<ProbeVenue> {
  const privateKey = testKey(PROBE_SEED);
  const signer = privateKeyToAccount(privateKey).address;
  const wallet = deriveDepositWallet(signer, "beacon");
  const clob = new FakeClob({ pageSize: o.pageSize ?? 50, rules: o.rules });
  const services = new FakeProbeServices();
  const [clobUrl, svcUrl, ws] = await Promise.all([clob.start(), services.start(), TestWsServer.start()]);
  clob.registerAccount(signer, wallet);
  services.deployed.add(wallet.toLowerCase());
  services.relayer = { apiKey: PROBE_RELAYER_KEY, address: signer };
  services.positions = (user) => {
    if (getAddress(user) !== getAddress(wallet)) return [];
    const rows: Record<string, unknown>[] = [];
    for (const m of clob.markets.values()) {
      m.tokens.forEach((token, i) => {
        const size = clob.balances.get(`${getAddress(wallet)}:CONDITIONAL:${token}`) ?? 0n;
        if (size <= 0n) return;
        rows.push({
          token_id: token,
          condition_id: m.conditionId,
          current_size: dec(size),
          avg_price: "0.5",
          current_price: "0.5",
          current_value: dec(size / 2n),
          outcome: i === 0 ? "Up" : "Down",
          outcome_index: i,
          redeemable: false,
          negative_risk: m.negRisk,
        });
      });
    }
    return rows;
  };
  const endpoints = { clob: clobUrl, gamma: svcUrl, data: svcUrl, relayer: svcUrl, ws: ws.url, geoblock: svcUrl };
  const v: ProbeVenue = {
    clob,
    services,
    ws,
    signer,
    wallet,
    privateKey,
    env: {
      POLYMARKET_SIGNER_PRIVATE_KEY: privateKey,
      POLYMARKET_SIGNER_ADDRESS: signer,
      POLYMARKET_RELAYER_API_KEY: PROBE_RELAYER_KEY,
      POLYMARKET_RELAYER_API_KEY_ADDRESS: signer,
    },
    urlFlags: [
      "--clob-url",
      clobUrl,
      "--gamma-url",
      svcUrl,
      "--data-url",
      svcUrl,
      "--relayer-url",
      svcUrl,
      "--ws-url",
      ws.url,
      "--geoblock-url",
      svcUrl,
    ],
    endpoints,
    setCash: (usd) => clob.balances.set(`${getAddress(wallet)}:COLLATERAL:`, micros(usd)),
    setShares: (token, shares) => clob.balances.set(`${getAddress(wallet)}:CONDITIONAL:${token}`, micros(shares)),
    addMarket: (m, gamma) => {
      clob.addMarket(m);
      services.gamma.push(gammaMarket(m, gamma));
    },
    close: async () => {
      await Promise.allSettled([clob.stop(), services.stop(), ws.close()]);
    },
  };
  v.setCash(o.cash ?? "20");
  return v;
}
