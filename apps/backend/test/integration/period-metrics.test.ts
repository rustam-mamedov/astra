import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { PeriodMetrics, RoiPoint } from "@astra/shared";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, login, redisClient, startApi, type TestApi } from "./helpers.js";

/**
 * Leaderboard period drawdown: measured on every stored point of the period, not on the bucketed chart series,
 * with the peak capital carried over from before the period; `all` is the engine's lifetime drawdown.
 */
let api: TestApi;
let redis: Redis;
let cookie: string;
const ACCOUNT = randomUUID();
const BOT = randomUUID();
/** Topped up inside the period: the USD-largest fall and the ratio-largest fall are different troughs. */
const TOPUP = randomUUID();
const NOW = Date.now();
const MIN = 60_000;
const DAY = 86_400_000;
/** A minute boundary 30 minutes ago: a dip and its recovery inside one 1-minute bucket. */
const T0 = Math.floor((NOW - 30 * MIN) / MIN) * MIN;
const $ = (usd: number) => usd * 1_000_000;

beforeAll(async () => {
  redis = redisClient();
  await redis.flushall();
  api = await startApi();
  const db = api.ctx.db;
  const iso = (t: number) => new Date(t).toISOString();
  await db.execute(
    sql`select astra_ensure_partitions('equity_points', ${iso(NOW - 3 * DAY)}::timestamptz, ${iso(NOW + DAY)}::timestamptz, 'month')`,
  );
  await db.execute(sql`insert into accounts (id, name, wallet_address, wallet_type, signer_address, secrets, secrets_mask)
    values (${ACCOUNT}, 'Period metrics', '0x0000000000000000000000000000000000000003', 'EOA', '0x0000000000000000000000000000000000000003',
            '\\x00'::bytea, '{"privateKey":"…0000","relayerApiKey":"…0000"}'::jsonb)`);
  // Now: cash = capital = $10 (pnl 0), peak capital $20; the engine's lifetime drawdown $8 / 40%.
  await db.execute(sql`insert into bots (id, name, account_id, strategy_id, strategy_version, params, risk, status,
      cash_micros, capital_micros, peak_capital_micros, max_dd_usd_micros, max_dd_ratio_micros)
    values (${BOT}, 'Period metrics bot', ${ACCOUNT}, 'test', '1', '{}'::jsonb, '{}'::jsonb, 'stopped',
      ${$(10)}, ${$(10)}, ${$(20)}, ${$(8)}, 400000)`);
  const point = (t: number, equity: number, capital: number) =>
    db.execute(sql`insert into equity_points (bot_id, ts, equity_micros, capital_micros, resolution)
      values (${BOT}, ${iso(t)}, ${$(equity)}, ${$(capital)}, '5s')`);
  await point(NOW - 2 * DAY, 20, 20); // peak capital $20
  await point(NOW - 1.5 * DAY, 10, 10); // $10 withdrawn: the base of 24h and 1h, pnl 0
  await point(T0, 10, 10); // pnl 0
  await point(T0 + 5_000, 2, 10); // pnl −8: the dip
  await point(T0 + 10_000, 11, 10); // pnl +1: the last point of the minute
  // Fall $10 at peak capital $50 (20 %), top-up to $150, fall $15 from the +10 top (10 %); live pnl −5.
  await db.execute(sql`insert into bots (id, name, account_id, strategy_id, strategy_version, params, risk, status,
      cash_micros, capital_micros, peak_capital_micros, max_dd_usd_micros, max_dd_ratio_micros)
    values (${TOPUP}, 'Topped-up bot', ${ACCOUNT}, 'test', '1', '{}'::jsonb, '{}'::jsonb, 'stopped',
      ${$(145)}, ${$(150)}, ${$(150)}, ${$(15)}, 100000)`);
  const tp = (t: number, equity: number, capital: number) =>
    db.execute(sql`insert into equity_points (bot_id, ts, equity_micros, capital_micros, resolution)
      values (${TOPUP}, ${iso(t)}, ${$(equity)}, ${$(capital)}, '5s')`);
  await tp(T0, 50, 50);
  await tp(T0 + 5_000, 40, 50);
  await tp(T0 + 10 * MIN, 160, 150);
  await tp(T0 + 11 * MIN, 145, 150);
  cookie = await login(api);
});

afterAll(async () => {
  if (api) {
    const db = api.ctx.db;
    await db.execute(sql`delete from equity_points where bot_id in (${BOT}, ${TOPUP})`);
    await db.execute(sql`delete from bots where id in (${BOT}, ${TOPUP})`);
    await db.execute(sql`delete from accounts where id = ${ACCOUNT}`);
    await api.close();
  }
  await redis?.quit();
});

const metrics = async (period: string, bot = BOT): Promise<PeriodMetrics> => {
  const r = await call(api, "GET", `/api/v1/leaderboard/period-metrics?period=${period}`, { cookie });
  expect(r.status).toBe(200);
  return (r.body as PeriodMetrics[]).find((m) => m.botId === bot)!;
};

describe("period drawdown", () => {
  it("counts a dip that recovers inside a chart bucket, against the peak capital from before the period", async () => {
    // Top +1 after the dip, live 0: the −8 dip from the 0 top is the worst, 8 / $20 peak capital.
    for (const period of ["1h", "24h", "7d", "30d"]) {
      expect(await metrics(period), period).toEqual({
        botId: BOT,
        pnl: "0",
        roi: "0",
        maxDrawdownUsd: "8",
        maxDrawdownPct: "0.4",
      });
    }
  });

  it("the % is taken at the trough of the largest USD fall, as the engine does", async () => {
    for (const period of ["1h", "24h"]) {
      expect(await metrics(period, TOPUP), period).toMatchObject({
        pnl: "-5",
        maxDrawdownUsd: "15",
        maxDrawdownPct: "0.1",
      });
    }
  });

  it("all time is the engine's lifetime drawdown", async () => {
    expect(await metrics("all")).toEqual({
      botId: BOT,
      pnl: "0",
      roi: "0",
      maxDrawdownUsd: "8",
      maxDrawdownPct: "0.4",
    });
  });

  it("the bucketed series keeps the last point of the minute, with the peak carried over from before the period", async () => {
    const r = await call(api, "GET", `/api/v1/leaderboard/roi-series?ids=${BOT}&period=24h`, { cookie });
    expect(r.status).toBe(200);
    const pts = (r.body as Record<string, RoiPoint[]>)[BOT]!;
    expect(pts.find((p) => p.ts === new Date(T0 + 10_000).toISOString())?.roi).toBe("0.05"); // +1 / $20
    expect(pts.some((p) => p.ts === new Date(T0 + 5_000).toISOString())).toBe(false);
  });
});
