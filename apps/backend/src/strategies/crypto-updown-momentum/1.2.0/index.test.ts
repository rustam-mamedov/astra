import { StrategyManifestSchema, parseDec } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { HARNESS_EPOCH, StrategyHarness, makeMarket, px, sh, usdOf } from "../../../engine/strategy-sdk/testing.js";
import strategy, { manifest } from "./index.js";

const START = HARNESS_EPOCH; // window start
const END = START + 15 * 60_000;
const MARKET = makeMarket({
  marketId: "btc-w1",
  seriesId: "10192",
  outcomes: ["Up", "Down"],
  startDate: START - 86_400_000,
  endDate: END,
});
const UP = "btc-w1:Up";
const DOWN = "btc-w1:Down";
const SPOT = "polybolt/price.crypto";
const TWAP = "polybolt/price.crypto.twap";
const BINANCE = "binance/bookTicker";
const ref = (v: string): bigint => parseDec(v, 8);

/** Window open at 60,000 recorded; books Up 0.60/0.62, Down 0.38/0.40; clock 30 s into the window. */
function setup(params: Record<string, unknown> = {}, opts: { cash?: string } = {}) {
  const h = new StrategyHarness(strategy, { markets: [MARKET], params, cash: opts.cash ?? "1000", now: START });
  h.setBook(UP, { bid: "0.60", ask: "0.62" }, false);
  h.setBook(DOWN, { bid: "0.38", ask: "0.40" }, false);
  h.start();
  h.setFeed(TWAP, "btcusd", ref("60000"), { ts: START });
  h.advance(30_000);
  return h;
}

const entries = (h: StrategyHarness<unknown>) => h.placed.filter((p) => p.intent.side === "BUY");

describe("crypto-updown-momentum 1.2.0", () => {
  it("has a valid manifest with the real series and every feed", () => {
    expect(StrategyManifestSchema.parse(manifest)).toBeTruthy();
    expect(manifest.markets.map((m) => m.id)).toEqual(["10192", "10191", "10423", "10422"]);
    expect(manifest.params.map((p) => p.key)).toEqual([
      "entryWindowSec",
      "minMovePct",
      "maxEntryPrice",
      "orderSizeUsd",
      "takeProfitPrice",
      "maxEntriesPerMarket",
      "direction",
    ]);
    expect(manifest.feeds).toHaveLength(12);
    expect(manifest.feeds).toContainEqual({ source: "binance", channel: "bookTicker", symbol: "XRPUSDT" });
  });

  it("buys Up with a MARKET FAK at maxEntryPrice when the move is ≥ minMovePct", () => {
    const h = setup();
    h.setFeed(SPOT, "btcusd", ref("60150")); // +0.25%: below 0.3%
    expect(entries(h)).toHaveLength(0);
    h.setFeed(SPOT, "btcusd", ref("60180")); // +0.3%
    expect(entries(h)).toHaveLength(1);
    expect(h.lastPlaced()?.intent).toEqual({
      tokenId: UP,
      side: "BUY",
      type: "MARKET",
      tif: "FAK",
      price: px("0.85"),
      amount: usdOf("10"),
    });
  });

  it("buys Down on a down move", () => {
    const h = setup();
    h.setFeed(SPOT, "btcusd", ref("59700"));
    expect(h.lastPlaced()?.intent.tokenId).toBe(DOWN);
  });

  it("direction reversal buys the outcome against the move, capped by maxEntryPrice", () => {
    const up = setup({ direction: "reversal", maxEntryPrice: "0.39" });
    up.setFeed(SPOT, "btcusd", ref("60180")); // +0.3%: Down at 0.40 is above the cap
    expect(entries(up)).toHaveLength(0);
    up.setBook(DOWN, { bid: "0.37", ask: "0.39" });
    expect(up.lastPlaced()?.intent).toMatchObject({ tokenId: DOWN, side: "BUY", price: px("0.39") });
    const down = setup({ direction: "reversal" });
    down.setFeed(SPOT, "btcusd", ref("59700"));
    expect(down.lastPlaced()?.intent.tokenId).toBe(UP);
  });

  it("does not enter when the outcome's ask is above maxEntryPrice", () => {
    const h = setup();
    h.setBook(UP, { bid: "0.85", ask: "0.86" });
    h.setFeed(SPOT, "btcusd", ref("60600"));
    expect(entries(h)).toHaveLength(0);
    h.setBook(UP, { bid: "0.84", ask: "0.85" });
    expect(entries(h)).toHaveLength(1);
  });

  it("enters only in the first entryWindowSec of the window", () => {
    const h = setup({ entryWindowSec: 60 });
    h.advance(30_000); // 60 s in
    h.setFeed(SPOT, "btcusd", ref("60600"));
    expect(entries(h)).toHaveLength(0);
  });

  it("skips a window whose opening price it did not see", () => {
    const h = new StrategyHarness(strategy, { markets: [MARKET], now: START + 60_000 });
    h.setBook(UP, { bid: "0.60", ask: "0.62" }, false);
    h.start();
    h.setFeed(TWAP, "btcusd", ref("60000"), { ts: START + 60_000 });
    h.setFeed(SPOT, "btcusd", ref("60600"));
    expect(entries(h)).toHaveLength(0);
  });

  it("never spends more than orderSizeUsd or the free cash, in whole cents", () => {
    const h = setup({ orderSizeUsd: "25.555" }, { cash: "7.899" });
    h.setFeed(SPOT, "btcusd", ref("60600"));
    expect(h.lastPlaced()?.intent.amount).toBe(usdOf("7.89"));
    const g = setup({ orderSizeUsd: "25.555" });
    g.setFeed(SPOT, "btcusd", ref("60600"));
    expect(g.lastPlaced()?.intent.amount).toBe(usdOf("25.55"));
  });

  it("never places an entry below $1", () => {
    const h = setup({}, { cash: "0.999" });
    h.setFeed(SPOT, "btcusd", ref("60600"));
    expect(entries(h)).toHaveLength(0);
    expect(h.logs.filter((l) => l.level === "WARN")).toHaveLength(1);
    h.setFeed(SPOT, "btcusd", ref("60700"));
    expect(h.logs.filter((l) => l.level === "WARN")).toHaveLength(1); // warned once
  });

  it("enters below the min order size and holds a take-profit it cannot rest", () => {
    const h = setup({ orderSizeUsd: "4" }); // 4 / 0.85 = 4.7 shares < 5: the FAK BUY is not bound by it
    h.setFeed(SPOT, "btcusd", ref("60600"));
    expect(entries(h)).toHaveLength(1);
    expect(entries(h)[0]!.intent).toMatchObject({ type: "MARKET", tif: "FAK", amount: usdOf("4") });
    h.fill(entries(h)[0]!.clientOrderId, "4.705882", "0.85");
    // A resting GTC take-profit of 4.70 shares would be below the minimum: held to resolution.
    expect(h.placed).toHaveLength(1);
    expect(h.logs.filter((l) => l.level === "WARN").map((l) => l.message)).toEqual([
      "Position below the minimum order size — held to resolution",
    ]);
  });

  it("places a GTC take-profit for the filled shares", () => {
    const h = setup();
    h.setFeed(SPOT, "btcusd", ref("60600"));
    h.fill(h.lastPlaced()!.clientOrderId, "16.129032", "0.62");
    expect(h.lastPlaced()?.intent).toEqual({
      tokenId: UP,
      side: "SELL",
      type: "LIMIT",
      tif: "GTC",
      price: px("0.97"),
      size: sh("16.12"),
    });
    expect(h.accepted()).toHaveLength(2);
  });

  it("a take-profit over the bot's max order size is not retried: held to resolution, logged once", () => {
    const h = setup({ direction: "reversal", maxEntryPrice: "0.40", takeProfitPrice: "0.97" });
    h.setFeed(SPOT, "btcusd", ref("60600")); // up move → reversal buys Down at 0.40
    h.fill(entries(h)[0]!.clientOrderId, "25", "0.40");
    const tp = h.lastPlaced()!;
    expect(tp.intent).toMatchObject({ tokenId: DOWN, side: "SELL", price: px("0.97"), size: sh("25") });
    h.reject(tp.clientOrderId, "Exceeds max order size ($25.00)");
    h.advance(10 * 60_000);
    expect(h.placed).toHaveLength(2);
    expect(h.logs.filter((l) => l.level === "WARN").map((l) => l.message)).toEqual([
      "Take-profit rejected: Exceeds max order size ($25.00) — held to resolution",
    ]);
  });

  it("a take-profit rejected for a transient reason backs off and retries", () => {
    const h = setup();
    h.setFeed(SPOT, "btcusd", ref("60600"));
    h.fill(h.lastPlaced()!.clientOrderId, "16", "0.62");
    h.reject(h.lastPlaced()!.clientOrderId, "Market data is stale");
    expect(h.placed).toHaveLength(2);
    h.advance(1_000);
    expect(h.placed).toHaveLength(3);
    expect(h.lastPlaced()?.intent).toMatchObject({ side: "SELL", price: px("0.97"), size: sh("16") });
    h.reject(h.lastPlaced()!.clientOrderId, "Paper venue restarting");
    h.advance(2_000);
    expect(h.placed).toHaveLength(4);
    expect(h.logs.filter((l) => l.level === "WARN").map((l) => l.message)).toEqual([
      "Take-profit rejected: Market data is stale — retry in 1s",
      "Take-profit rejected: Paper venue restarting — retry in 2s",
    ]);
  });

  it("respects maxEntriesPerMarket", () => {
    const h = setup({ maxEntriesPerMarket: 2 });
    h.setFeed(SPOT, "btcusd", ref("60600"));
    h.setFeed(SPOT, "btcusd", ref("60610")); // in flight: no second order
    expect(entries(h)).toHaveLength(1);
    h.fill(entries(h)[0]!.clientOrderId, "16", "0.62");
    h.setFeed(SPOT, "btcusd", ref("60620"));
    expect(entries(h)).toHaveLength(2);
    h.fill(entries(h)[1]!.clientOrderId, "16", "0.62");
    h.setFeed(SPOT, "btcusd", ref("60630"));
    expect(entries(h)).toHaveLength(2);
    // Each entry got its own take-profit, sized to the shares it bought.
    expect(h.placed.filter((p) => p.intent.side === "SELL").map((p) => p.intent.size)).toEqual([sh("16"), sh("16")]);
  });

  describe("a partly filled entry is topped up", () => {
    const infos = (h: StrategyHarness<unknown>) => h.logs.filter((l) => l.level === "INFO").map((l) => l.message);

    it("buys the rest with further FAKs of the same outcome, each fill with its take-profit", () => {
      const h = setup({ orderSizeUsd: "100", maxEntriesPerMarket: 1 });
      h.setFeed(SPOT, "btcusd", ref("60600"));
      h.fill(entries(h)[0]!.clientOrderId, "50", "0.62"); // $31 of $100: the book had no more at ≤ 0.85
      expect(h.lastPlaced()?.intent).toMatchObject({ side: "SELL", size: sh("50") });
      h.setBook(UP, { bid: "0.60", ask: "0.62" }); // right after the fill: no chase
      expect(entries(h)).toHaveLength(1);
      h.advance(1_000);
      expect(entries(h)).toHaveLength(2);
      expect(entries(h)[1]!.intent).toEqual({
        tokenId: UP,
        side: "BUY",
        type: "MARKET",
        tif: "FAK",
        price: px("0.85"),
        amount: usdOf("69"),
      });
      h.fill(entries(h)[1]!.clientOrderId, "100", "0.69"); // the whole rest
      h.advance(10_000);
      h.setFeed(SPOT, "btcusd", ref("60700"));
      expect(entries(h)).toHaveLength(2); // the one entry of the window is complete
      expect(h.placed.filter((p) => p.intent.side === "SELL").map((p) => p.intent.size)).toEqual([sh("50"), sh("100")]);
      expect(infos(h)).toContain("Entry $31.00 of $100.00 filled — topping up the rest");
      expect(infos(h).filter((m) => m.startsWith("Momentum top-up: Up"))).toHaveLength(1);
    });

    it("tops up only while the ask is ≤ maxEntryPrice and the move holds, until the entry window ends", () => {
      const h = setup({ orderSizeUsd: "100", entryWindowSec: 60 });
      h.setFeed(SPOT, "btcusd", ref("60600"));
      h.fill(entries(h)[0]!.clientOrderId, "40", "0.85"); // $34
      h.setBook(UP, { bid: "0.86", ask: "0.88" }, false);
      h.advance(1_000);
      expect(entries(h)).toHaveLength(1); // ask above the cap
      h.setBook(UP, { bid: "0.80", ask: "0.82" }, false);
      h.setFeed(SPOT, "btcusd", ref("59700")); // −0.5%: the move flipped, and the window has no entry left
      expect(entries(h)).toHaveLength(1);
      h.setFeed(SPOT, "btcusd", ref("60100")); // +0.17%: below minMovePct
      expect(entries(h)).toHaveLength(1);
      h.setFeed(SPOT, "btcusd", ref("60300"));
      expect(entries(h)).toHaveLength(2);
      expect(entries(h)[1]!.intent).toMatchObject({ tokenId: UP, amount: usdOf("66") });
      h.fill(entries(h)[1]!.clientOrderId, "10", "0.82"); // $8.20 → $57.80 left
      h.setBook(UP, { bid: "0.86", ask: "0.88" }, false);
      h.advance(30_000); // 61 s into the window
      h.setBook(UP, { bid: "0.80", ask: "0.82" });
      expect(entries(h)).toHaveLength(2);
      expect(infos(h)).toContain("Entry ended at $42.20 of $100.00: entry window over");
    });

    it("a top-up that does not fill keeps the entry used and cools down", () => {
      const h = setup({ orderSizeUsd: "100", maxEntriesPerMarket: 1 });
      h.setFeed(SPOT, "btcusd", ref("60600"));
      h.fill(entries(h)[0]!.clientOrderId, "50", "0.62");
      h.advance(1_000);
      h.kill(entries(h)[1]!.clientOrderId);
      h.advance(4_000);
      expect(entries(h)).toHaveLength(2);
      h.advance(1_000);
      expect(entries(h)).toHaveLength(3);
      expect(entries(h)[2]!.intent.amount).toBe(usdOf("69")); // still the rest, not a new $100 entry
      h.reject(entries(h)[2]!.clientOrderId, "Market data is stale");
      h.advance(1_000);
      expect(entries(h)[3]!.intent.amount).toBe(usdOf("69"));
    });

    it("drops a rest below $1 and tops up no more than the free cash", () => {
      const small = setup({ orderSizeUsd: "100" });
      small.setFeed(SPOT, "btcusd", ref("60600"));
      small.fill(entries(small)[0]!.clientOrderId, "161", "0.62"); // $99.82
      small.advance(5_000);
      expect(entries(small)).toHaveLength(1);
      expect(infos(small).some((m) => m.includes("topping up"))).toBe(false);

      const poor = setup({ orderSizeUsd: "100" }, { cash: "120" });
      poor.setFeed(SPOT, "btcusd", ref("60600"));
      poor.fill(entries(poor)[0]!.clientOrderId, "50", "0.62"); // $31, $89 cash left
      poor.setCash("40");
      poor.advance(1_000);
      expect(entries(poor)[1]!.intent.amount).toBe(usdOf("40"));
      poor.fill(entries(poor)[1]!.clientOrderId, "50", "0.80"); // $40 → $29 left, no cash
      poor.advance(1_000);
      poor.setFeed(SPOT, "btcusd", ref("60700"));
      expect(entries(poor)).toHaveLength(2);
      expect(infos(poor)).toContain("Entry ended at $71.00 of $100.00: free cash $0.00 is below the $1 minimum");
    });

    it("a rejection by the bot's limits or cash ends the top-up", () => {
      const h = setup({ orderSizeUsd: "100" });
      h.setFeed(SPOT, "btcusd", ref("60600"));
      h.fill(entries(h)[0]!.clientOrderId, "50", "0.62");
      h.advance(1_000);
      h.reject(entries(h)[1]!.clientOrderId, "Exceeds max exposure per market ($100.00)");
      h.advance(60_000);
      h.setFeed(SPOT, "btcusd", ref("60700"));
      expect(entries(h)).toHaveLength(2);
      expect(infos(h)).toContain(
        "Entry ended at $31.00 of $100.00: rejected: Exceeds max exposure per market ($100.00)",
      );
      expect(h.logs.filter((l) => l.level === "WARN")).toHaveLength(0);
    });

    it("with an entry left, a move that flipped ends the top-up and enters the other outcome", () => {
      const h = setup({ orderSizeUsd: "100", maxEntriesPerMarket: 2 });
      h.setFeed(SPOT, "btcusd", ref("60600"));
      h.fill(entries(h)[0]!.clientOrderId, "50", "0.62");
      h.setBook(UP, { bid: "0.86", ask: "0.88" }, false);
      h.advance(1_000);
      h.setFeed(SPOT, "btcusd", ref("59700"));
      expect(entries(h)).toHaveLength(2);
      expect(entries(h)[1]!.intent).toMatchObject({ tokenId: DOWN, amount: usdOf("100") });
      expect(infos(h)).toContain("Entry ended at $31.00 of $100.00: the move flipped to Down");
    });

    it("new shares too few for a take-profit of their own: one take-profit for the whole position", () => {
      const h = setup({ orderSizeUsd: "100" });
      h.setFeed(SPOT, "btcusd", ref("60600"));
      h.fill(entries(h)[0]!.clientOrderId, "150", "0.62"); // $93 → $7 left
      const tp1 = h.lastPlaced()!;
      expect(tp1.intent).toMatchObject({ side: "SELL", size: sh("150") });
      h.advance(1_000);
      h.fill(entries(h)[1]!.clientOrderId, "4", "0.62"); // 4 shares < the minimum of 5
      expect(h.openOrders(UP).filter((o) => o.side === "SELL")).toHaveLength(1);
      expect(h.lastPlaced()?.intent).toMatchObject({ side: "SELL", size: sh("154") });
      expect(h.openOrders(UP).find((o) => o.side === "SELL")?.clientOrderId).not.toBe(tp1.clientOrderId);
      expect(h.logs.filter((l) => l.level === "WARN")).toHaveLength(0);
    });

    it("a fill booked after its order ended still counts against the rest", () => {
      const h = setup({ orderSizeUsd: "100" });
      h.setFeed(SPOT, "btcusd", ref("60600"));
      const first = entries(h)[0]!.clientOrderId;
      h.fill(first, "50", "0.62"); // $31 booked before the final update
      h.lateFill(first, "50", "0.62"); // another $31, booked after it
      h.advance(1_000);
      expect(entries(h)[1]!.intent.amount).toBe(usdOf("38"));
      h.fill(entries(h)[1]!.clientOrderId, "10", "0.62"); // $6.20
      h.lateFill(entries(h)[1]!.clientOrderId, "51", "0.62"); // $31.62: $0.18 left
      h.advance(10_000);
      h.setFeed(SPOT, "btcusd", ref("60700"));
      expect(entries(h)).toHaveLength(2);
      expect(infos(h)).toContain("Entry ended at $99.82 of $100.00: the rest is below the $1 minimum");
    });

    it("tops up a reversal entry with its own outcome", () => {
      const h = setup({ orderSizeUsd: "100", direction: "reversal" });
      h.setFeed(SPOT, "btcusd", ref("60600")); // up move → Down
      h.fill(entries(h)[0]!.clientOrderId, "100", "0.40");
      h.advance(1_000);
      expect(entries(h)[1]!.intent).toMatchObject({ tokenId: DOWN, amount: usdOf("60") });
    });

    it("a merge touches only the take-profits of its own outcome", () => {
      const h = setup({ orderSizeUsd: "100", maxEntriesPerMarket: 2 });
      h.setFeed(SPOT, "btcusd", ref("60600"));
      h.fill(entries(h)[0]!.clientOrderId, "73", "0.62"); // Up; $54.74 → top-up pending
      const tpUp = h.lastPlaced()!.clientOrderId;
      h.setBook(UP, { bid: "0.86", ask: "0.88" }, false);
      h.advance(1_000);
      h.setFeed(SPOT, "btcusd", ref("59700")); // flip: the second entry buys Down
      h.fill(entries(h)[1]!.clientOrderId, "150", "0.40"); // $60 → $40 left
      h.advance(1_000);
      h.fill(entries(h)[2]!.clientOrderId, "4", "0.40"); // a Down top-up below the minimum
      expect(h.cancels).not.toContain(tpUp);
      const sells = h.openOrders().filter((o) => o.side === "SELL");
      expect(sells.map((o) => [o.tokenId, o.size])).toEqual([
        [UP, sh("73")],
        [DOWN, sh("154")],
      ]);
    });

    it("recovers on start: an adopted BUY next to a position that does not fill gives no entry back", () => {
      const h = new StrategyHarness(strategy, { markets: [MARKET], params: { orderSizeUsd: "100" }, now: START });
      h.setBook(UP, { bid: "0.60", ask: "0.62" }, false);
      h.setPosition(UP, "50", "0.62");
      h.addOpenOrder({ tokenId: UP, side: "SELL", type: "LIMIT", tif: "GTC", price: px("0.97"), size: sh("50") });
      const buy = h.addOpenOrder({
        tokenId: UP,
        side: "BUY",
        type: "MARKET",
        tif: "FAK",
        price: px("0.85"),
        amount: usdOf("69"),
      });
      h.start();
      h.setFeed(TWAP, "btcusd", ref("60000"), { ts: START });
      h.advance(10_000);
      h.kill(buy);
      h.advance(10_000);
      h.setFeed(SPOT, "btcusd", ref("60600"));
      expect(entries(h)).toHaveLength(0);
    });
  });

  it("an entry that did not fill does not count, and cools down before retrying", () => {
    const h = setup();
    h.setFeed(SPOT, "btcusd", ref("60600"));
    h.kill(h.lastPlaced()!.clientOrderId);
    h.setFeed(SPOT, "btcusd", ref("60610"));
    expect(entries(h)).toHaveLength(1);
    h.advance(5_000);
    expect(entries(h)).toHaveLength(2);
  });

  it("backs off on rejection with a doubling timer, not a tight loop", () => {
    const h = setup();
    h.setFeed(SPOT, "btcusd", ref("60600"));
    h.reject(h.lastPlaced()!.clientOrderId, "insufficient cash");
    h.setFeed(SPOT, "btcusd", ref("60610"));
    h.setFeed(SPOT, "btcusd", ref("60620"));
    expect(entries(h)).toHaveLength(1);
    h.advance(1_000);
    expect(entries(h)).toHaveLength(2);
    h.reject(h.lastPlaced()!.clientOrderId, "insufficient cash");
    h.advance(1_000);
    expect(entries(h)).toHaveLength(2);
    h.advance(1_000);
    expect(entries(h)).toHaveLength(3);
    expect(h.timerCalls.map((t) => t.delayMs)).toEqual([1_000, 2_000]);
  });

  it("does not enter on stale data and falls back to Binance for the spot price", () => {
    const h = setup();
    h.setFeed(SPOT, "btcusd", ref("60000"));
    h.stale(SPOT, "btcusd");
    h.setFeed(BINANCE, "BTCUSDT", ref("60600"), { emit: false });
    h.stale(BINANCE, "BTCUSDT");
    h.setBook(UP, { bid: "0.60", ask: "0.62" });
    expect(entries(h)).toHaveLength(0); // both sources stale
    h.stale(BINANCE, "BTCUSDT", false);
    h.stale("market", UP);
    h.setFeed(BINANCE, "BTCUSDT", ref("60600"));
    expect(entries(h)).toHaveLength(0); // the book is stale
    h.stale("market", UP, false);
    h.setFeed(BINANCE, "BTCUSDT", ref("60600"));
    expect(entries(h)).toHaveLength(1);
  });

  it("recovers on start: a held position gets a take-profit and blocks new entries", () => {
    const h = new StrategyHarness(strategy, { markets: [MARKET], now: START });
    h.setBook(UP, { bid: "0.60", ask: "0.62" }, false);
    h.setPosition(UP, "12", "0.6");
    h.start();
    expect(h.placed.map((p) => p.intent)).toEqual([
      { tokenId: UP, side: "SELL", type: "LIMIT", tif: "GTC", price: px("0.97"), size: sh("12") },
    ]);
    h.setFeed(TWAP, "btcusd", ref("60000"), { ts: START });
    h.advance(10_000);
    h.setFeed(SPOT, "btcusd", ref("60600"));
    expect(entries(h)).toHaveLength(0);
  });

  it("recovers on start: an existing take-profit is adopted, not duplicated", () => {
    const h = new StrategyHarness(strategy, { markets: [MARKET], now: START });
    h.setPosition(UP, "12", "0.6");
    h.addOpenOrder({ tokenId: UP, side: "SELL", type: "LIMIT", tif: "GTC", price: px("0.97"), size: sh("12") });
    h.start();
    expect(h.placed).toHaveLength(0);
  });

  it("recovers on start: a take-profit of one outcome does not cover the other", () => {
    const h = new StrategyHarness(strategy, { markets: [MARKET], now: START });
    h.setPosition(UP, "12", "0.6");
    h.addOpenOrder({ tokenId: UP, side: "SELL", type: "LIMIT", tif: "GTC", price: px("0.97"), size: sh("12") });
    h.setPosition(DOWN, "10", "0.4");
    h.start();
    expect(h.placed.map((p) => p.intent)).toEqual([
      { tokenId: DOWN, side: "SELL", type: "LIMIT", tif: "GTC", price: px("0.97"), size: sh("10") },
    ]);
  });

  it("follows the next window of the series", () => {
    const h = setup();
    const next = makeMarket({
      marketId: "btc-w2",
      seriesId: "10192",
      outcomes: ["Up", "Down"],
      endDate: END + 15 * 60_000,
    });
    h.advance(15 * 60_000 - 30_000);
    h.closeMarket("btc-w1");
    h.openMarket(next);
    h.setBook("btc-w2:Up", { bid: "0.5", ask: "0.52" }, false);
    h.setFeed(TWAP, "btcusd", ref("61000"), { ts: END });
    h.advance(20_000);
    h.setFeed(SPOT, "btcusd", ref("61200"));
    expect(h.lastPlaced()?.intent.tokenId).toBe("btc-w2:Up");
  });
});
