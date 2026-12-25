import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { downsampleEquity } from "../../src/db/downsample.js";
import { call, login, redisClient, startApi, type TestApi } from "./helpers.js";

/**
 * Equity downsampling: 5 s points older than 2 h → last point per minute, older than 7 d → per 15 minutes,
 * ledger points are kept; the equity series keeps ledger points through its own thinning.
 */
let api: TestApi;
let redis: Redis;
let cookie: string;
const ACCOUNT = randomUUID();
const BOT = randomUUID();
const NOW = new Date();
const MIN = 60_000;
/** A minute boundary 3 h ago: 36 points 5 s apart fill three whole minutes. */
const OLD = Math.floor((NOW.getTime() - 3 * 3_600_000) / MIN) * MIN;
/** A 15-minute boundary 8 days ago. */
const ANCIENT = Math.floor((NOW.getTime() - 8 * 86_400_000) / (15 * MIN)) * (15 * MIN);
const LEDGER_TS = OLD + 20_000;

type Row = { ts: Date; resolution: string; equity_micros: bigint };
const rows = async () =>
  (
    await api.ctx.db.execute<Row>(
      sql`select ts, resolution, equity_micros from equity_points where bot_id = ${BOT} order by ts`,
    )
  ).map((r) => ({
    t: new Date(r.ts).getTime(),
    resolution: r.resolution,
    equity: BigInt(r.equity_micros),
  }));

beforeAll(async () => {
  redis = redisClient();
  await redis.flushall();
  api = await startApi();
  const db = api.ctx.db;
  const iso = (t: number) => new Date(t).toISOString();
  await db.execute(
    sql`select astra_ensure_partitions('equity_points', ${iso(ANCIENT - 86_400_000)}::timestamptz, ${iso(NOW.getTime() + 86_400_000)}::timestamptz, 'month')`,
  );
  await db.execute(sql`insert into accounts (id, name, wallet_address, wallet_type, signer_address, secrets, secrets_mask)
    values (${ACCOUNT}, 'Downsample', '0x0000000000000000000000000000000000000002', 'EOA', '0x0000000000000000000000000000000000000002',
            '\\x00'::bytea, '{"privateKey":"…0000","relayerApiKey":"…0000"}'::jsonb)`);
  await db.execute(sql`insert into bots (id, name, account_id, strategy_id, strategy_version, params, risk)
    values (${BOT}, 'Downsample bot', ${ACCOUNT}, 'test', '1', '{}'::jsonb, '{}'::jsonb)`);
  await db.execute(sql`insert into budget_ledger (id, bot_id, type, amount_micros, capital_after_micros, ts, command_id)
    values (${randomUUID()}, ${BOT}, 'top_up', 1000000, 11000000, ${iso(LEDGER_TS)}, ${randomUUID()})`);
  const point = (t: number, equity: number, resolution = "5s") =>
    db.execute(sql`insert into equity_points (bot_id, ts, equity_micros, capital_micros, resolution)
      values (${BOT}, ${iso(t)}, ${equity}, 10000000, ${resolution})`);
  for (let k = 0; k < 36; k++) await point(OLD + k * 5_000, 10_000_000 + k);
  for (let k = 0; k < 12; k++) await point(NOW.getTime() - 10 * MIN + k * 5_000, 20_000_000 + k);
  await point(ANCIENT + MIN, 1, "1m");
  await point(ANCIENT + 7 * MIN, 2, "1m");
  await point(ANCIENT + 14 * MIN, 3);
  cookie = await login(api);
});

afterAll(async () => {
  if (api) {
    const db = api.ctx.db;
    await db.execute(sql`delete from equity_points where bot_id = ${BOT}`);
    await db.execute(sql`delete from budget_ledger where bot_id = ${BOT}`);
    await db.execute(sql`delete from bots where id = ${BOT}`);
    await db.execute(sql`delete from accounts where id = ${ACCOUNT}`);
    await api.close();
  }
  await redis?.quit();
});

describe("equity downsampling", () => {
  it("keeps the last point per minute past 2 h and per 15 minutes past 7 d, and every ledger point", async () => {
    expect(await downsampleEquity(api.ctx.db, NOW)).toEqual({ deleted1m: 32, deleted15m: 2 });
    const after = await rows();
    expect(after.filter((r) => r.t < NOW.getTime() - 86_400_000)).toEqual([
      { t: ANCIENT + 14 * MIN, resolution: "15m", equity: 3n },
    ]);
    expect(after.filter((r) => r.t >= OLD && r.t < OLD + 3 * MIN)).toEqual([
      { t: LEDGER_TS, resolution: "1m", equity: 10_000_004n },
      { t: OLD + 55_000, resolution: "1m", equity: 10_000_011n },
      { t: OLD + MIN + 55_000, resolution: "1m", equity: 10_000_023n },
      { t: OLD + 2 * MIN + 55_000, resolution: "1m", equity: 10_000_035n },
    ]);
    // Recent 5 s points are untouched.
    expect(after.filter((r) => r.t > NOW.getTime() - 3_600_000)).toHaveLength(12);
    expect(after.filter((r) => r.t > NOW.getTime() - 3_600_000).every((r) => r.resolution === "5s")).toBe(true);
  });

  it("is idempotent", async () => {
    const before = await rows();
    expect(await downsampleEquity(api.ctx.db, NOW)).toEqual({ deleted1m: 0, deleted15m: 0 });
    expect(await rows()).toEqual(before);
  });

  it("the equity series keeps ledger points through its own thinning", async () => {
    const r = await call(api, "GET", `/api/v1/bots/${BOT}/equity?period=all`, { cookie });
    expect(r.status).toBe(200);
    const ts = (r.body as { ts: string }[]).map((p) => new Date(p.ts).getTime());
    expect(ts).toContain(LEDGER_TS);
    expect(ts).toContain(ANCIENT + 14 * MIN);
    expect(ts.at(-1)).toBe(NOW.getTime() - 10 * MIN + 55_000);
    expect(ts).not.toContain(OLD + 55_000); // not the last point of its day
  });
});
