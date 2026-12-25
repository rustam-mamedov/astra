import { randomUUID } from "node:crypto";
import type { BotMetrics } from "@astra/shared";
import { sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KEYS } from "../../src/bus/keys.js";
import { LIVE_TTL_MS, LiveSnapshotWriter, readLiveBots, readLivePrices } from "../../src/bus/live.js";
import { call, login, redisClient, startApi, type TestApi } from "./helpers.js";

/** Live snapshots: the engine's Redis values override the DB rows in GET responses while fresh. */
let api: TestApi;
let redis: Redis;
let cookie: string;
const ACCOUNT = randomUUID();
const BOT = randomUUID();
const POSITION = randomUUID();
const MARKET = `0xlive${randomUUID().replaceAll("-", "")}`;

const metrics = (over: Partial<BotMetrics> = {}): BotMetrics => ({
  capital: "10",
  peakCapital: "10",
  cash: "7",
  reserved: "1",
  freeCash: "6",
  pendingRedemption: "0",
  positionsValue: "4.2",
  equity: "11.2",
  realizedPnl: "0",
  unrealizedPnl: "1.2",
  totalPnl: "1.2",
  roi: "0.12",
  maxDrawdownUsd: "0",
  maxDrawdownPct: "0",
  winRate: "0",
  tradesCount: 3,
  closedPositionsCount: 0,
  avgTradePnl: "0",
  feesPaid: "0.01",
  pnlToday: "1.2",
  openPositions: 1,
  awaitingResolution: 0,
  openOrders: 1,
  ...over,
});

beforeAll(async () => {
  redis = redisClient();
  await redis.flushall();
  api = await startApi();
  const db = api.ctx.db;
  await db.execute(sql`insert into accounts (id, name, wallet_address, wallet_type, signer_address, secrets, secrets_mask, real_cash_micros)
    values (${ACCOUNT}, 'Live', '0x0000000000000000000000000000000000000002', 'EOA', '0x0000000000000000000000000000000000000002',
            '\\x00'::bytea, '{"privateKey":"…0000","relayerApiKey":"…0000"}'::jsonb, 50000000)`);
  await db.execute(sql`insert into bots (id, name, account_id, strategy_id, strategy_version, params, risk, cash_micros, capital_micros, peak_capital_micros)
    values (${BOT}, 'Live bot', ${ACCOUNT}, 'test', '1', '{}'::jsonb, '{}'::jsonb, 10000000, 10000000, 10000000)`);
  await db.execute(sql`insert into markets (id, title, category, outcomes, token_ids, tick_size_micros, min_order_size_micros, end_date, last_prices)
    values (${MARKET}, 'Live market', 'crypto', '["Yes","No"]'::jsonb, '{"Yes":"tokY","No":"tokN"}'::jsonb, 10000, 5000000,
            now() + interval '1 day', '{"Yes":"0.4","No":"0.6"}'::jsonb)`);
  await db.execute(sql`insert into positions (id, bot_id, account_id, market_id, token_id, outcome, shares_micros, cost_basis_micros)
    values (${POSITION}, ${BOT}, ${ACCOUNT}, ${MARKET}, 'tokY', 'Yes', 10000000, 3000000)`);
  cookie = await login(api);
});

afterAll(async () => {
  if (api) {
    const db = api.ctx.db;
    await db.execute(sql`delete from positions where id = ${POSITION}`);
    await db.execute(sql`delete from bots where id = ${BOT}`);
    await db.execute(sql`delete from markets where id = ${MARKET}`);
    await db.execute(sql`delete from accounts where id = ${ACCOUNT}`);
    await api.close();
  }
  await redis?.quit();
});

describe("live snapshots", () => {
  it("DB values without a snapshot", async () => {
    const bot = await call(api, "GET", `/api/v1/bots/${BOT}`, { cookie });
    expect(bot.status).toBe(200);
    expect((bot.body as { metrics: BotMetrics }).metrics.positionsValue).toBe("4");
    const pos = await call(api, "GET", `/api/v1/bots/${BOT}/positions`, { cookie });
    expect((pos.body as { currentPrice: string; costBasis: string }[])[0]).toMatchObject({
      currentPrice: "0.4",
      costBasis: "3",
    });
  });

  it("the writer's snapshot overrides bot metrics, marks and unallocated cash", async () => {
    const w = new LiveSnapshotWriter(redis);
    w.bot(BOT, metrics());
    w.price("tokY", 420_000n);
    w.account(ACCOUNT, { effective: 45_000_000n, readAt: Date.now() + 1_000, bots: 7_000_000n });
    await w.flush();
    expect(await redis.pttl(KEYS.liveBot(BOT))).toBeGreaterThan(LIVE_TTL_MS - 5_000);

    const bot = await call(api, "GET", `/api/v1/bots/${BOT}`, { cookie });
    expect((bot.body as { metrics: BotMetrics }).metrics).toEqual(metrics());
    const pos = await call(api, "GET", `/api/v1/bots/${BOT}/positions`, { cookie });
    const p0 = (pos.body as { currentPrice: string; unrealizedPnl: string }[])[0];
    expect(p0?.currentPrice).toBe("0.42");
    expect(p0?.unrealizedPnl).toBe("1.2");
    const markets = await call(api, "GET", `/api/v1/markets?ids=${MARKET}`, { cookie });
    expect((markets.body as { prices: Record<string, string> }[])[0]?.prices).toEqual({ Yes: "0.42", No: "0.6" });
    const acct = await call(api, "GET", `/api/v1/accounts/${ACCOUNT}`, { cookie });
    expect(acct.body).toMatchObject({ realCash: "50", realCashEffective: "45", unallocated: "38" });

    // The row has a newer cash reading than the engine (a deposit a moment ago): only the bots' cash is taken.
    w.account(ACCOUNT, { effective: 45_000_000n, readAt: 1, bots: 7_000_000n });
    await w.flush();
    const newer = await call(api, "GET", `/api/v1/accounts/${ACCOUNT}`, { cookie });
    expect(newer.body).toMatchObject({ realCashEffective: "50", unallocated: "43" });
  });

  it("stale or malformed snapshots are ignored", async () => {
    const later = Date.now() + LIVE_TTL_MS + 1;
    expect((await readLiveBots(redis, [BOT], later)).size).toBe(0);
    expect((await readLivePrices(redis, ["tokY"], later)).size).toBe(0);
    await redis.hset(KEYS.liveBot(BOT), { ts: String(Date.now()), metrics: '{"cash":1}' });
    expect((await readLiveBots(redis, [BOT])).size).toBe(0);
    await redis.hset(KEYS.livePrices, { tokY: "garbage" });
    expect((await readLivePrices(redis, ["tokY"])).size).toBe(0);
  });

  it("a dropped price is deleted and no longer refreshed", async () => {
    let now = Date.now();
    const w = new LiveSnapshotWriter(redis, () => now);
    w.price("tokZ", 300_000n);
    w.price("tokW", 500_000n);
    await w.flush();
    expect(await readLivePrices(redis, ["tokZ", "tokW"])).toEqual(
      new Map([
        ["tokZ", 300_000n],
        ["tokW", 500_000n],
      ]),
    );
    w.dropPrice("tokZ");
    now += LIVE_TTL_MS; // the periodic refresh re-sends what is still tracked
    await w.flush();
    expect(await redis.hexists(KEYS.livePrices, "tokZ")).toBe(0);
    expect(await readLivePrices(redis, ["tokW"], now)).toEqual(new Map([["tokW", 500_000n]]));
    await redis.hdel(KEYS.livePrices, "tokW");
  });
});
