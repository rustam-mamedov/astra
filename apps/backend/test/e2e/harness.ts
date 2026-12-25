/**
 * E2E stack: `api` + `engine` in one process against Postgres / Redis of the integration global setup,
 * `VENUE_MODE=sim`, `SIM_DATA=replay:fixtures/sim-basic.ndjson`. Every file starts its own stack on a clean
 * database, so the replay session starts with the file.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import type { Account, Bot, BotLog, Page, TestConnectionLine, Trade } from "@astra/shared";
import { sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import { pino } from "pino";
import { Registry } from "prom-client";
import { vi } from "vitest";
import { EngineKernel } from "../../src/engine/kernel.js";
import { startVenueEndpoints, type VenueEndpoints } from "../../src/engine/trading.js";
import { FAVORITE_MARKETS } from "../../src/strategies/favorite-near-resolution/1.0.0/markets.js";
import { MM_MARKETS } from "../../src/strategies/spread-market-maker/1.0.0/markets.js";
import { call, engineConfig, login, redisClient, startApi, type Res, type TestApi } from "../integration/helpers.js";

export const FIXTURE = resolve(import.meta.dirname, "../../../../fixtures/sim-basic.ndjson");
/** Markets of the fixture: `gen-sim-fixture.ts` takes the first Yes/No market of each list (DEC-029). */
export const MM_MARKET = MM_MARKETS.find((m) => m.outcomes?.[0] === "Yes")!.id;
export const FAV_MARKET = FAVORITE_MARKETS.find((m) => m.outcomes?.[0] === "Yes")!.id;

export const hex = (n: number) => `0x${randomBytes(n).toString("hex")}`;

/** Engine log; `E2E_LOG=1` prints it. */
const log = pino({ level: process.env.E2E_LOG ? "debug" : "silent" });

export interface Stack {
  api: TestApi;
  kernel: EngineKernel;
  redis: Redis;
  /** Sim exchange, wallets and replay (shared by the engine instances of the stack). */
  endpoints: VenueEndpoints;
  cookie: string;
  /** Default sim account ($1000). */
  accountId: string;
  /** Restarts the engine only: same database and journal; the sim exchange and the replay keep running. */
  restartEngine(downtimeMs?: number): Promise<void>;
  /** `clean`: truncates what the stack wrote once the engine is down (a file of the integration project). */
  close(o?: { clean?: boolean }): Promise<void>;
}

export interface StackOptions {
  speed?: number;
  env?: Record<string, string>;
}

/** Tables the engine and the api write; `settings` / `system_state` / `paper_meta` / migrations keep their seeded rows. */
async function cleanDatabase(api: TestApi): Promise<void> {
  const rows = await api.ctx.db.execute<{ tablename: string }>(
    sql`select tablename from pg_tables where schemaname = 'public' and tablename not in ('settings', 'system_state', 'paper_meta') and tablename not like '%migrations%'`,
  );
  const names = rows.map((r) => `"${r.tablename}"`).join(", ");
  if (names) await api.ctx.db.execute(sql.raw(`truncate ${names} cascade`));
  await api.ctx.db.execute(sql`update system_state set kill_switch_activated_at = null`);
  // The 0005 singleton at its seeded epoch: the next files (migrations.test) expect it.
  await api.ctx.db.execute(sql`update paper_meta set epoch = 0 where id = 1`);
}

export async function startStack(o: StackOptions = {}): Promise<Stack> {
  const redis = redisClient();
  await redis.flushall();
  const journal = mkdtempSync(resolve(tmpdir(), "astra-e2e-"));
  const masterKey = randomBytes(32).toString("base64");
  const config = () =>
    engineConfig({
      ASTRA_MASTER_KEY: masterKey,
      SIM_DATA: `replay:${FIXTURE}`,
      SIM_REPLAY_SPEED: String(o.speed ?? 1),
      JOURNAL_DIR: journal,
      ACCOUNT_SYNC_INTERVAL_MS: "2000",
      ...o.env,
    });
  const api = await startApi();
  await cleanDatabase(api);
  // The venue outlives an engine restart, like the real one.
  const endpoints = await startVenueEndpoints(config(), (t) => kernel.venueMarket(t));
  let kernel = new EngineKernel(config(), log, new Registry(), () => {}, endpoints);
  await kernel.start();
  const cookie = await login(api);
  const accountId = await connectAccount(api, cookie, "Sim main");
  const stack: Stack = {
    api,
    get kernel() {
      return kernel;
    },
    redis,
    endpoints,
    cookie,
    accountId,
    async restartEngine(downtimeMs = 0) {
      await kernel.shutdown();
      if (downtimeMs) await new Promise((r) => setTimeout(r, downtimeMs));
      kernel = new EngineKernel(config(), log, new Registry(), () => {}, endpoints);
      await kernel.start();
    },
    async close(c = {}) {
      await kernel.shutdown();
      if (c.clean) await cleanDatabase(api);
      await endpoints.close();
      await api.close();
      await redis.quit();
      rmSync(journal, { recursive: true, force: true });
    },
  };
  return stack;
}

async function testConnection(api: TestApi, cookie: string, input: unknown): Promise<TestConnectionLine> {
  const r = await fetch(`${api.base}/api/v1/accounts/test-connection`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json", "x-astra-client": "web" },
    body: JSON.stringify({ input }),
  });
  const lines = (await r.text()).split("\n").filter(Boolean);
  return JSON.parse(lines.at(-1) ?? "{}") as TestConnectionLine;
}

/** Connects a fresh sim wallet: test connection, then create with the verification. */
export async function connectAccount(api: TestApi, cookie: string, name: string): Promise<string> {
  const input = {
    name,
    platform: "polymarket",
    walletAddress: hex(20),
    privateKey: hex(32),
    relayerApiKey: `rk-${randomBytes(12).toString("hex")}`,
  };
  const r = await testConnection(api, cookie, input);
  if (r.type !== "result" || !r.ok) throw new Error(`test connection failed: ${JSON.stringify(r)}`);
  const created = await call(api, "POST", "/api/v1/accounts", {
    cookie,
    body: { input, verificationId: r.verificationId },
  });
  if (created.status !== 200)
    throw new Error(`account create failed: ${created.status} ${JSON.stringify(created.body)}`);
  return (created.body as Account).id;
}

/* ---------------------------------------------------------------- api shortcuts */

export class Client {
  constructor(private readonly s: Stack) {}

  req(method: string, path: string, body?: unknown, key?: string): Promise<Res> {
    return call(this.s.api, method, `/api/v1${path}`, {
      cookie: this.s.cookie,
      body,
      headers: key ? { "idempotency-key": key } : undefined,
    });
  }

  async ok<T>(method: string, path: string, body?: unknown, key?: string): Promise<T> {
    const r = await this.req(method, path, body, key);
    if (r.status !== 200 && r.status !== 204)
      throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as T;
  }

  bot(id: string): Promise<Bot> {
    return this.ok<Bot>("GET", `/bots/${id}`);
  }

  async logs(id: string, q = ""): Promise<BotLog[]> {
    return (await this.ok<Page<BotLog>>("GET", `/bots/${id}/logs?limit=200${q}`)).items;
  }

  async trades(id: string): Promise<Trade[]> {
    return (await this.ok<{ items: Trade[] }>("GET", `/bots/${id}/trades?limit=200`)).items;
  }

  createBot(input: Record<string, unknown>, start: boolean): Promise<Res> {
    return this.req("POST", "/bots", { input, start }, crypto.randomUUID());
  }
}

export const RISK = {
  stopLoss: { type: "percent", value: "50", action: "pause" },
  maxOrderUsd: "50",
  maxOpenPositions: 5,
  maxExposurePerMarket: { type: "usd", value: "200" },
} as const;

/** Spread Market Maker on the fixture's liquid market: quotes 5 shares a side at a 1¢ spread, requotes every 5 s. */
export function mmInput(accountId: string, name: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    accountId,
    initialBudget: "100",
    strategyId: "spread-market-maker",
    marketIds: [MM_MARKET],
    params: {
      spreadCents: "1",
      orderSizeShares: "5",
      maxInventoryShares: "50",
      refreshIntervalSec: 5,
      inventorySkew: false,
    },
    risk: RISK,
    ...over,
  };
}

export async function waitFor<T>(fn: () => Promise<T> | T, timeout = 60_000): Promise<T> {
  return vi.waitFor(fn, { timeout, interval: 250 });
}
