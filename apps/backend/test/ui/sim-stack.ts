/**
 * Backend for the frontend Playwright smoke in sim: Postgres 18 + Redis 8 in throwaway containers, the real
 * `api` and `engine` entry points as child processes (`VENUE_MODE=sim`, looping replay of `fixtures/sim-basic.ndjson`),
 * one sim account and its bots (a running Spread MM "UI smoke MM" and the scenarios' bots, see `main`), and the paper
 * venue on (`PAPER_ENABLED`; the paper accounts and bots are created by `e2e/paper.e2e.ts` through the UI). Prints
 * `SIM STACK READY` when the bot trades; SIGTERM / SIGINT tear everything down.
 *
 * Env: `UI_ADMIN_PASSWORD` (required; the smoke generates one per run), `UI_API_PORT` (3000), `UI_ORIGIN`
 * (http://localhost:4173 — the origin the browser uses), `UI_REPLAY_SPEED` (1), `UI_LOG=1` to pass the processes' logs.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { defaultParams, type StrategySummary } from "@astra/shared";
import { hash } from "argon2";
import { createDb } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { MM_MARKETS } from "../../src/strategies/spread-market-maker/1.0.0/markets.js";

const ROOT = resolve(import.meta.dirname, "../..");
const FIXTURE = resolve(ROOT, "../../fixtures/sim-basic.ndjson");
const PASSWORD = process.env.UI_ADMIN_PASSWORD;
const PORT = process.env.UI_API_PORT ?? "3000";
const ORIGIN = process.env.UI_ORIGIN ?? "http://localhost:4173";
const API = `http://127.0.0.1:${PORT}/api/v1`;

let pg: StartedPostgreSqlContainer | undefined;
let redis: StartedRedisContainer | undefined;
const children: ChildProcess[] = [];
const journal = mkdtempSync(resolve(tmpdir(), "astra-ui-"));
let stopping = false;

async function stop(code: number): Promise<never> {
  if (!stopping) {
    stopping = true;
    await Promise.all(
      children.map(
        (c) =>
          new Promise<void>((res) => (c.exitCode !== null ? res() : (c.once("exit", () => res()), c.kill("SIGTERM")))),
      ),
    );
    await Promise.all([pg?.stop(), redis?.stop()]);
    rmSync(journal, { recursive: true, force: true });
  }
  process.exit(code);
}
process.on("SIGTERM", () => void stop(0));
process.on("SIGINT", () => void stop(0));

function start(name: string, entry: string, env: Record<string, string>): void {
  const child = spawn(
    process.execPath,
    ["--conditions=development", "--import", "@swc-node/register/esm-register", entry],
    {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", process.env.UI_LOG ? "inherit" : "ignore", "inherit"],
    },
  );
  child.once("exit", (code) => {
    if (stopping) return;
    console.error(`[sim-stack] ${name} exited with ${code}`);
    void stop(1);
  });
  children.push(child);
}

async function until<T>(what: string, fn: () => Promise<T | undefined>, timeoutMs = 60_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last = "";
  for (;;) {
    try {
      const v = await fn();
      if (v !== undefined) return v;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err); // not up yet
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${last ? ` (${last})` : ""}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function call<T>(cookie: string, method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(API + path, {
    method,
    headers: {
      cookie,
      "x-astra-client": "web",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(method === "POST" ? { "idempotency-key": crypto.randomUUID() } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text.slice(0, 300)}`);
  return (
    path.endsWith("test-connection")
      ? JSON.parse(text.split("\n").filter(Boolean).at(-1) ?? "{}")
      : text
        ? JSON.parse(text)
        : {}
  ) as T;
}

async function main(): Promise<void> {
  if (!PASSWORD) throw new Error("UI_ADMIN_PASSWORD is required");
  [pg, redis] = await Promise.all([
    new PostgreSqlContainer("postgres:18").withDatabase("astra").start(),
    new RedisContainer("redis:8").start(),
  ]);
  const h = createDb({ DATABASE_URL: pg.getConnectionUri(), DATABASE_POOL_MAX: 2 });
  try {
    await runMigrations(h);
  } finally {
    await h.close();
  }

  const common = {
    NODE_ENV: "development",
    LOG_LEVEL: "info",
    DATABASE_URL: pg.getConnectionUri(),
    REDIS_URL: redis.getConnectionUrl(),
    COMMAND_TRANSIT_KEY: randomBytes(32).toString("base64"),
  };
  start("api", "src/main.api.ts", {
    ...common,
    API_HOST: "127.0.0.1",
    API_PORT: PORT,
    PUBLIC_ORIGIN: ORIGIN,
    SESSION_COOKIE_SECURE: "false",
    ADMIN_USERNAME: "admin",
    ADMIN_PASSWORD_HASH: await hash(PASSWORD, { type: 2 }),
  });
  start("engine", "src/main.engine.ts", {
    ...common,
    ASTRA_MASTER_KEY: randomBytes(32).toString("base64"),
    VENUE_MODE: "sim",
    SIM_DATA: `replay:${FIXTURE}`,
    SIM_REPLAY_SPEED: process.env.UI_REPLAY_SPEED ?? "1",
    SIM_REPLAY_LOOP: "true",
    JOURNAL_DIR: journal,
    METRICS_HOST: "127.0.0.1",
    METRICS_PORT: "0",
    // Paper trading on (apps/frontend/e2e/paper.e2e.ts); the paper venue binds any free loopback port.
    PAPER_ENABLED: "true",
    PAPER_VENUE_PORT: "0",
  });

  const cookie = await until("the api", async () => {
    const r = await fetch(`${API}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-astra-client": "web" },
      body: JSON.stringify({ username: "admin", password: PASSWORD }),
    });
    return r.ok ? (r.headers.get("set-cookie") ?? "").split(";")[0] : undefined;
  });

  // A fresh sim wallet: test connection, then create with its verification.
  const input = {
    name: "Sim main",
    platform: "polymarket",
    walletAddress: `0x${randomBytes(20).toString("hex")}`,
    privateKey: `0x${randomBytes(32).toString("hex")}`,
    relayerApiKey: `rk-${randomBytes(12).toString("hex")}`,
  };
  const verified = await until("the engine", async () => {
    const r = await call<{ type: string; ok?: boolean; verificationId?: string }>(
      cookie,
      "POST",
      "/accounts/test-connection",
      { input },
    );
    return r.type === "result" && r.ok ? r.verificationId : undefined;
  });
  const account = await call<{ id: string }>(cookie, "POST", "/accounts", { input, verificationId: verified });

  const market = MM_MARKETS.find((m) => m.outcomes?.[0] === "Yes")!.id;
  const risk = {
    stopLoss: { type: "percent", value: "50", action: "pause" },
    maxOrderUsd: "50",
    maxOpenPositions: 5,
    maxExposurePerMarket: { type: "usd", value: "200" },
  };
  const mmParams = {
    spreadCents: "1",
    orderSizeShares: "5",
    maxInventoryShares: "50",
    refreshIntervalSec: 5,
    inventorySkew: false,
  };
  const createBot = (
    name: string,
    initialBudget: string,
    strategyId: string,
    marketIds: string[],
    params: Record<string, unknown>,
    start: boolean,
    botRisk: typeof risk = risk,
  ) =>
    call<{ id: string }>(cookie, "POST", "/bots", {
      start,
      input: { name, accountId: account.id, initialBudget, strategyId, marketIds, params, risk: botRisk },
    });
  const bot = await createBot("UI smoke MM", "100", "spread-market-maker", [market], mmParams, true);

  // More bots for the UI scenarios (apps/frontend/e2e/scenarios.e2e.ts): a second trading bot, one whose lifecycle the
  // scenarios drive (pause, settings, stop, archive), and idle bots of every strategy — more than the
  // Leaderboard compares at once.
  const strategies = await call<StrategySummary[]>(cookie, "GET", "/strategies");
  const idle = (id: string) => {
    const s = strategies.find((x) => x.strategy.id === id)!.strategy;
    return [s.markets.slice(0, Math.max(1, s.marketSelection.min)).map((m) => m.id), defaultParams(s.params)] as const;
  };
  await createBot("UI peer MM", "60", "spread-market-maker", [market], mmParams, true);
  await createBot("UI lifecycle MM", "60", "spread-market-maker", [market], mmParams, true);
  await createBot("UI favorite", "30", "favorite-near-resolution", ...idle("favorite-near-resolution"), false);
  await createBot("UI momentum", "30", "crypto-updown-momentum", ...idle("crypto-updown-momentum"), false);
  await createBot("UI spare MM", "20", "spread-market-maker", [market], mmParams, false);

  // A stopped bot with cash and no positions to archive: its $0.01 order cap makes the risk gate reject every
  // quote, so it never trades (a Stop & close can leave a position the replayed book won't take, which blocks archiving).
  const archive = await createBot("UI archive MM", "25", "spread-market-maker", [market], mmParams, true, {
    ...risk,
    maxOrderUsd: "0.01",
  });
  const archiveStatus = async () => (await call<{ status: string }>(cookie, "GET", `/bots/${archive.id}`)).status;
  await until(
    "the archive bot running",
    async () => ((await archiveStatus()) === "running" ? true : undefined),
    60_000,
  );
  await call(cookie, "POST", `/bots/${archive.id}/stop`, { mode: "close" });
  await until(
    "the archive bot stopped",
    async () => ((await archiveStatus()) === "stopped" ? true : undefined),
    60_000,
  );

  await until(
    "the bot's first order",
    async () => {
      const b = await call<{ status: string }>(cookie, "GET", `/bots/${bot.id}`);
      const orders = await call<{ items: unknown[] }>(cookie, "GET", `/bots/${bot.id}/orders?scope=open&limit=5`);
      return b.status === "running" && orders.items.length > 0 ? true : undefined;
    },
    90_000,
  );
  console.log(`SIM STACK READY api=${API} bot=${bot.id}`);
}

main().catch((err: unknown) => {
  console.error(`[sim-stack] ${err instanceof Error ? err.message : String(err)}`);
  void stop(1);
});
