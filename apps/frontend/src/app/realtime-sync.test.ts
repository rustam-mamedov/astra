import type { Trade, TradesPage } from "@astra/shared";
import type { InfiniteData } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { upsertTrades } from "./realtime-sync";

const trade = (id: string, over: Partial<Trade> = {}): Trade => ({
  id,
  botId: "b",
  marketId: "m",
  outcome: "Yes",
  kind: "fill",
  side: "BUY",
  price: "0.5",
  shares: "2",
  amount: "1",
  fee: "0.01",
  ts: "2026-01-01T00:00:00.000Z",
  ...over,
});

function cached(items: Trade[]): InfiniteData<TradesPage, string | null> {
  return {
    pageParams: [null],
    pages: [
      {
        items,
        nextCursor: null,
        total: items.length,
        summary: { count: items.length, volume: "1", fees: "0.01", realizedPnl: "0" },
      },
    ],
  };
}

describe("live trades patching", () => {
  it("adds a new trade to rows, total and summary", () => {
    const next = upsertTrades(cached([trade("t1")]), [trade("t2")]);
    expect(next.pages[0]!.items.map((t) => t.id)).toEqual(["t2", "t1"]);
    expect(next.pages[0]!.total).toBe(2);
    expect(next.pages[0]!.summary).toEqual({ count: 2, volume: "2", fees: "0.02", realizedPnl: "0" });
  });

  it("counts a trade repeated inside one event once", () => {
    const next = upsertTrades(cached([trade("t1")]), [trade("t3"), trade("t3")]);
    expect(next.pages[0]!.items.map((t) => t.id)).toEqual(["t3", "t1"]);
    expect(next.pages[0]!.total).toBe(2);
    expect(next.pages[0]!.summary.count).toBe(2);
  });

  it("does not count a replayed trade again", () => {
    const once = upsertTrades(cached([trade("t1")]), [trade("t2")]);
    const twice = upsertTrades(once, [trade("t2")]);
    expect(twice.pages[0]!.summary).toEqual(once.pages[0]!.summary);
    expect(twice.pages[0]!.items).toHaveLength(2);
  });

  it("counts volume for fills only", () => {
    const next = upsertTrades(cached([]), [trade("r1", { kind: "resolution", side: undefined, fee: "0" })]);
    expect(next.pages[0]!.summary).toEqual({ count: 1, volume: "1", fees: "0.01", realizedPnl: "0" });
  });
});
