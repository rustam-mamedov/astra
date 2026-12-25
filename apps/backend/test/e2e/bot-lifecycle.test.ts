/**
 * The life of a bot against the full stack in sim replay: one Spread Market Maker bot goes through create (with
 * validation), Create & Start, fills, pause / resume, settings, top up / withdraw and both stop modes, while a
 * `socket.io-client` watches its channels. The tests share the bot and run in order.
 */
import { fromDec, type Bot, type BudgetLedgerEntry, type Order, type Page, type RtEvent } from "@astra/shared";
import type { Socket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectSocket } from "../integration/helpers.js";
import { Client, FAV_MARKET, mmInput, startStack, waitFor, type Stack } from "./harness.js";

let st: Stack;
let c: Client;
let socket: Socket;
const events: RtEvent[] = [];
let botId = "";

const code = (b: unknown) => (b as { error: { code: string; message: string } }).error;
const botEvents = (type: string) => events.filter((e) => e.channel === `bot:${botId}` && e.event.type === type);
const statusesSeen = () =>
  events
    .filter((e) => e.channel === "bot:*" && e.event.type === "bot" && e.event.bot.id === botId)
    .map((e) => (e.event as { bot: Bot }).bot.status);

beforeAll(async () => {
  st = await startStack();
  c = new Client(st);
  socket = await connectSocket(st.api, { cookie: st.cookie });
  socket.on("event", (e: RtEvent) => events.push(e));
  await socket.emitWithAck("subscribe", { channel: "bot:*" });
});

afterAll(async () => {
  socket?.close();
  await st?.close();
});

describe("create with validation, Create & Start", () => {
  it("refuses a budget over the unallocated cash, a market outside the strategy list and invalid params", async () => {
    const budget = await c.createBot(mmInput(st.accountId, "Too rich", { initialBudget: "5000" }), true);
    expect(budget.status).toBe(409);
    expect(code(budget.body).code).toBe("INSUFFICIENT_UNALLOCATED");

    const market = await c.createBot(mmInput(st.accountId, "Wrong market", { marketIds: [FAV_MARKET] }), true);
    expect(market.status).toBe(400);
    expect(code(market.body).code).toBe("VALIDATION");

    const params = await c.createBot(
      mmInput(st.accountId, "Bad params", {
        params: {
          spreadCents: "50",
          orderSizeShares: "5",
          maxInventoryShares: "50",
          refreshIntervalSec: 5,
          inventorySkew: false,
        },
      }),
      true,
    );
    expect(params.status).toBe(400);
    expect(code(params.body).code).toBe("VALIDATION");

    expect(await c.ok<Bot[]>("GET", "/bots")).toHaveLength(0);
  });

  it("Create & Start runs the bot: orders, fills and logs", async () => {
    const r = await c.createBot(mmInput(st.accountId, "MM lifecycle"), true);
    expect(r.status).toBe(200);
    const bot = r.body as Bot;
    botId = bot.id;
    expect(bot.status).toBe("running");
    expect(bot.metrics.capital).toBe("100");
    for (const ch of [`bot:${botId}`, `bot:${botId}:logs`]) await socket.emitWithAck("subscribe", { channel: ch });

    const trades = await waitFor(async () => {
      const t = await c.trades(botId);
      expect(t.length).toBeGreaterThan(0);
      return t;
    }, 90_000);
    expect(trades.every((t) => t.botId === botId && t.kind === "fill")).toBe(true);

    await waitFor(async () => {
      const logs = await c.logs(botId);
      expect(logs.some((l) => l.event === "started")).toBe(true);
      expect(logs.some((l) => l.category === "ORDER" && l.message.startsWith("Placed"))).toBe(true);
      expect(logs.some((l) => l.category === "TRADE")).toBe(true);
    }, 5_000);
    // Metrics come from the live snapshot (≤ 4 / s), which may trail the persisted trade by a flush.
    await waitFor(async () => expect((await c.bot(botId)).metrics.tradesCount).toBeGreaterThan(0), 5_000);
  });
});

describe("real-time events over socket.io", () => {
  it("delivers bot, metrics, orders, trades and logs events with a growing seq", async () => {
    await waitFor(() => {
      expect(statusesSeen()).toContain("running");
      expect(events.some((e) => e.channel === "bot:*" && e.event.type === "metrics")).toBe(true);
      expect(botEvents("orders").length).toBeGreaterThan(0);
      expect(botEvents("trades").length).toBeGreaterThan(0);
      expect(botEvents("metrics").length).toBeGreaterThan(0);
      expect(events.some((e) => e.channel === `bot:${botId}:logs` && e.event.type === "logs")).toBe(true);
    }, 30_000);
    // `metrics` is a coalesced snapshot that carries the last seq; every other event takes the next one.
    const seqs = events.filter((e) => e.channel === `bot:${botId}` && e.event.type !== "metrics").map((e) => e.seq.n);
    expect(seqs.length).toBeGreaterThan(1);
    expect(seqs).toEqual(seqs.map((_, i) => seqs[0]! + i));
    expect(new Set(events.filter((e) => e.channel === `bot:${botId}`).map((e) => e.seq.epoch)).size).toBe(1);
    const traded = botEvents("trades").flatMap((e) =>
      (e.event as { upsert: { id: string }[] }).upsert.map((t) => t.id),
    );
    const stored = (await c.trades(botId)).map((t) => t.id);
    expect(stored.filter((id) => traded.includes(id)).length).toBeGreaterThan(0);
  });
});

describe("pause / resume / stop, editing, CONFIG log", () => {
  it("refuses editing and budget changes while running", async () => {
    const edit = await c.req("PUT", `/bots/${botId}/settings`, settings("2"));
    expect(edit.status).toBe(409);
    expect(code(edit.body)).toMatchObject({ code: "ACTION_NOT_ALLOWED", message: "Pause the bot to edit settings" });
    const top = await c.req("POST", `/bots/${botId}/top-up`, { amount: "10" }, crypto.randomUUID());
    expect(top.status).toBe(409);
    expect(code(top.body).code).toBe("ACTION_NOT_ALLOWED");
  });

  it("pause cancels the quotes, settings apply with a CONFIG log, resume trades again", async () => {
    expect((await c.ok<Bot>("POST", `/bots/${botId}/pause`, {})).status).toBe("paused");
    await waitFor(async () => expect((await c.bot(botId)).metrics.openOrders).toBe(0));
    await waitFor(async () =>
      expect((await c.ok<Page<Order>>("GET", `/bots/${botId}/orders?scope=open`)).items).toHaveLength(0),
    );
    await waitFor(async () => expect((await c.logs(botId)).some((l) => l.event === "paused")).toBe(true), 5_000);

    await c.ok("PUT", `/bots/${botId}/settings`, settings("2"));
    await waitFor(async () => {
      const cfg = await c.logs(botId, "&categories=CONFIG");
      expect(
        cfg.some((l) => l.category === "CONFIG" && l.event === "config" && l.message.startsWith("Params changed")),
      ).toBe(true);
    });
    expect((await c.bot(botId)).params.spreadCents).toBe("2");

    const resumed = await c.ok<Bot>("POST", `/bots/${botId}/resume`, {});
    expect(resumed.status).toBe("running");
    await waitFor(async () => expect((await c.bot(botId)).metrics.openOrders).toBeGreaterThan(0), 30_000);
    await waitFor(async () => expect((await c.logs(botId)).some((l) => l.event === "resumed")).toBe(true), 5_000);
  });

  it("Stop keeping positions pauses the bot", async () => {
    const b = await c.ok<Bot>("POST", `/bots/${botId}/stop`, { mode: "pause" });
    expect(b).toMatchObject({ status: "paused", statusReason: "manual" });
    await waitFor(async () => expect((await c.bot(botId)).metrics.openOrders).toBe(0));
  });
});

describe("top up / withdraw and the ledger", () => {
  it("moves money between the account and the bot and records every movement", async () => {
    const before = await c.bot(botId);
    const top = await c.ok<Bot>("POST", `/bots/${botId}/top-up`, { amount: "20" }, crypto.randomUUID());
    expect(fromDec(top.metrics.capital) - fromDec(before.metrics.capital)).toBe(fromDec("20"));

    const wd = await c.ok<Bot>("POST", `/bots/${botId}/withdraw`, { amount: "5.5" }, crypto.randomUUID());
    expect(fromDec(wd.metrics.capital) - fromDec(before.metrics.capital)).toBe(fromDec("14.5"));

    const tooMuch = await c.req("POST", `/bots/${botId}/withdraw`, { amount: "100000" }, crypto.randomUUID());
    expect(tooMuch.status).toBe(409);
    expect(code(tooMuch.body).code).toBe("INSUFFICIENT_FREE_CASH");

    const ledger = await c.ok<BudgetLedgerEntry[]>("GET", `/bots/${botId}/ledger`);
    const byType = (t: string) => ledger.filter((e) => e.type === t);
    expect(byType("initial")).toMatchObject([{ amount: "100", capitalAfter: "100" }]);
    expect(byType("top_up")).toMatchObject([{ amount: "20", capitalAfter: "120" }]);
    expect(byType("withdraw")).toMatchObject([{ amount: "5.5", capitalAfter: "114.5" }]);
    await waitFor(async () => {
      const logs = await c.logs(botId);
      expect(logs.some((l) => l.event === "top_up")).toBe(true);
      expect(logs.some((l) => l.event === "withdraw")).toBe(true);
    }, 5_000);
    await waitFor(() => expect(botEvents("ledger").length).toBe(2));
  });
});

describe("Stop & close", () => {
  it("goes stopping → stopped with no open orders or positions, then allows editing", async () => {
    expect((await c.ok<Bot>("POST", `/bots/${botId}/resume`, {})).status).toBe("running");
    await waitFor(async () => expect((await c.bot(botId)).metrics.openOrders).toBeGreaterThan(0), 30_000);
    const r = await c.ok<Bot>("POST", `/bots/${botId}/stop`, { mode: "close" });
    expect(["stopping", "stopped"]).toContain(r.status);
    const b = await waitFor(async () => {
      const x = await c.bot(botId);
      expect(x.status).toBe("stopped");
      return x;
    }, 60_000);
    expect(b.metrics.openOrders).toBe(0);
    expect(b.metrics.openPositions).toBe(0);
    // The socket push is not ordered with a separate REST read: under load `stopped` can reach the socket later.
    await waitFor(() => {
      const seen = statusesSeen();
      expect(seen.lastIndexOf("stopping")).toBeGreaterThan(-1);
      expect(seen.lastIndexOf("stopped")).toBeGreaterThan(seen.lastIndexOf("stopping"));
    }, 5_000);
    await waitFor(async () => expect((await c.logs(botId)).some((l) => l.event === "stopped")).toBe(true), 5_000);

    await c.ok("PUT", `/bots/${botId}/settings`, settings("1"));
    expect((await c.bot(botId)).params.spreadCents).toBe("1");
  });

  it("round-trips a trading schedule through settings; a bad timezone is a 400", async () => {
    const schedule = {
      mode: "block",
      timezone: "America/New_York",
      windows: [{ days: [1, 2, 3, 4, 5], start: "08:00", end: "12:00" }],
    };
    const base = settings("1");
    await c.ok("PUT", `/bots/${botId}/settings`, { ...base, risk: { ...base.risk, schedule } });
    expect((await c.bot(botId)).risk.schedule).toEqual(schedule);
    await waitFor(async () => {
      const cfg = await c.logs(botId, "&categories=CONFIG");
      expect(
        cfg.some(
          (l) =>
            l.message === "Risk limits changed: trading schedule off → Block entries Mon–Fri 08:00–12:00 · New York",
        ),
      ).toBe(true);
    });
    // A client without the field keeps it; null turns it off.
    await c.ok("PUT", `/bots/${botId}/settings`, settings("1"));
    expect((await c.bot(botId)).risk.schedule).toEqual(schedule);
    const bad = await c.req("PUT", `/bots/${botId}/settings`, {
      ...base,
      risk: { ...base.risk, schedule: { ...schedule, timezone: "Mars/Base" } },
    });
    expect(bad.status).toBe(400);
    await c.ok("PUT", `/bots/${botId}/settings`, { ...base, risk: { ...base.risk, schedule: null } });
    expect((await c.bot(botId)).risk.schedule).toBeUndefined();
  });
});

function settings(spreadCents: string) {
  const i = mmInput("", "");
  return {
    params: { ...(i.params as object), spreadCents },
    marketIds: i.marketIds,
    risk: i.risk as Record<string, unknown>,
  };
}
