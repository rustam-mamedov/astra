/**
 * Market lifecycle in the replay. A Crypto Up/Down Momentum bot on the BTC 15m series rolls over from one window to
 * the next; a Favorite Near Resolution bot buys the favourite, the market resolves Yes and the winning shares are
 * redeemed (sim redeem is instant): resolution and redeem logs, a `redeem` trade, the "Market resolved" notification
 * and the credited cash.
 */
import { fromDec, toDec, type Bot, type Notification } from "@astra/shared";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Client, FAV_MARKET, RISK, startStack, waitFor, type Stack } from "./harness.js";

let st: Stack;
let c: Client;
beforeAll(async () => {
  // 2×: the BTC window rolls over ~60 s in, the favourite (second scan, ~30 s) resolves ~108 s in.
  st = await startStack({ speed: 2 });
  c = new Client(st);
});
afterAll(() => st?.close());

const FAV_PARAMS = {
  minProbability: "0.92",
  maxHoursToResolution: "24",
  maxPositionUsd: "25",
  exitBelowPrice: "0.8",
  sideSelection: "favorite_only",
};
const MOMENTUM_PARAMS = {
  entryWindowSec: 180,
  minMovePct: "0.3",
  maxEntryPrice: "0.85",
  orderSizeUsd: "10",
  takeProfitPrice: "0.97",
  maxEntriesPerMarket: 1,
  direction: "momentum",
};

async function create(input: Record<string, unknown>): Promise<string> {
  const r = await c.createBot({ accountId: st.accountId, initialBudget: "100", risk: RISK, ...input }, true);
  expect(r.status).toBe(200);
  return (r.body as Bot).id;
}

it("rollover of a series bot; resolution and redeem of a favourite", async () => {
  const momentum = await create({
    name: "BTC momentum",
    strategyId: "crypto-updown-momentum",
    marketIds: ["10192"],
    params: MOMENTUM_PARAMS,
  });
  const fav = await create({
    name: "Favourite",
    strategyId: "favorite-near-resolution",
    marketIds: [FAV_MARKET],
    params: FAV_PARAMS,
  });

  // Rollover to the next 15-minute window (DEBUG, MARKET).
  const roll = await waitFor(async () => {
    const l = (await c.logs(momentum)).find((x) => x.message.includes("rolled over"));
    expect(l).toBeDefined();
    return l!;
  }, 120_000);
  expect(roll).toMatchObject({ level: "DEBUG", category: "MARKET" });
  expect(roll.message).toMatch(/^BTC Up\/Down 15m rolled over to market ending \d\d:\d\d UTC$/);
  expect((await c.bot(momentum)).status).toBe("running");

  // The favourite entered, then resolved Yes and was redeemed.
  const logs = await waitFor(async () => {
    const l = await c.logs(fav);
    expect(l.some((x) => x.message.startsWith("Market resolved: Yes won. Redeemed "))).toBe(true);
    return l;
  }, 150_000);
  expect(logs.some((l) => l.category === "TRADE" && l.message.startsWith("Filled"))).toBe(true);
  expect(logs.find((l) => l.message.startsWith("Market resolved: Yes won — redeeming "))).toMatchObject({
    level: "INFO",
  });
  const redeemed = logs.find((l) => l.message.startsWith("Market resolved: Yes won. Redeemed "))!;
  expect(redeemed.message).toMatch(/^Market resolved: Yes won\. Redeemed [\d.,]+ shares → \+\$[\d.,]+$/);

  const trades = await c.trades(fav);
  const redeem = trades.find((t) => t.kind === "redeem");
  expect(redeem).toBeDefined();
  expect(trades.some((t) => t.kind === "resolution")).toBe(true);

  const n = await waitFor(async () => {
    const x = (await c.ok<Notification[]>("GET", "/notifications")).find((y) => y.title === "Market resolved");
    expect(x).toBeDefined();
    return x!;
  }, 10_000);
  expect(n).toMatchObject({ severity: "info", link: `/bots/${fav}` });
  expect(n.message).toMatch(/: Yes won\. Favourite redeemed \+\$[\d.,]+\.$/);

  // No open position is left; the payout is back in the bot's cash: budget − buys (with fees) + sells + payout.
  let cash = 100_000_000n + fromDec(redeem!.amount);
  for (const t of trades) {
    if (t.kind !== "fill") continue;
    cash += t.side === "BUY" ? -(fromDec(t.amount) + fromDec(t.fee)) : fromDec(t.amount) - fromDec(t.fee);
  }
  expect(fromDec(redeem!.amount)).toBeGreaterThan(0n);
  await waitFor(async () => {
    const m = (await c.bot(fav)).metrics;
    expect(m.openPositions).toBe(0);
    expect(m.openOrders).toBe(0);
    expect(m.pendingRedemption).toBe("0");
    expect(m.cash).toBe(toDec(cash));
  }, 10_000);
}, 300_000);
