import { StrategyManifestSchema } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { HARNESS_EPOCH, StrategyHarness, makeMarket, px, sh } from "../../../engine/strategy-sdk/testing.js";
import strategy, { END_GUARD_MS, manifest } from "./index.js";
import { MM_MARKETS } from "./markets.js";
import { MM_SERIES } from "./series.js";

const MARKET = makeMarket({ marketId: "mm1", endDate: HARNESS_EPOCH + 90 * 86_400_000 });
const YES = "mm1:Yes";

/** Book 0.48 / 0.52 (mid 0.50), optional inventory, started. */
function setup(params: Record<string, unknown> = {}, inventory?: string) {
  const h = new StrategyHarness(strategy, { markets: [MARKET], params, cash: "1000" });
  h.setBook(YES, { bid: "0.48", ask: "0.52" }, false);
  if (inventory) h.setPosition(YES, inventory, "0.5");
  return h.start();
}

type H = ReturnType<typeof setup>;
const quotes = (h: H) =>
  h
    .openOrders(YES)
    .map((o) => `${o.side} ${(o.size - o.filled) / 1_000_000n}@${o.price / 10_000n}`)
    .sort();
const rejections = (h: H) => h.placed.filter((p) => p.rejectedWith !== undefined);

describe("spread-market-maker 1.0.0", () => {
  it("has a valid manifest with the picked markets", () => {
    expect(StrategyManifestSchema.parse(manifest)).toBeTruthy();
    expect(manifest.markets).toEqual([...MM_MARKETS, ...MM_SERIES]);
    expect(MM_SERIES).toEqual([expect.objectContaining({ id: "10684", kind: "series", recurrence: "5m" })]);
    expect(MM_MARKETS.length).toBeGreaterThanOrEqual(8);
    expect(new Set(MM_MARKETS.map((m) => m.category)).size).toBeGreaterThanOrEqual(3);
  });

  it("quotes a post-only GTC bid half a spread under mid; no ask without inventory", () => {
    const h = setup();
    expect(h.placed.map((p) => p.intent)).toEqual([
      { tokenId: YES, side: "BUY", type: "LIMIT", tif: "GTC", price: px("0.49"), size: sh("50"), postOnly: true },
    ]);
  });

  it("quotes both sides around mid with inventory and skews against it", () => {
    expect(quotes(setup({ inventorySkew: false }, "100"))).toEqual(["BUY 50@49", "SELL 50@51"]);
    // skew = 0.01 × 100 / 500 = 0.002 → center 0.498
    expect(quotes(setup({}, "100"))).toEqual(["BUY 50@48", "SELL 50@51"]);
    // full inventory: skew = half, no bid capacity left
    expect(quotes(setup({}, "500"))).toEqual(["SELL 50@50"]);
  });

  it("never lets inventory plus the resting bid exceed maxInventoryShares", () => {
    expect(quotes(setup({ inventorySkew: false }, "480"))).toEqual(["BUY 20@49", "SELL 50@51"]);
    expect(quotes(setup({ inventorySkew: false }, "497"))).toEqual(["SELL 50@51"]); // 3 < min size 5
  });

  it("asks only from held shares, never below the min order size", () => {
    expect(quotes(setup({ inventorySkew: false }, "30"))).toEqual(["BUY 50@49", "SELL 30@51"]);
    expect(quotes(setup({ inventorySkew: false }, "3"))).toEqual(["BUY 50@49"]);
  });

  it("requotes on a mid move of one tick, cancelling first", () => {
    const h = setup();
    const first = h.lastPlaced()!.clientOrderId;
    h.setBook(YES, { bid: "0.48", ask: "0.53" }); // mid 0.505: < 1 tick
    expect(h.cancels).toEqual([]);
    h.setBook(YES, { bid: "0.49", ask: "0.53" }); // mid 0.51
    expect(h.cancels).toEqual([first]);
    expect(quotes(h)).toEqual(["BUY 50@50"]);
    expect(rejections(h)).toEqual([]);
  });

  it("takes its own quotes out of the mid: a bid inside a wide spread does not chase itself", () => {
    const h = new StrategyHarness(strategy, { markets: [MARKET], params: {}, cash: "1000" });
    h.setBook(YES, { bid: "0.42", ask: "0.58" }, false); // mid 0.50
    h.start();
    const first = h.lastPlaced()!.clientOrderId;
    expect(quotes(h)).toEqual(["BUY 50@49"]);
    // The venue book now shows our bid on top: raw mid 0.535, the mid without it is still 0.50.
    h.setBook(YES, { bid: "0.49", bidSize: "50", bids: [["0.42", "100"]], ask: "0.58" });
    h.advance(15_000);
    expect(h.cancels).toEqual([]);
    expect(h.placed).toHaveLength(1);
    // Someone else joins at 0.49: the external best bid moves and so does the mid (0.535 → bid 0.52).
    h.setBook(YES, { bid: "0.49", bidSize: "80", bids: [["0.42", "100"]], ask: "0.58" });
    expect(h.cancels).toEqual([first]);
    expect(quotes(h)).toEqual(["BUY 50@52"]);
  });

  it("a just-cancelled own quote still in the venue book is not external liquidity (GHOST_MS)", () => {
    const h = new StrategyHarness(strategy, { markets: [MARKET], params: {}, cash: "1000" });
    h.setBook(YES, { bid: "0.42", ask: "0.58" }, false); // mid 0.50
    h.start();
    const first = h.lastPlaced()!.clientOrderId;
    h.setBook(YES, { bid: "0.49", bidSize: "50", bids: [["0.42", "100"]], ask: "0.58" });
    // The ask moves: external mid 0.51 → the bid is re-placed at 0.50.
    h.setBook(YES, { bid: "0.49", bidSize: "50", bids: [["0.42", "100"]], ask: "0.60" });
    expect(h.cancels).toEqual([first]);
    expect(quotes(h)).toEqual(["BUY 50@50"]);
    // The venue book lags: it still shows the cancelled 0.49 and not yet the new 0.50. Counting 0.49 as someone
    // else's would move the mid to 0.545 and chase it.
    h.advance(1_000);
    h.setBook(YES, { bid: "0.49", bidSize: "50", bids: [["0.42", "100"]], ask: "0.60" });
    h.advance(1_000);
    h.setBook(YES, { bid: "0.50", bidSize: "50", bids: [["0.42", "100"]], ask: "0.60" });
    h.advance(15_000);
    expect(h.cancels).toEqual([first]);
    expect(h.placed).toHaveLength(2);
  });

  it("caps the bid by free cash plus the resting bid it replaces", () => {
    const h = new StrategyHarness(strategy, { markets: [MARKET], params: {}, cash: "10" });
    h.setBook(YES, { bid: "0.48", ask: "0.52" }, false);
    h.start();
    expect(quotes(h)).toEqual(["BUY 20@49"]); // $10 / 0.49 = 20.40 shares
    expect(h.lastPlaced()!.intent.size).toBe(sh("20.4"));
    // A requote reuses the cash its own resting bid reserves.
    h.setBook(YES, { bid: "0.49", ask: "0.53" });
    expect(h.lastPlaced()!.intent.size).toBe(sh("20")); // $10 / 0.50
    expect(rejections(h)).toEqual([]);
    // Less than the min order size affordable → no bid, no rejection.
    const poor = new StrategyHarness(strategy, { markets: [MARKET], params: {}, cash: "1.15" });
    poor.setBook(YES, { bid: "0.48", ask: "0.52" }, false);
    poor.start();
    expect(poor.placed).toEqual([]);
  });

  it("requotes on mid moves at most once a second, deferring the rest", () => {
    const h = setup();
    h.setBook(YES, { bid: "0.49", ask: "0.53" }); // mid 0.51 → requote now
    expect(quotes(h)).toEqual(["BUY 50@50"]);
    h.setBook(YES, { bid: "0.50", ask: "0.54" }); // mid 0.52 within the second → deferred
    h.setBook(YES, { bid: "0.51", ask: "0.55" }); // mid 0.53
    expect(quotes(h)).toEqual(["BUY 50@50"]);
    expect(h.cancels).toHaveLength(1);
    h.advance(1_000);
    expect(quotes(h)).toEqual(["BUY 50@52"]);
    expect(h.cancels).toHaveLength(2);
  });

  it("requotes on the refresh interval only when the target changed", () => {
    const h = setup({ inventorySkew: false });
    h.advance(15_000);
    expect(h.cancels).toEqual([]);
    expect(h.placed).toHaveLength(1);
    // A partial fill changes inventory; the next refresh adds the ask.
    h.fill(h.lastPlaced()!.clientOrderId, "20");
    expect(h.placed).toHaveLength(1);
    h.advance(15_000);
    expect(quotes(h)).toEqual(["BUY 30@49", "SELL 20@51"]);
  });

  it("requotes after a fill", () => {
    const h = setup();
    h.fill(h.lastPlaced()!.clientOrderId, "50");
    // inventory 50 → skew 0.001 → center 0.499: bid 0.48, ask 0.51
    expect(quotes(h)).toEqual(["BUY 50@48", "SELL 50@51"]);
  });

  it("pulls quotes on stale market data and restores them when fresh", () => {
    const h = setup({}, "100");
    expect(quotes(h)).toHaveLength(2);
    h.stale("market", YES);
    expect(quotes(h)).toEqual([]);
    h.setBook(YES, { bid: "0.40", ask: "0.44" });
    h.advance(15_000);
    expect(quotes(h)).toEqual([]);
    h.stale("market", YES, false);
    expect(quotes(h)).toEqual(["BUY 50@40", "SELL 50@43"]);
    expect(h.logs.filter((l) => l.level === "WARN").map((l) => l.message)).toEqual([
      "Market data stale — quotes pulled",
    ]);
  });

  it("logs a stale book with nothing resting at DEBUG only (it flaps near the end of a 5m window)", () => {
    const h = new StrategyHarness(strategy, { markets: [MARKET], params: {}, cash: "1" });
    h.setBook(YES, { bid: "0.48", ask: "0.52" }, false);
    h.start();
    expect(quotes(h)).toEqual([]); // $1 buys < 5 shares, no inventory to ask
    h.stale("market", YES);
    h.stale("market", YES, false);
    expect(h.logs.filter((l) => l.level === "WARN")).toEqual([]);
    expect(h.logs.filter((l) => l.message === "Market data stale")).toHaveLength(1);
  });

  it("backs off a rejected side with a doubling timer", () => {
    const h = setup({}, "100");
    const bid = h.placed.find((p) => p.intent.side === "BUY")!.clientOrderId;
    h.reject(bid, "not enough balance");
    expect(quotes(h)).toEqual(["SELL 50@51"]);
    h.setBook(YES, { bid: "0.47", ask: "0.52" }); // other events do not retry early
    expect(h.placed.filter((p) => p.intent.side === "BUY")).toHaveLength(1);
    h.advance(1_000);
    const bids = h.placed.filter((p) => p.intent.side === "BUY");
    expect(bids).toHaveLength(2);
    h.reject(bids[1]!.clientOrderId, "not enough balance");
    h.advance(1_000);
    expect(h.placed.filter((p) => p.intent.side === "BUY")).toHaveLength(2);
    h.advance(1_000);
    expect(h.placed.filter((p) => p.intent.side === "BUY")).toHaveLength(3);
    expect(h.logs.filter((l) => l.level === "WARN").map((l) => l.message)).toEqual([
      "Bid rejected: not enough balance — retry in 1s",
      "Bid rejected: not enough balance — retry in 2s",
    ]);
  });

  it("adopts resting quotes on restart and cancels duplicates", () => {
    const h = new StrategyHarness(strategy, { markets: [MARKET] });
    h.setBook(YES, { bid: "0.48", ask: "0.52" }, false);
    const keep = h.addOpenOrder({
      tokenId: YES,
      side: "BUY",
      type: "LIMIT",
      tif: "GTC",
      price: px("0.49"),
      size: sh("50"),
      postOnly: true,
    });
    const dup = h.addOpenOrder({
      tokenId: YES,
      side: "BUY",
      type: "LIMIT",
      tif: "GTC",
      price: px("0.45"),
      size: sh("50"),
      postOnly: true,
    });
    h.start();
    expect(h.cancels).toEqual([dup]);
    expect(h.placed).toEqual([]);
    expect(h.openOrders(YES).map((o) => o.clientOrderId)).toEqual([keep]);
  });

  it("never crosses the book with post-only quotes", () => {
    const h = setup({ spreadCents: "0.5", inventorySkew: false }, "100");
    h.setBook(YES, { bid: "0.50", ask: "0.51" });
    h.setBook(YES, { bid: "0.30", ask: "0.31" });
    h.setBook(YES, { bid: "0.01", ask: "0.02" });
    expect(rejections(h)).toEqual([]);
    for (const p of h.placed) expect(p.intent.postOnly).toBe(true);
  });

  it("cancels its quotes when the market closes", () => {
    const h = setup({}, "100");
    h.closeMarket("mm1");
    expect(quotes(h)).toEqual([]);
    h.advance(60_000);
    expect(h.placed).toHaveLength(2);
  });

  it("pulls its quotes a minute before the end and follows the next window of a series", () => {
    const W = 5 * 60_000;
    const w1 = makeMarket({ marketId: "w1", seriesId: "10684", outcomes: ["Up", "Down"], endDate: HARNESS_EPOCH + W });
    const w2 = makeMarket({
      marketId: "w2",
      seriesId: "10684",
      outcomes: ["Up", "Down"],
      endDate: HARNESS_EPOCH + 2 * W,
    });
    const h = new StrategyHarness(strategy, {
      markets: [w1],
      params: { orderSizeShares: "5", maxInventoryShares: "10" },
      cash: "4",
    });
    h.setBook("w1:Up", { bid: "0.48", ask: "0.52" }, false);
    h.start();
    const bid = h.lastPlaced()!.clientOrderId;
    expect(h.openOrders("w1:Up").map((o) => o.price)).toEqual([px("0.49")]);

    h.advance(W - END_GUARD_MS - 1);
    expect(h.cancels).toEqual([]);
    h.advance(1);
    expect(h.cancels).toEqual([bid]);
    expect(h.openOrders("w1:Up")).toEqual([]);
    // Book moves and refreshes in the last minute place nothing.
    h.setBook("w1:Up", { bid: "0.60", ask: "0.62" });
    h.advance(30_000);
    expect(h.placed).toHaveLength(1);

    h.advance(END_GUARD_MS - 30_000);
    h.closeMarket("w1");
    h.setBook("w2:Up", { bid: "0.50", ask: "0.52" }, false);
    h.openMarket(w2);
    expect(h.openOrders("w2:Up").map((o) => `${o.side} ${o.price}`)).toEqual([`BUY ${px("0.50")}`]);
    // The closed window is forgotten: its book no longer triggers anything.
    h.setBook("w1:Up", { bid: "0.10", ask: "0.12" });
    h.advance(15_000);
    expect(h.placed).toHaveLength(2);
    expect(rejections(h)).toEqual([]);
  });

  it("does not quote a market it starts on inside the end guard", () => {
    const m = makeMarket({ marketId: "late", endDate: HARNESS_EPOCH + END_GUARD_MS / 2 });
    const h = new StrategyHarness(strategy, { markets: [m], params: {}, cash: "1000" });
    h.setBook("late:Yes", { bid: "0.48", ask: "0.52" }, false);
    h.start();
    expect(h.placed).toEqual([]);
  });
});
