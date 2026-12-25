import { describe, expect, it } from "vitest";
import { AMOUNT_TOO_SMALL, TICK_MICROS } from "../../venues/polymarket/amounts.js";
import { TICK_SIZES } from "../../venues/types.js";
import { M, NOW, limitBuy, limitSell, market, marketBuy, marketSell } from "./__fixtures__/state.js";
import { GTD_MIN_LEAD_MS, normalizeIntent, type NormalizeResult, type NormalizedOrder } from "./normalize.js";
import { R } from "./reasons.js";

const ok = (r: NormalizeResult): NormalizedOrder => {
  if (!r.ok) throw new Error(`rejected: ${r.reason}`);
  return r;
};
const reason = (r: NormalizeResult): string => (r.ok ? "passed" : r.reason);

describe("normalizeIntent — check 6: price", () => {
  it.each(TICK_SIZES)("snaps BUY down and SELL up on tick %s", (tick) => {
    const m = market({ tick, minOrderSize: 1n * M });
    const t = TICK_MICROS[tick];
    const raw = 500_001n;
    const buy = ok(normalizeIntent(limitBuy({ price: raw as never }), m, NOW));
    expect(buy.price).toBe(500_000n);
    expect(buy.snapped).toEqual({ from: raw, to: 500_000n });
    const sell = ok(normalizeIntent(limitSell({ price: raw as never }), m, NOW));
    expect(sell.price).toBe(500_000n + t);
    expect(sell.snapped).toEqual({ from: raw, to: 500_000n + t });
    // One micro below a grid price: BUY goes a whole tick down, SELL lands on it.
    const below = 500_000n + t - 1n;
    expect(ok(normalizeIntent(limitBuy({ price: below as never }), m, NOW)).price).toBe(500_000n);
    expect(ok(normalizeIntent(limitSell({ price: below as never }), m, NOW)).price).toBe(500_000n + t);
    // On the grid: unchanged, no snap to log.
    const on = ok(normalizeIntent(limitBuy({ price: (500_000n + t) as never }), m, NOW));
    expect(on.price).toBe(500_000n + t);
    expect(on.snapped).toBeNull();
  });

  it("snaps the worst price of MARKET orders the same way", () => {
    const m = market();
    expect(ok(normalizeIntent(marketBuy({ price: 605_000n as never }), m, NOW)).price).toBe(600_000n);
    expect(ok(normalizeIntent(marketSell({ price: 395_000n as never }), m, NOW)).price).toBe(400_000n);
  });

  it("price must be in (0, 1) before snapping", () => {
    const m = market();
    for (const p of [0n, -1n, M, M + 1n]) {
      expect(normalizeIntent(limitBuy({ price: p as never }), m, NOW)).toBe(R.priceRange);
      expect(normalizeIntent(limitSell({ price: p as never }), m, NOW)).toBe(R.priceRange);
    }
  });

  it("price snapped off [tick, 1 − tick] is rejected with the venue range text", () => {
    const m = market();
    expect(reason(normalizeIntent(limitBuy({ price: 9_999n as never }), m, NOW))).toBe(
      "Price must be between 0.01 and 0.99 for tick size 0.01",
    );
    expect(reason(normalizeIntent(limitSell({ price: 990_001n as never }), m, NOW))).toBe(
      "Price must be between 0.01 and 0.99 for tick size 0.01",
    );
    expect(ok(normalizeIntent(limitSell({ price: 1n as never }), m, NOW)).price).toBe(10_000n);
    expect(ok(normalizeIntent(limitBuy({ price: 999_999n as never }), m, NOW)).price).toBe(990_000n);
  });

  it("rejects an invalid side", () => {
    expect(normalizeIntent(limitBuy({ side: "HOLD" as never }), market(), NOW)).toBe(R.side);
  });
});

describe("normalizeIntent — check 6: precision and minimum size", () => {
  it("signs the amounts of `computeAmounts`", () => {
    const m = market({ minOrderSize: 1n * M });
    const l = ok(normalizeIntent(limitBuy({ price: 520_000n as never, size: (10n * M) as never }), m, NOW));
    expect([l.makerAmount, l.takerAmount]).toEqual([5_200_000n, 10_000_000n]);
    const mk = ok(normalizeIntent(marketBuy({ price: 520_000n as never, amount: (10n * M) as never }), m, NOW));
    expect([mk.makerAmount, mk.takerAmount]).toEqual([10_000_000n, 19_230_700n]);
    expect(mk.size).toBe(0n);
    expect(mk.amount).toBe(10n * M);
  });

  it("floors shares to 2 decimals and the MARKET amount to cents", () => {
    const m = market();
    expect(ok(normalizeIntent(limitBuy({ size: 10_129_999n as never }), m, NOW)).size).toBe(10_120_000n);
    expect(ok(normalizeIntent(limitSell({ size: 10_129_999n as never }), m, NOW)).size).toBe(10_120_000n);
    expect(ok(normalizeIntent(marketSell({ size: 5_009_999n as never }), m, NOW)).size).toBe(5_000_000n);
    const b = ok(normalizeIntent(marketBuy({ amount: 5_555_555n as never }), m, NOW));
    expect(b.amount).toBe(5_550_000n);
    expect(b.makerAmount).toBe(5_550_000n);
  });

  it("missing / non-positive size or amount", () => {
    const m = market();
    expect(normalizeIntent(limitBuy({ size: undefined }), m, NOW)).toBe(R.sizeRequired);
    expect(normalizeIntent(limitBuy({ size: 0n as never }), m, NOW)).toBe(R.sizeRequired);
    expect(normalizeIntent(marketSell({ size: -1n as never }), m, NOW)).toBe(R.sizeRequired);
    expect(normalizeIntent(marketBuy({ amount: undefined, size: (10n * M) as never }), m, NOW)).toBe(R.amountRequired);
    expect(normalizeIntent(marketBuy({ amount: 0n as never }), m, NOW)).toBe(R.amountRequired);
  });

  it("precision failures of computeAmounts surface as rejects", () => {
    const m = market();
    expect(reason(normalizeIntent(limitBuy({ size: 4_999n as never }), m, NOW))).toBe("Size rounds to zero");
    expect(reason(normalizeIntent(marketBuy({ amount: 9_999n as never }), m, NOW))).toBe(AMOUNT_TOO_SMALL);
    // tick 0.1 (amount 3 dp): $0.01 at 0.9 → 0.011 shares, implied 0.909 ≥ 0.9001.
    const coarse = market({ tick: "0.1" });
    expect(
      reason(normalizeIntent(marketBuy({ price: 900_000n as never, amount: 10_000n as never }), coarse, NOW)),
    ).toBe(AMOUNT_TOO_SMALL);
  });

  it("minimum order size in shares: resting (LIMIT) orders only, boundary at the minimum", () => {
    const m = market({ minOrderSize: 5n * M });
    expect(reason(normalizeIntent(limitBuy({ size: 4_990_000n as never }), m, NOW))).toBe(
      "Size (4.99) lower than the minimum: 5",
    );
    expect(reason(normalizeIntent(limitSell({ size: 4_999_999n as never }), m, NOW))).toBe(
      "Size (4.99) lower than the minimum: 5",
    );
    expect(normalizeIntent(limitBuy({ size: (5n * M) as never }), m, NOW).ok).toBe(true);
    // A MARKET SELL is not bound by it: the venue fills one below the minimum.
    expect(normalizeIntent(marketSell({ size: 1_500_000n as never }), m, NOW).ok).toBe(true);
    // MARKET BUY is sized in USD: only the $1 rule applies (1.66 shares at 0.6 pass).
    expect(normalizeIntent(marketBuy({ amount: (1n * M) as never }), m, NOW).ok).toBe(true);
  });
});

describe("normalizeIntent — check 6: $1 and whole-cent rules", () => {
  const m = market({ minOrderSize: 1n * M });

  it("MARKET BUY below $1 is rejected; $1 passes", () => {
    expect(normalizeIntent(marketBuy({ amount: 990_000n as never }), m, NOW)).toBe(R.marketableBelow1);
    expect(normalizeIntent(marketBuy({ amount: 1_009_999n as never, tif: "FOK" }), m, NOW).ok).toBe(true);
  });

  it("LIMIT BUY at or above the best ask with notional < $1 is rejected", () => {
    const i = limitBuy({ price: 190_000n as never, size: (5n * M) as never }); // $0.95
    expect(normalizeIntent(i, m, NOW, 190_000n)).toBe(R.marketableBelow1);
    expect(normalizeIntent(i, m, NOW, 180_000n)).toBe(R.marketableBelow1);
    expect(normalizeIntent(i, m, NOW, 200_000n).ok).toBe(true); // below the ask: rests
    expect(normalizeIntent(i, m, NOW, null).ok).toBe(true); // no ask known
    expect(normalizeIntent({ ...i, postOnly: true }, m, NOW, 190_000n).ok).toBe(true);
    // $1.00 exactly passes.
    expect(normalizeIntent(limitBuy({ price: 200_000n as never, size: (5n * M) as never }), m, NOW, 200_000n).ok).toBe(
      true,
    );
    // SELL is not checked.
    expect(normalizeIntent(limitSell({ price: 190_000n as never, size: (5n * M) as never }), m, NOW, 100_000n).ok).toBe(
      true,
    );
  });

  it("marketable test uses the snapped price", () => {
    // 0.1999 → 0.19 < ask 0.195 → resting.
    const i = limitBuy({ price: 199_900n as never, size: (5n * M) as never });
    expect(normalizeIntent(i, m, NOW, 195_000n).ok).toBe(true);
  });

  it("FOK/FAK BUY with a USD amount off whole cents is rejected (before the TIF pair check)", () => {
    // 5.5 × 0.51 = 2.805
    const i = limitBuy({ tif: "FOK", price: 510_000n as never, size: 5_500_000n as never });
    expect(normalizeIntent(i, m, NOW)).toBe(R.wholeCents);
    expect(normalizeIntent({ ...i, tif: "FAK" }, m, NOW)).toBe(R.wholeCents);
    // Whole cents → the pair check (7) is next.
    expect(normalizeIntent({ ...i, size: (5n * M) as never }, m, NOW)).toBe(R.limitTif);
    // GTC with the same notional is fine.
    expect(normalizeIntent({ ...i, tif: "GTC" }, m, NOW).ok).toBe(true);
  });
});

describe("normalizeIntent — check 7", () => {
  const m = market();

  it("type + TIF pairs", () => {
    expect(normalizeIntent(limitBuy({ tif: "GTC" }), m, NOW).ok).toBe(true);
    expect(normalizeIntent(limitBuy({ tif: "GTD", expiresAt: NOW + GTD_MIN_LEAD_MS }), m, NOW).ok).toBe(true);
    expect(normalizeIntent(limitBuy({ tif: "FAK" }), m, NOW)).toBe(R.limitTif);
    expect(normalizeIntent(limitSell({ tif: "FOK" }), m, NOW)).toBe(R.limitTif);
    expect(normalizeIntent(marketBuy({ tif: "FOK" }), m, NOW).ok).toBe(true);
    expect(normalizeIntent(marketBuy({ tif: "GTC" }), m, NOW)).toBe(R.marketTif);
    expect(normalizeIntent(marketSell({ tif: "GTD" }), m, NOW)).toBe(R.marketTif);
    expect(normalizeIntent(limitBuy({ type: "STOP" as never }), m, NOW)).toBe(R.orderType);
    expect(normalizeIntent(limitBuy({ tif: "IOC" as never }), m, NOW)).toBe(R.limitTif);
  });

  it("postOnly only with GTC / GTD", () => {
    expect(ok(normalizeIntent(limitBuy({ postOnly: true }), m, NOW)).postOnly).toBe(true);
    expect(normalizeIntent(limitSell({ postOnly: true, tif: "GTD", expiresAt: NOW + 600_000 }), m, NOW).ok).toBe(true);
    expect(normalizeIntent(marketBuy({ postOnly: true }), m, NOW)).toBe(R.postOnly);
    expect(normalizeIntent(marketSell({ postOnly: true, tif: "FOK" }), m, NOW)).toBe(R.postOnly);
    expect(ok(normalizeIntent(marketSell({ postOnly: false }), m, NOW)).postOnly).toBe(false);
  });

  it("GTD: expiresAt ≥ now + 3 min, expiration = ceil(expiresAt / 1000) + 60", () => {
    expect(normalizeIntent(limitBuy({ tif: "GTD" }), m, NOW)).toBe(R.gtdNoExpiry);
    expect(normalizeIntent(limitBuy({ tif: "GTD", expiresAt: Number.NaN }), m, NOW)).toBe(R.gtdNoExpiry);
    expect(normalizeIntent(limitBuy({ tif: "GTD", expiresAt: NOW + GTD_MIN_LEAD_MS - 1 }), m, NOW)).toBe(R.gtdTooSoon);
    const at = NOW + GTD_MIN_LEAD_MS;
    expect(ok(normalizeIntent(limitBuy({ tif: "GTD", expiresAt: at }), m, NOW)).expiration).toBe(at / 1000 + 60);
    expect(ok(normalizeIntent(limitBuy({ tif: "GTD", expiresAt: at + 1 }), m, NOW)).expiration).toBe(at / 1000 + 61);
    expect(ok(normalizeIntent(limitBuy(), m, NOW)).expiration).toBe(0);
    expect(normalizeIntent(limitBuy({ expiresAt: at }), m, NOW)).toBe(R.expiryNotGtd);
    expect(normalizeIntent(marketBuy({ expiresAt: at }), m, NOW)).toBe(R.expiryNotGtd);
  });

  it("check 6 fails before check 7", () => {
    expect(normalizeIntent(limitBuy({ price: 0n as never, tif: "FOK" }), m, NOW)).toBe(R.priceRange);
    expect(reason(normalizeIntent(limitBuy({ size: (4n * M) as never, tif: "FAK" }), m, NOW))).toMatch(
      /lower than the minimum/,
    );
  });

  it("carries the order fields", () => {
    const r = ok(normalizeIntent(limitSell({ tokenId: "t-down", price: 420_000n as never }), m, NOW));
    expect(r).toMatchObject({
      tokenId: "t-down",
      side: "SELL",
      type: "LIMIT",
      tif: "GTC",
      postOnly: false,
      price: 420_000n,
      size: 10n * M,
      amount: null,
      makerAmount: 10n * M,
      takerAmount: 4_200_000n,
      snapped: null,
    });
  });
});
