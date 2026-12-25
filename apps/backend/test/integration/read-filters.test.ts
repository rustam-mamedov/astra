import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, login, redisClient, startApi, type TestApi } from "./helpers.js";

/**
 * Server-side filters shared with the mock (`@astra/shared`): trades `kind` (page, `summary`, export)
 * and the log search over the message and the JSON `context` (`logMatchesSearch`).
 */
let api: TestApi;
let redis: Redis;
let cookie: string;
const ACCOUNT = randomUUID();
const BOT = randomUUID();

beforeAll(async () => {
  redis = redisClient();
  await redis.flushall();
  api = await startApi();
  const db = api.ctx.db;
  const now = Date.now();
  const ts = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
  await db.execute(sql`insert into accounts (id, name, wallet_address, wallet_type, signer_address, secrets, secrets_mask)
    values (${ACCOUNT}, 'Filters', '0x0000000000000000000000000000000000000001', 'EOA', '0x0000000000000000000000000000000000000001',
            '\\x00'::bytea, '{"privateKey":"…0000","relayerApiKey":"…0000"}'::jsonb)`);
  await db.execute(sql`insert into bots (id, name, account_id, strategy_id, strategy_version, params, risk)
    values (${BOT}, 'Filters bot', ${ACCOUNT}, 'test', '1', '{}'::jsonb, '{}'::jsonb)`);
  const trade = (kind: string, minAgo: number, amount: bigint, fee: bigint) =>
    db.execute(sql`insert into trades (id, bot_id, account_id, market_id, token_id, outcome, position_id, kind, side,
        exchange_trade_id, exchange_order_id, price_micros, shares_micros, amount_micros, fee_micros, ts)
      values (${randomUUID()}, ${BOT}, ${ACCOUNT}, 'm1', 't1', 'Yes', ${kind === "fill" ? null : randomUUID()}, ${kind},
        ${kind === "fill" ? "BUY" : null}, ${kind === "fill" ? randomUUID() : null}, ${kind === "fill" ? "0xorder" : null}, 500000, 2000000, ${amount}, ${fee}, ${ts(minAgo)})`);
  await trade("fill", 5, 1_000_000n, 10_000n);
  await trade("fill", 4, 2_000_000n, 20_000n);
  await trade("resolution", 3, 3_000_000n, 0n);
  await trade("redeem", 2, 3_000_000n, 0n);
  const log = (minAgo: number, message: string, context: object | null) =>
    db.execute(sql`insert into bot_logs (id, bot_id, ts, level, category, message, context)
      values (${randomUUID()}, ${BOT}, ${ts(minAgo)}, 'INFO', 'STRATEGY', ${message}, ${context ? JSON.stringify(context) : null}::jsonb)`);
  await log(3, "Order placed", { orderId: "ord-XYZ-1" });
  await log(2, "Signal evaluated", null);
  await log(1, "Tick 50%_done", { note: "plain" });
  cookie = await login(api);
});

afterAll(async () => {
  if (api) {
    const db = api.ctx.db;
    await db.execute(sql`delete from bot_logs where bot_id = ${BOT}`);
    await db.execute(sql`delete from trades where bot_id = ${BOT}`);
    await db.execute(sql`delete from bots where id = ${BOT}`);
    await db.execute(sql`delete from accounts where id = ${ACCOUNT}`);
    await api.close();
  }
  await redis?.quit();
});

describe("trades kind filter", () => {
  it.each([
    ["", 4, ["redeem", "resolution", "fill", "fill"], { count: 4, volume: "3", fees: "0.03" }],
    ["?kind=fill", 2, ["fill", "fill"], { count: 2, volume: "3", fees: "0.03" }],
    ["?kind=settlement", 2, ["redeem", "resolution"], { count: 2, volume: "0", fees: "0" }],
  ])("GET trades%s", async (qs, n, kinds, summary) => {
    const r = await call(api, "GET", `/api/v1/bots/${BOT}/trades${qs}`, { cookie });
    expect(r.status).toBe(200);
    const body = r.body as { items: { kind: string }[]; summary: Record<string, unknown> };
    expect(body.items).toHaveLength(n);
    expect(body.items.map((t) => t.kind)).toEqual(kinds);
    expect(body.summary).toMatchObject(summary);
  });

  it("rejects an unknown kind", async () => {
    expect((await call(api, "GET", `/api/v1/bots/${BOT}/trades?kind=redeem`, { cookie })).status).toBe(400);
  });

  it("exports only trades of the requested kind", async () => {
    const r = await fetch(`${api.base}/api/v1/bots/${BOT}/export/trades.csv?tradeKind=settlement`, {
      headers: { cookie },
    });
    expect(r.status).toBe(200);
    const lines = (await r.text()).trim().split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines.slice(1).map((l) => l.split(",")[2])).toEqual(["redeem", "resolution"]);
    // The bot's mode is the last column.
    expect(lines[0]!.split(",").at(-1)).toBe("mode");
    expect(lines.slice(1).map((l) => l.split(",").at(-1))).toEqual(["live", "live"]);
  });
});

describe("log search", () => {
  const search = async (q: string) => {
    const r = await call(api, "GET", `/api/v1/bots/${BOT}/logs?search=${encodeURIComponent(q)}`, { cookie });
    expect(r.status).toBe(200);
    return (r.body as { items: { message: string }[] }).items.map((l) => l.message);
  };

  it("matches the message case-insensitively", async () => {
    expect(await search("signal")).toEqual(["Signal evaluated"]);
  });

  it("matches the JSON context", async () => {
    expect(await search("ord-xyz")).toEqual(["Order placed"]);
    expect(await search('"note"')).toEqual(["Tick 50%_done"]);
  });

  it("treats LIKE wildcards literally", async () => {
    expect(await search("50%_")).toEqual(["Tick 50%_done"]);
    expect(await search("%")).toEqual(["Tick 50%_done"]);
  });

  it("filters the logs export the same way", async () => {
    const r = await fetch(`${api.base}/api/v1/bots/${BOT}/export/logs.json?search=ord-xyz`, { headers: { cookie } });
    expect(((await r.json()) as { message: string; mode: string }[]).map((l) => [l.message, l.mode])).toEqual([
      ["Order placed", "live"],
    ]);
  });
});
