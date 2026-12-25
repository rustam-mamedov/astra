import type { ActivityItem, Bot, Page } from "@astra/shared";
import { QueryClient, type InfiniteData } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { qk } from "@/lib/query";
import { applyActivityItem, botEventScope, cachedBotMode, invalidateAggregates } from "./realtime-sync";

/* Realtime events land in the scope of their bot; aggregates never mix modes. */

type Pages<T> = InfiniteData<Page<T>, string | null>;
const emptyPages = <T>(): Pages<T> => ({ pageParams: [null], pages: [{ items: [], nextCursor: null } as Page<T>] });

const item = (id: string, over: Partial<ActivityItem> = {}): ActivityItem => ({
  id,
  ts: "2026-09-01T00:00:00.000Z",
  botId: "b1",
  kind: "trade",
  message: "Bought 2 Yes",
  ...over,
});

function client(): QueryClient {
  const c = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  c.setQueryData(qk.activity("live"), emptyPages<ActivityItem>());
  c.setQueryData(qk.activity("paper"), emptyPages<ActivityItem>());
  return c;
}

const ids = (c: QueryClient, scope: "live" | "paper") =>
  c.getQueryData<Pages<ActivityItem>>(qk.activity(scope))!.pages[0].items.map((i) => i.id);
const invalidated = (c: QueryClient, key: readonly unknown[]) => c.getQueryState(key)?.isInvalidated === true;

describe("activity routing by mode", () => {
  it("puts a paper item only into the paper feed", () => {
    const c = client();
    applyActivityItem(c, item("a1", { mode: "paper" }));
    expect(ids(c, "paper")).toEqual(["a1"]);
    expect(ids(c, "live")).toEqual([]);
  });

  it("treats an item without mode as live", () => {
    const c = client();
    applyActivityItem(c, item("a2"));
    expect(ids(c, "live")).toEqual(["a2"]);
    expect(ids(c, "paper")).toEqual([]);
  });

  it("refetches the markers of the item's scope only", () => {
    const c = client();
    c.setQueryData(qk.markers("24h", "live"), []);
    c.setQueryData(qk.markers("24h", "paper"), []);
    applyActivityItem(c, item("a3", { kind: "risk", mode: "paper" }));
    expect(invalidated(c, qk.markers("24h", "paper"))).toBe(true);
    expect(invalidated(c, qk.markers("24h", "live"))).toBe(false);
  });
});

describe("bot event scope", () => {
  it("reads the mode from the cached bot; an unknown bot is live", () => {
    const c = client();
    c.setQueryData<Partial<Bot>[]>(qk.bots, [{ id: "p1", mode: "paper" }]);
    c.setQueryData<Partial<Bot>>(qk.bot("p2"), { id: "p2", mode: "paper" });
    expect(cachedBotMode(c, "p1")).toBe("paper");
    expect(cachedBotMode(c, "p2")).toBe("paper");
    expect(cachedBotMode(c, "nope")).toBe("live");
  });

  it("maps bot / metrics / ledger events to a scope and others to none", () => {
    const c = client();
    c.setQueryData<Partial<Bot>[]>(qk.bots, [{ id: "p1", mode: "paper" }]);
    expect(botEventScope(c, { type: "bot", bot: { id: "x", mode: "paper" } as Bot })).toBe("paper");
    expect(botEventScope(c, { type: "metrics", botId: "p1", metrics: {} as never })).toBe("paper");
    expect(botEventScope(c, { type: "ledger", botId: "l1", entry: {} as never })).toBe("live");
    expect(botEventScope(c, { type: "positions", botId: "p1", upsert: [] })).toBeUndefined();
  });

  it("invalidates the aggregates of one scope only", () => {
    const c = client();
    for (const scope of ["live", "paper"] as const) {
      c.setQueryData(qk.overviewEquity("24h", scope), []);
      c.setQueryData(qk.periodMetrics("24h", scope), []);
      c.setQueryData(qk.strategies(scope), []);
    }
    invalidateAggregates(c, "paper");
    expect(invalidated(c, qk.overviewEquity("24h", "paper"))).toBe(true);
    expect(invalidated(c, qk.periodMetrics("24h", "paper"))).toBe(true);
    expect(invalidated(c, qk.strategies("paper"))).toBe(true);
    expect(invalidated(c, qk.overviewEquity("24h", "live"))).toBe(false);
    expect(invalidated(c, qk.periodMetrics("24h", "live"))).toBe(false);
    expect(invalidated(c, qk.strategies("live"))).toBe(false);
  });
});
