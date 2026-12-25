/**
 * Stop-loss. A Favorite Near Resolution bot buys the fixture's favorite at the ask; the mark (book mid) sits below its
 * entry, so a $0.05 stop-loss fires: the bot pauses with `stop_loss`, Start / Resume are refused until the limit is
 * raised in Settings.
 */
import type { Bot } from "@astra/shared";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Client, FAV_MARKET, RISK, startStack, waitFor, type Stack } from "./harness.js";

let st: Stack;
let c: Client;
beforeAll(async () => {
  // Half speed: at replay second 60 the favourite moves to the 0.001 tick and its mid starts to drift up, after which
  // the mark sits within a tenth of a cent of the entry and the breach may clear before Resume is tried. At 0.5×
  // that is two minutes after start, well after the entry (second scan, ~30 s) and the checks below.
  st = await startStack({ speed: 0.5 });
  c = new Client(st);
});
afterAll(() => st?.close());

const PARAMS = {
  minProbability: "0.92",
  maxHoursToResolution: "24",
  maxPositionUsd: "25",
  exitBelowPrice: "0.8",
  sideSelection: "favorite_only",
};
const error = (b: unknown) => (b as { error: { code: string; message: string } }).error;

it("stop-loss pauses the bot and blocks Start / Resume until the limit is raised", async () => {
  const r = await c.createBot(
    {
      name: "Fav stop-loss",
      accountId: st.accountId,
      initialBudget: "100",
      strategyId: "favorite-near-resolution",
      marketIds: [FAV_MARKET],
      params: PARAMS,
      risk: { ...RISK, stopLoss: { type: "usd", value: "0.05", action: "pause" } },
    },
    true,
  );
  expect(r.status).toBe(200);
  const id = (r.body as Bot).id;

  // The strategy scans every 30 s; the first entry comes with the second scan.
  const b = await waitFor(async () => {
    const x = await c.bot(id);
    expect(x.status).toBe("paused");
    return x;
  }, 90_000);
  expect(b.statusReason).toBe("stop_loss");
  // Metrics come from the live snapshot (≤ 4 / s) and may trail the persisted status by a flush.
  await waitFor(async () => {
    const m = (await c.bot(id)).metrics;
    expect(m.tradesCount).toBeGreaterThan(0);
    expect(m.openOrders).toBe(0);
    expect(m.openPositions).toBeGreaterThan(0);
    expect(m.totalPnl.startsWith("-")).toBe(true);
  }, 5_000);

  await waitFor(async () => {
    const logs = await c.logs(id);
    expect(logs.some((l) => l.category === "TRADE" && l.message.startsWith("Filled"))).toBe(true);
    const sl = logs.find((l) => l.event === "stop_loss");
    expect(sl).toMatchObject({ level: "ERROR", category: "RISK" });
    expect(sl!.message).toMatch(/^Stop-loss triggered: total PnL −\$\d+\.\d\d ≤ −\$0\.05 limit → Pause$/);
  }, 5_000);

  const start = await c.req("POST", `/bots/${id}/start`, {});
  expect(start.status).toBe(409);
  expect(error(start.body).code).toBe("ACTION_NOT_ALLOWED");
  const resume = await c.req("POST", `/bots/${id}/resume`, {});
  expect(resume.status).toBe(409);
  expect(error(resume.body)).toMatchObject({ code: "STOP_LOSS_BREACHED" });
  expect((await c.bot(id)).status).toBe("paused");

  // Raising the limit in Settings lifts the block.
  await c.ok("PUT", `/bots/${id}/settings`, {
    params: PARAMS,
    marketIds: [FAV_MARKET],
    risk: { ...RISK, stopLoss: { type: "usd", value: "50", action: "pause" } },
  });
  expect((await c.ok<Bot>("POST", `/bots/${id}/resume`, {})).status).toBe("running");
}, 150_000);
