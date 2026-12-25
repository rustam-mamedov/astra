/**
 * Bot logs (pagination, filters, search, export) and analytics (leaderboard period metrics, ROI series, Overview
 * equity) against the full stack in sim replay. Bot "Trader" runs the Spread Market Maker, is stopped with close and
 * topped up; bot "Veteran" is idle and gets one equity point from two days ago, so a 24 h period starts from a base
 * for it and not for "Trader" (created mid-period).
 */
import {
  fromDec,
  type AggregatedEquityPoint,
  type Bot,
  type BotLog,
  type BotMarker,
  type BudgetLedgerEntry,
  type EquityPoint,
  type Page,
  type PeriodMetrics,
  type RoiPoint,
} from "@astra/shared";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, mmInput, startStack, waitFor, type Stack } from "./harness.js";

let st: Stack;
let c: Client;
let trader = "";
let veteran = "";
/** Trader's total PnL once flat, before the top up. */
let pnlBefore = 0n;
let ledgerTs = "";

const DAY = 86_400_000;
const approx = (a: string, b: number) => expect(Math.abs(Number(a) - b)).toBeLessThan(1e-6);

async function allLogs(id: string, q: string, limit: number): Promise<BotLog[]> {
  const out: BotLog[] = [];
  let cursor: string | null = null;
  do {
    const page: Page<BotLog> = await c.ok<Page<BotLog>>(
      "GET",
      `/bots/${id}/logs?limit=${limit}${q}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    expect(page.items.length).toBeLessThanOrEqual(limit);
    out.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

async function download(path: string): Promise<{ status: number; type: string; disposition: string; text: string }> {
  const r = await fetch(`${st.api.base}/api/v1${path}`, { headers: { cookie: st.cookie } });
  return {
    status: r.status,
    type: r.headers.get("content-type") ?? "",
    disposition: r.headers.get("content-disposition") ?? "",
    text: await r.text(),
  };
}

beforeAll(async () => {
  st = await startStack();
  c = new Client(st);
  veteran = ((await c.createBot(mmInput(st.accountId, "Veteran"), false)).body as Bot).id;
  const old = new Date(Date.now() - 2 * DAY).toISOString();
  await st.api.ctx.db.execute(
    sql`select astra_ensure_partitions('equity_points', ${old}::timestamptz, now(), 'month')`,
  );
  // Equity 95 on capital 100: a PnL of −5 two days ago.
  await st.api.ctx.db.execute(sql`insert into equity_points (bot_id, ts, equity_micros, capital_micros, resolution)
    values (${veteran}, ${old}, 95000000, 100000000, '1m')`);

  const r = await c.createBot(mmInput(st.accountId, "Trader"), true);
  expect(r.status).toBe(200);
  trader = (r.body as Bot).id;
  await waitFor(async () => {
    expect((await c.trades(trader)).length).toBeGreaterThan(1);
    expect((await c.logs(trader)).length).toBeGreaterThan(20);
  }, 120_000);
  await c.ok<Bot>("POST", `/bots/${trader}/stop`, { mode: "close" });
  await waitFor(async () => {
    const b = await c.bot(trader);
    expect(b.status).toBe("stopped");
    expect(b.metrics.openOrders).toBe(0);
    expect(b.metrics.openPositions).toBe(0);
  }, 60_000);
  // Flat: the equity is the cash and no longer moves with the book.
  pnlBefore = fromDec((await c.bot(trader)).metrics.totalPnl);
  await c.ok<Bot>("POST", `/bots/${trader}/top-up`, { amount: "10" }, crypto.randomUUID());
  await waitFor(async () => expect((await c.bot(trader)).metrics.capital).toBe("110"));
  const ledger = await c.ok<BudgetLedgerEntry[]>("GET", `/bots/${trader}/ledger`);
  ledgerTs = ledger.find((l) => l.type === "top_up" && l.amount === "10")!.ts;
}, 240_000);

afterAll(async () => {
  await st?.close();
});

describe("logs: pagination, filters, search, export", () => {
  it("walks every log once through the cursor, newest first", async () => {
    const paged = await allLogs(trader, "", 7);
    expect(paged.length).toBeGreaterThan(20);
    expect(new Set(paged.map((l) => l.id)).size).toBe(paged.length);
    for (let i = 1; i < paged.length; i++) {
      const [a, b] = [paged[i - 1]!, paged[i]!];
      expect(a.ts > b.ts || (a.ts === b.ts && a.id > b.id)).toBe(true);
    }
    // Same set as one big page, and nothing of the other bot.
    const whole = await allLogs(trader, "", 200);
    expect(whole.map((l) => l.id)).toEqual(paged.map((l) => l.id));
    expect(paged.every((l) => l.botId === trader)).toBe(true);
    expect((await c.req("GET", `/bots/${trader}/logs?cursor=not-a-cursor`)).status).toBe(400);
  });

  it("filters by level, category and period, and searches the message and context", async () => {
    const all = await allLogs(trader, "", 200);
    const info = await allLogs(trader, "&levels=INFO", 50);
    expect(info.length).toBeGreaterThan(0);
    expect(info.every((l) => l.level === "INFO")).toBe(true);
    expect(info.length).toBe(all.filter((l) => l.level === "INFO").length);

    const cats = await allLogs(trader, "&categories=ORDER,TRADE", 50);
    expect(new Set(cats.map((l) => l.category))).toEqual(new Set(["ORDER", "TRADE"]));
    expect(cats.length).toBe(all.filter((l) => l.category === "ORDER" || l.category === "TRADE").length);

    const both = await allLogs(trader, "&levels=INFO&categories=SYSTEM", 50);
    expect(both.every((l) => l.level === "INFO" && l.category === "SYSTEM")).toBe(true);
    expect(both.some((l) => l.event === "started")).toBe(true);

    // Case-insensitive, over the message or the JSON context.
    const placed = await allLogs(trader, "&search=PLACED", 50);
    expect(placed.length).toBeGreaterThan(0);
    expect(
      placed.every((l) => `${l.message} ${JSON.stringify(l.context ?? {})}`.toLowerCase().includes("placed")),
    ).toBe(true);
    expect(placed.length).toBe(
      all.filter((l) => `${l.message} ${JSON.stringify(l.context ?? {})}`.toLowerCase().includes("placed")).length,
    );
    // LIKE wildcards are literal.
    expect(await allLogs(trader, "&search=%25_%25", 50)).toHaveLength(
      all.filter((l) => `${l.message} ${JSON.stringify(l.context ?? {})}`.includes("%_%")).length,
    );
    expect(await allLogs(trader, "&search=no-such-text-anywhere", 50)).toHaveLength(0);

    expect((await allLogs(trader, "&period=1h", 200)).map((l) => l.id)).toEqual(all.map((l) => l.id));
    expect((await c.req("GET", `/bots/${trader}/logs?levels=LOUD`)).status).toBe(400);
    expect((await c.req("GET", `/bots/${trader}/logs?search=${"x".repeat(201)}`)).status).toBe(400);
  });

  it("exports the filtered logs as JSON and CSV, and the trades as CSV", async () => {
    const q = "categories=ORDER&search=placed";
    const expected = await allLogs(trader, `&${q}`, 200);
    expect(expected.length).toBeGreaterThan(0);

    const json = await download(`/bots/${trader}/export/logs.json?${q}`);
    expect(json.status).toBe(200);
    expect(json.type).toContain("application/json");
    expect(json.disposition).toMatch(/^attachment; filename=".+\.json"$/);
    expect((JSON.parse(json.text) as BotLog[]).map((l) => l.id)).toEqual(expected.map((l) => l.id));

    const csv = await download(`/bots/${trader}/export/logs.csv?${q}`);
    expect(csv.status).toBe(200);
    expect(csv.type).toContain("text/csv");
    const rows = csv.text.trimEnd().split(/\r?\n/);
    expect(rows[0]).toBe("ts,id,level,category,event,message,context,mode");
    expect(rows).toHaveLength(expected.length + 1);
    expect(rows[1]).toContain(expected[0]!.id);

    const trades = await c.trades(trader);
    const tcsv = await download(`/bots/${trader}/export/trades.csv`);
    expect(tcsv.status).toBe(200);
    expect(tcsv.text.trimEnd().split(/\r?\n/)).toHaveLength(trades.length + 1);
    expect((await download(`/bots/${trader}/export/orders.csv`)).status).toBe(404);
  });
});

describe("leaderboard, period metrics, ROI series, Overview", () => {
  const metrics = async (period: string) => {
    const list = await c.ok<PeriodMetrics[]>("GET", `/leaderboard/period-metrics?period=${period}`);
    return { t: list.find((m) => m.botId === trader)!, v: list.find((m) => m.botId === veteran)! };
  };

  it("the top up is not PnL, and a bot created mid-period counts from its first point", async () => {
    const bot = await c.bot(trader);
    expect(fromDec(bot.metrics.totalPnl)).toBe(pnlBefore);
    for (const period of ["24h", "7d", "all"]) {
      const { t } = await metrics(period);
      expect(fromDec(t.pnl)).toBe(pnlBefore);
      approx(t.roi, Number(bot.metrics.totalPnl) / 110);
      expect(fromDec(t.maxDrawdownUsd)).toBeGreaterThanOrEqual(0n);
    }
  });

  it("a period starting after a base point measures from that base", async () => {
    // Veteran never traded: PnL 0 now, −5 two days ago.
    expect((await metrics("24h")).v).toMatchObject({ pnl: "5", roi: "0.05", maxDrawdownUsd: "0" });
    expect((await metrics("7d")).v).toMatchObject({ pnl: "0", roi: "0" });
    expect((await metrics("all")).v).toMatchObject({ pnl: "0", roi: "0" });
  });

  it("ROI series of the requested bots, flat across the top up", async () => {
    const series = await c.ok<Record<string, RoiPoint[]>>(
      "GET",
      `/leaderboard/roi-series?ids=${trader},${veteran}&period=24h`,
    );
    expect(Object.keys(series).sort()).toEqual([trader, veteran].sort());
    const pts = series[trader]!;
    expect(pts.length).toBeGreaterThan(0);
    const atTopUp = pts.find((p) => p.ts === ledgerTs);
    expect(atTopUp, "the ledger point stays in the series").toBeDefined();
    approx(atTopUp!.roi, Number(pnlBefore) / 1e6 / 110);
    approx(pts.at(-1)!.roi, Number(pnlBefore) / 1e6 / 110);
    // Veteran opens the period at 0 (its base from two days ago); its only point in the period is its creation
    // (equity 100): +5 over that base.
    expect(series[veteran]!.map((p) => p.roi)).toEqual(["0", "0.05"]);
    // The bot's own equity series opens at the period start with the base, so period PnL = last − first (+5).
    const eq = await c.ok<EquityPoint[]>("GET", `/bots/${veteran}/equity?period=24h`);
    expect(eq[0]).toMatchObject({ equity: "95", capital: "100" });
    expect(Math.abs(new Date(eq[0]!.ts).getTime() - (Date.now() - DAY))).toBeLessThan(10_000);
    expect((await c.req("GET", `/leaderboard/roi-series?ids=${trader}&period=2y`)).status).toBe(400);
    expect(
      (
        await c.req(
          "GET",
          `/leaderboard/roi-series?ids=${Array.from({ length: 101 }, () => trader).join(",")}&period=24h`,
        )
      ).status,
    ).toBe(400);
  });

  it("Overview equity sums the bots from the period start, with top up and stop markers", async () => {
    const now = Date.now();
    const agg = await c.ok<AggregatedEquityPoint[]>("GET", "/overview/equity?period=24h");
    expect(agg.length).toBeGreaterThan(2);
    // Veteran's base opens the period; Trader has no point yet at its start.
    expect(Math.abs(new Date(agg[0]!.ts).getTime() - (now - DAY))).toBeLessThan(10_000);
    expect(agg[0]).toMatchObject({ equity: "95", capital: "100" });
    const lastOf = async (id: string) => (await c.ok<EquityPoint[]>("GET", `/bots/${id}/equity?period=all`)).at(-1)!;
    const [lt, lv] = [await lastOf(trader), await lastOf(veteran)];
    const last = agg.at(-1)!;
    expect(fromDec(last.equity)).toBe(fromDec(lt.equity) + fromDec(lv.equity));
    expect(fromDec(last.capital)).toBe(fromDec(lt.capital) + fromDec(lv.capital));
    // One-minute buckets for 24 h.
    for (let i = 2; i < agg.length - 1; i++)
      expect(new Date(agg[i]!.ts).getTime() - new Date(agg[i - 1]!.ts).getTime()).toBe(60_000);

    const markers = await c.ok<BotMarker[]>("GET", `/overview/markers?period=24h&botIds=${trader}`);
    expect(markers.find((m) => m.kind === "top_up")).toMatchObject({ botId: trader, amount: "10" });
    expect(markers.some((m) => m.kind === "stopped")).toBe(true);
    expect(markers.every((m) => m.botId === trader)).toBe(true);
  });
});
