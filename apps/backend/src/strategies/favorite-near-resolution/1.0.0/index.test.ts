import { StrategyManifestSchema } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { HARNESS_EPOCH, StrategyHarness, makeMarket, px, sh, usdOf } from "../../../engine/strategy-sdk/testing.js";
import strategy, { SCAN_INTERVAL_MS, manifest } from "./index.js";
import { FAVORITE_MARKETS } from "./markets.js";

const HOUR = 3_600_000;
const MARKET = makeMarket({ marketId: "f1", endDate: HARNESS_EPOCH + 10 * HOUR });
const YES = "f1:Yes";

/** Yes 0.93 / 0.95 (mid 0.94), No 0.05 / 0.07. */
function setup(
  params: Record<string, unknown> = {},
  opts: { market?: typeof MARKET; position?: string; start?: boolean } = {},
) {
  const m = opts.market ?? MARKET;
  const h = new StrategyHarness(strategy, { markets: [m], params, cash: "1000" });
  h.setBook(m.outcomes[0]!.tokenId, { bid: "0.93", ask: "0.95" }, false);
  h.setBook(m.outcomes[1]!.tokenId, { bid: "0.05", ask: "0.07" }, false);
  if (opts.position) h.setPosition(m.outcomes[0]!.tokenId, opts.position, "0.94");
  return opts.start === false ? h : h.start();
}

type H = ReturnType<typeof setup>;
const buys = (h: H) => h.placed.filter((p) => p.intent.side === "BUY");
const sells = (h: H) => h.placed.filter((p) => p.intent.side === "SELL");

describe("favorite-near-resolution 1.0.0", () => {
  it("has a valid manifest with 15 to 20 picked markets", () => {
    expect(StrategyManifestSchema.parse(manifest)).toBeTruthy();
    expect(manifest.markets).toEqual(FAVORITE_MARKETS);
    expect(FAVORITE_MARKETS.length).toBeGreaterThanOrEqual(15);
    expect(FAVORITE_MARKETS.length).toBeLessThanOrEqual(20);
    for (const m of FAVORITE_MARKETS) expect(["Sports", "Politics", "Crypto"]).toContain(m.category);
  });

  it("buys the favorite up to maxPositionUsd with a FAK at the best ask", () => {
    const h = setup();
    expect(h.placed.map((p) => p.intent)).toEqual([
      { tokenId: YES, side: "BUY", type: "MARKET", tif: "FAK", price: px("0.95"), amount: usdOf("25") },
    ]);
  });

  it("scans every 30 s", () => {
    const h = setup({ minProbability: "0.95" });
    expect(buys(h)).toHaveLength(0);
    h.setBook(YES, { bid: "0.95", ask: "0.96" });
    expect(buys(h)).toHaveLength(0); // books do not trigger entries
    h.advance(SCAN_INTERVAL_MS);
    expect(buys(h)).toHaveLength(1);
    expect(h.timerCalls.filter((t) => t.id === "scan").map((t) => t.delayMs)).toEqual([30_000, 30_000]);
  });

  it("waits until the market is within maxHoursToResolution", () => {
    const far = makeMarket({ marketId: "f1", endDate: HARNESS_EPOCH + 25 * HOUR });
    const h = setup({}, { market: far });
    expect(buys(h)).toHaveLength(0);
    h.advance(HOUR - SCAN_INTERVAL_MS);
    expect(buys(h)).toHaveLength(0);
    h.advance(SCAN_INTERVAL_MS);
    expect(buys(h)).toHaveLength(1);
  });

  it("does not buy below minProbability", () => {
    const h = setup({}, { start: false });
    h.setBook(YES, { bid: "0.90", ask: "0.93" }, false); // mid 0.915
    h.start();
    expect(h.placed).toHaveLength(0);
  });

  it("tops up to maxPositionUsd across scans and never beyond", () => {
    const h = setup();
    h.fill(h.lastPlaced()!.clientOrderId, "10", "0.95"); // $9.50
    h.advance(SCAN_INTERVAL_MS);
    expect(h.lastPlaced()?.intent.amount).toBe(usdOf("15.5"));
    h.fill(h.lastPlaced()!.clientOrderId, "16.315789", "0.95"); // ≈ $15.50
    h.advance(10 * SCAN_INTERVAL_MS);
    expect(buys(h)).toHaveLength(2);
  });

  it("does not place an entry below $1, but does below the min order size", () => {
    const h = setup({}, { position: "26.1" }); // cost 24.534 → $0.46 left
    expect(buys(h)).toHaveLength(0);
    const g = setup({ maxPositionUsd: "4" }); // 4 / 0.95 = 4.2 shares < 5: the FAK BUY is not bound by it
    expect(buys(g).map((p) => p.intent)).toEqual([
      { tokenId: YES, side: "BUY", type: "MARKET", tif: "FAK", price: px("0.95"), amount: usdOf("4") },
    ]);
  });

  it("sells at market below exitBelowPrice and does not buy that outcome again", () => {
    const h = setup({}, { position: "20" });
    h.kill(buys(h)[0]!.clientOrderId); // the start-up top-up found no liquidity
    h.setBook(YES, { bid: "0.79", ask: "0.81" }); // mid 0.80: not below
    expect(sells(h)).toHaveLength(0);
    h.setBook(YES, { bid: "0.78", ask: "0.80" }); // mid 0.79
    expect(sells(h).map((p) => p.intent)).toEqual([
      { tokenId: YES, side: "SELL", type: "MARKET", tif: "FAK", price: px("0.78"), size: sh("20") },
    ]);
    h.fill(sells(h)[0]!.clientOrderId, "20", "0.78");
    h.setBook(YES, { bid: "0.95", ask: "0.96" });
    h.advance(10 * SCAN_INTERVAL_MS);
    expect(buys(h)).toHaveLength(1);
  });

  it("retries the unsold rest of an exit after a cooldown, not on every book", () => {
    const h = setup({}, { position: "20" });
    h.setBook(YES, { bid: "0.70", ask: "0.72" });
    h.fill(sells(h)[0]!.clientOrderId, "12", "0.70");
    h.setBook(YES, { bid: "0.69", ask: "0.72" });
    h.setBook(YES, { bid: "0.68", ask: "0.72" });
    expect(sells(h)).toHaveLength(1);
    h.advance(5_000);
    expect(sells(h).map((p) => p.intent.size)).toEqual([sh("20"), sh("8")]);
  });

  it("sells a position below the min order size at market, holds one under 0.01 shares", () => {
    const h = setup({}, { position: "4.5" });
    h.kill(buys(h)[0]!.clientOrderId);
    h.setBook(YES, { bid: "0.50", ask: "0.52" });
    expect(sells(h).map((p) => p.intent)).toEqual([
      { tokenId: YES, side: "SELL", type: "MARKET", tif: "FAK", price: px("0.50"), size: sh("4.5") },
    ]);
    const g = setup({}, { position: "0.009" });
    g.kill(buys(g)[0]!.clientOrderId);
    g.setBook(YES, { bid: "0.50", ask: "0.52" });
    expect(sells(g)).toHaveLength(0);
    expect(g.logs.filter((l) => l.level === "WARN").map((l) => l.message)).toEqual([
      "Position below 0.01 shares — held to resolution",
    ]);
  });

  it("neither enters nor exits on stale data", () => {
    const h = setup({}, { position: "20", start: false });
    h.start(); // a position of $18.80 → buys $6.20 more
    expect(buys(h)).toHaveLength(1);
    h.kill(buys(h)[0]!.clientOrderId);
    h.stale("market", YES);
    h.setBook(YES, { bid: "0.50", ask: "0.52" });
    h.advance(SCAN_INTERVAL_MS);
    expect(h.placed).toHaveLength(1);
    h.stale("market", YES, false);
    h.advance(SCAN_INTERVAL_MS);
    expect(sells(h)).toHaveLength(1);
  });

  it("backs off a rejected entry with a doubling timer", () => {
    const h = setup();
    h.reject(h.lastPlaced()!.clientOrderId, "insufficient cash");
    expect(buys(h)).toHaveLength(1);
    h.advance(1_000);
    expect(buys(h)).toHaveLength(2);
    h.reject(h.lastPlaced()!.clientOrderId, "insufficient cash");
    h.advance(1_000);
    expect(buys(h)).toHaveLength(2);
    h.advance(1_000);
    expect(buys(h)).toHaveLength(3);
  });

  it("backs off a rejected exit", () => {
    const h = setup({}, { position: "20" });
    h.setBook(YES, { bid: "0.70", ask: "0.72" });
    h.reject(sells(h)[0]!.clientOrderId, "venue down");
    h.setBook(YES, { bid: "0.69", ask: "0.72" });
    expect(sells(h)).toHaveLength(1);
    h.advance(1_000);
    expect(sells(h)).toHaveLength(2);
  });

  it("adopts an in-flight entry on restart", () => {
    const h = setup({}, { start: false });
    h.addOpenOrder({ tokenId: YES, side: "BUY", type: "MARKET", tif: "FAK", price: px("0.95"), amount: usdOf("25") });
    h.start();
    expect(h.placed).toHaveLength(0);
  });

  it("side selection: favorite_only buys the top outcome only, any_above_threshold any outcome ≥ minProbability", () => {
    const three = makeMarket({ marketId: "f3", outcomes: ["A", "B", "C"], endDate: HARNESS_EPOCH + 10 * HOUR });
    for (const [mode, expected] of [
      ["favorite_only", []],
      ["any_above_threshold", ["f3:B"]],
    ] as const) {
      const h = new StrategyHarness(strategy, { markets: [three], params: { sideSelection: mode }, cash: "1000" });
      h.setBook("f3:A", { bid: "0.96", ask: "0.98" }, false);
      h.setBook("f3:B", { bid: "0.10", ask: "0.12" }, false);
      h.setBook("f3:C", { bid: "0.01", ask: "0.02" }, false);
      h.setPosition("f3:A", "10", "0.95");
      h.start(); // A is held and at the top → tops up A
      h.kill(h.lastPlaced()!.clientOrderId);
      h.setBook("f3:A", { bid: "0.50", ask: "0.52" }); // stop-out of A
      h.fill(h.lastPlaced()!.clientOrderId, "10", "0.50");
      h.setBook("f3:A", { bid: "0.96", ask: "0.98" }, false); // A rebounds but is stopped out
      h.setBook("f3:B", { bid: "0.93", ask: "0.95" }, false);
      h.advance(SCAN_INTERVAL_MS);
      expect(h.placed.slice(2).map((p) => p.intent.tokenId)).toEqual(expected);
    }
  });
});
