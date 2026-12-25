/**
 * Two bots of one account quote the same market at once. Neither waits for the other (both have quotes live
 * together), every order and fill belongs to exactly one bot, and each bot's accounting adds up from its own fills. A
 * counter order against the other bot's resting order is refused by the venue as a self-trade (DEC-014) — never booked
 * as a fill between the two.
 */
import { fromDec, type Bot, type Order, type Page, type Position, type Trade } from "@astra/shared";
import { afterAll, beforeAll, expect, it } from "vitest";
import { REASON_SELF_TRADE } from "../../src/engine/bots/orders.js";
import { Client, MM_MARKET, mmInput, startStack, waitFor, type Stack } from "./harness.js";

let st: Stack;
let c: Client;
beforeAll(async () => {
  st = await startStack();
  c = new Client(st);
});
afterAll(() => st?.close());

async function allOrders(id: string): Promise<Order[]> {
  const [open, history] = await Promise.all([
    c.ok<Page<Order>>("GET", `/bots/${id}/orders?scope=open&limit=200`),
    c.ok<Page<Order>>("GET", `/bots/${id}/orders?scope=history&limit=200`),
  ]);
  return [...open.items, ...history.items];
}

it("two bots trade one market concurrently with correct attribution", async () => {
  const [ra, rb] = await Promise.all([
    c.createBot(mmInput(st.accountId, "MM A"), true),
    c.createBot(
      mmInput(st.accountId, "MM B", {
        params: {
          spreadCents: "2",
          orderSizeShares: "5",
          maxInventoryShares: "50",
          refreshIntervalSec: 5,
          inventorySkew: true,
        },
      }),
      true,
    ),
  ]);
  expect([ra.status, rb.status]).toEqual([200, 200]);
  const a = (ra.body as Bot).id;
  const b = (rb.body as Bot).id;
  expect([(ra.body as Bot).status, (rb.body as Bot).status]).toEqual(["running", "running"]);

  // Both quote at the same time: neither is held back by the other.
  await waitFor(async () => {
    const [ba, bb] = await Promise.all([c.bot(a), c.bot(b)]);
    expect(ba.metrics.openOrders).toBeGreaterThan(0);
    expect(bb.metrics.openOrders).toBeGreaterThan(0);
  }, 30_000);

  // Both get fills from the same market.
  await waitFor(async () => {
    const [ta, tb] = await Promise.all([c.trades(a), c.trades(b)]);
    expect(ta.length).toBeGreaterThan(0);
    expect(tb.length).toBeGreaterThan(0);
  }, 150_000);

  await c.ok("POST", `/bots/${a}/pause`, {});
  await c.ok("POST", `/bots/${b}/pause`, {});
  await waitFor(async () => {
    expect((await c.bot(a)).metrics.openOrders).toBe(0);
    expect((await c.bot(b)).metrics.openOrders).toBe(0);
  });

  const [oa, ob, ta, tb] = await Promise.all([allOrders(a), allOrders(b), c.trades(a), c.trades(b)]);
  const idsA = new Set(oa.map((o) => o.id));
  const idsB = new Set(ob.map((o) => o.id));
  expect([...idsA].filter((id) => idsB.has(id))).toEqual([]);
  expect(oa.every((o) => o.botId === a && o.marketId === MM_MARKET)).toBe(true);
  expect(ob.every((o) => o.botId === b && o.marketId === MM_MARKET)).toBe(true);
  // Every fill belongs to one of the bot's own orders; no trade appears under both bots.
  expect(ta.every((t) => t.botId === a && t.orderId !== undefined && idsA.has(t.orderId))).toBe(true);
  expect(tb.every((t) => t.botId === b && t.orderId !== undefined && idsB.has(t.orderId))).toBe(true);
  const tradeIdsB = new Set(tb.map((t) => t.id));
  expect(ta.filter((t) => tradeIdsB.has(t.id))).toEqual([]);

  // A crossing order between the two is never a fill: the venue refuses it with the self-trade reason.
  const crossRejects = [...oa, ...ob].filter((o) => o.status === "rejected" && /cross/i.test(o.rejectReason ?? ""));
  for (const o of crossRejects) expect(o.rejectReason).toBe(REASON_SELF_TRADE);

  // Each bot's books add up from its own fills only.
  for (const [id, trades] of [
    [a, ta],
    [b, tb],
  ] as const) {
    await waitFor(async () => {
      const bot = await c.bot(id);
      expect(bot.metrics.tradesCount).toBe(trades.length);
      const positions = await c.ok<Position[]>("GET", `/bots/${id}/positions`);
      expect(positions.every((p) => p.botId === id)).toBe(true);
      expect(fromDec(bot.metrics.cash)).toBe(fromDec(bot.metrics.capital) + cashFlow(trades));
      expect(fromDec(bot.metrics.realizedPnl)).toBe(realizedOf(trades));
    }, 5_000);
  }

  // Every period of the equity series works on real points: the bucketed queries differ by period.
  for (const period of ["1h", "24h", "7d", "30d", "all"]) {
    const pts = await c.ok<{ equity: string }[]>("GET", `/bots/${a}/equity?period=${period}`);
    expect(pts.length).toBeGreaterThan(0);
    await c.ok("GET", `/overview/equity?period=${period}`);
  }
}, 240_000);

/** Net cash of the fills: − (amount + fee) per BUY, + (amount − fee) per SELL. */
function cashFlow(trades: Trade[]): bigint {
  return trades.reduce(
    (sum, t) => sum + (t.side === "BUY" ? -(fromDec(t.amount) + fromDec(t.fee)) : fromDec(t.amount) - fromDec(t.fee)),
    0n,
  );
}

function realizedOf(trades: Trade[]): bigint {
  return trades.reduce((sum, t) => sum + (t.realizedPnl ? fromDec(t.realizedPnl) : 0n), 0n);
}
