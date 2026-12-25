import type { Bot, BotMetrics, Order, Page, Trade, TradesPage } from "@astra/shared";
import { QueryClient, QueryObserver, type InfiniteData } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/lib/query";
import { putBot } from "@/hooks/mutations";
import { realtime } from "@/realtime";
import { applyBotEvent, invalidateChannel, startBotSync, upsertIntoPages, upsertTrades } from "./realtime-sync";

vi.mock("@/realtime", () => ({ realtime: { subscribe: vi.fn(() => () => {}) }, onRealtimeResync: () => () => {} }));

/*
 * Live events race with REST reads: a response describes the moment the server read it, so it can be older than an
 * event that has already been applied. Nothing in the cache expires by itself, so the older copy would stay for good.
 */

const bot = (over: Partial<Bot>): Bot => ({ id: "b1", status: "running", mode: "live", ...over }) as Bot;

/** A query function answered by hand: `reply(i, value)` resolves its i-th call. */
function server<T>() {
  const calls: ((value: T) => void)[] = [];
  return {
    fn: () => new Promise<T>((resolve) => calls.push(resolve)),
    calls,
    reply: async (i: number, value: T) => {
      calls[i]!(value);
      await settle();
    },
  };
}
const settle = () => new Promise((r) => setTimeout(r, 5));

const offs: (() => void)[] = [];
afterEach(() => offs.splice(0).forEach((off) => off()));

function newClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
}

/** Mounts a query, as a component would. */
function mount<T>(client: QueryClient, queryKey: readonly unknown[], queryFn: () => Promise<T>) {
  const off = new QueryObserver<T>(client, { queryKey, queryFn }).subscribe(() => {});
  offs.push(off);
  return off;
}

describe("an event that arrives while its query is being fetched", () => {
  it("is not lost when the first load answers with an older state", async () => {
    const client = newClient();
    const rest = server<Bot>();
    mount(client, qk.bot("b1"), rest.fn);
    applyBotEvent(client, { type: "bot", bot: bot({ status: "stopped" }) });
    await rest.reply(0, bot({ status: "running" }));
    expect(rest.calls).toHaveLength(2);
    await rest.reply(1, bot({ status: "stopped" }));
    expect(client.getQueryData<Bot>(qk.bot("b1"))?.status).toBe("stopped");
    expect(rest.calls).toHaveLength(2);
  });

  it("is not lost for a list that had no data to patch yet", async () => {
    const client = newClient();
    const rest = server<Bot[]>();
    mount(client, qk.bots, rest.fn);
    applyBotEvent(client, { type: "bot", bot: bot({ status: "stopped" }) });
    await rest.reply(0, [bot({ status: "running" })]);
    await rest.reply(1, [bot({ status: "stopped" })]);
    expect(client.getQueryData<Bot[]>(qk.bots)?.[0]?.status).toBe("stopped");
  });

  it("does not refetch for periodic metrics: the next ones correct themselves", async () => {
    const client = newClient();
    const rest = server<Bot[]>();
    mount(client, qk.bots, rest.fn);
    applyBotEvent(client, { type: "metrics", botId: "b1", metrics: { equity: "1" } as BotMetrics });
    await rest.reply(0, [bot({})]);
    expect(rest.calls).toHaveLength(1);
  });
});

describe("a resync", () => {
  it("reloads a query whose first load is still running", async () => {
    const client = newClient();
    const rest = server<Bot[]>();
    mount(client, qk.bots, rest.fn);
    invalidateChannel(client, "bot:*");
    await rest.reply(0, [bot({ status: "running" })]);
    expect(rest.calls).toHaveLength(2);
  });

  it("keeps an unmounted query stale when a metrics update patches it before it is opened", async () => {
    const client = newClient();
    client.setQueryData(qk.bot("b1"), bot({ status: "running" }));
    invalidateChannel(client, "bot:*"); // the stop happened while the socket was down
    applyBotEvent(client, { type: "metrics", botId: "b1", metrics: { equity: "1" } as BotMetrics });
    expect(client.getQueryData<Bot>(qk.bot("b1"))?.metrics.equity).toBe("1");
    const load = vi.fn(async () => bot({ status: "stopped" }));
    mount(client, qk.bot("b1"), load);
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
    expect(client.getQueryData<Bot>(qk.bot("b1"))?.status).toBe("stopped");
  });
});

describe("a mutation response", () => {
  it("does not keep an older status over an event that overtook it", async () => {
    const client = newClient();
    const read = vi.fn(async () => bot({ status: "stopped" }));
    client.setQueryData(qk.bot("b1"), bot({ status: "running" }));
    mount(client, qk.bot("b1"), read);
    applyBotEvent(client, { type: "bot", bot: bot({ status: "stopped" }) });
    putBot(client, bot({ status: "stopping" }));
    await settle();
    expect(client.getQueryData<Bot>(qk.bot("b1"))?.status).toBe("stopped");
  });
});

describe("the bot page", () => {
  it("loads positions again on the next visit: nothing kept them live in between", async () => {
    const client = newClient();
    const load = vi.fn(async () => [{ id: "p1", status: "closed" }]);
    client.setQueryData(qk.botPositions("b1"), [{ id: "p1", status: "open" }]);
    const leave = startBotSync(client, "b1");
    expect(vi.mocked(realtime.subscribe).mock.calls.map(([channel]) => channel)).toEqual(["bot:b1", "bot:b1:logs"]);
    leave();
    mount(client, qk.botPositions("b1"), load);
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(qk.botPositions("b1"))).toEqual([{ id: "p1", status: "closed" }]);
  });
});

describe("rows older than the loaded pages", () => {
  const order = (id: string, createdAt: string, over: Partial<Order> = {}): Order =>
    ({ id, botId: "b1", status: "open", filled: "0", createdAt, ...over }) as Order;
  const loaded: InfiniteData<Page<Order>, string | null> = {
    pageParams: [null],
    pages: [
      {
        items: [order("o9", "2026-01-01T09:00:00.000Z"), order("o8", "2026-01-01T08:00:00.000Z")],
        nextCursor: "c",
        total: 5,
      },
    ],
  };

  it("an update of a row on a page not loaded yet adds no second copy and is not counted", () => {
    const old = order("o1", "2026-01-01T01:00:00.000Z", { status: "partially_filled", filled: "1" });
    expect(upsertIntoPages(loaded, [old])).toBe(loaded);
  });

  it("is added when every page is loaded", () => {
    const all = { ...loaded, pages: [{ ...loaded.pages[0]!, nextCursor: null, total: 2 }] };
    const next = upsertIntoPages(all, [order("o1", "2026-01-01T01:00:00.000Z")])!;
    expect(next.pages[0]!.items.map((o) => o.id)).toEqual(["o1", "o9", "o8"]);
    expect(next.pages[0]!.total).toBe(3);
  });

  it("a repeated old trade does not change the volume, fee and P&L totals", () => {
    const trade = (id: string, ts: string) =>
      ({ id, botId: "b1", kind: "fill", amount: "1", fee: "0.01", realizedPnl: "2", ts }) as Trade;
    const data: InfiniteData<TradesPage, string | null> = {
      pageParams: [null],
      pages: [
        {
          items: [trade("t9", "2026-01-01T09:00:00.000Z")],
          nextCursor: "c",
          total: 4,
          summary: { count: 4, volume: "4", fees: "0.04", realizedPnl: "8" },
        },
      ],
    };
    const repeated = [trade("t1", "2026-01-01T01:00:00.000Z")];
    expect(upsertTrades(data, repeated)).toBe(data);
  });
});
