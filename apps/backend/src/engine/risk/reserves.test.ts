import { describe, expect, it } from "vitest";
import { computeFill, type FillLeg } from "../accounting/fills.js";
import type { BotState, EngineOrder, EngineOrderStatus } from "../model.js";
import { CRYPTO_FEES, M, NO_FEES, bot, order, position } from "./__fixtures__/state.js";
import { applyReserve, buyReserve, cashReserve, freeCash, freeShares, shareReserve } from "./reserves.js";

const LIVE: EngineOrderStatus[] = [
  "pending_submit",
  "open",
  "partially_filled",
  "pending_cancel",
  "unknown",
  "reconciling",
];

/** Σ order reserves == bot totals. */
function expectInvariant(b: BotState, orders: EngineOrder[]): void {
  let cash = 0n;
  const shares = new Map<string, bigint>();
  for (const o of orders) {
    cash += o.reservedCash;
    if (o.reservedShares !== 0n) shares.set(o.tokenId, (shares.get(o.tokenId) ?? 0n) + o.reservedShares);
  }
  expect(b.reservedCash).toBe(cash);
  expect(b.reservedShares).toEqual(shares);
}

describe("buyReserve", () => {
  it("LIMIT: notional (ceil) + max fee at the order price; post-only 0 fee", () => {
    // 10 × 0.3 = 3; fee 10 × 0.07 × 0.3 × 0.7 = 0.147
    expect(buyReserve("LIMIT", 300_000n, 10n * M, null, false, CRYPTO_FEES)).toBe(3_147_000n);
    expect(buyReserve("LIMIT", 300_000n, 10n * M, null, true, CRYPTO_FEES)).toBe(3_000_000n);
    expect(buyReserve("LIMIT", 300_000n, 10n * M, null, false, NO_FEES)).toBe(3_000_000n);
    // 1.000001 × 0.333 = 0.333000333 → 0.333001
    expect(buyReserve("LIMIT", 333_000n, 1_000_001n, null, true, NO_FEES)).toBe(333_001n);
    expect(buyReserve("LIMIT", 300_000n, 0n, null, false, CRYPTO_FEES)).toBe(0n);
  });

  it("MARKET: amount + amount × rate (ceil to 5 dp)", () => {
    expect(buyReserve("MARKET", 600_000n, 0n, 5n * M, false, CRYPTO_FEES)).toBe(5_350_000n);
    expect(buyReserve("MARKET", 600_000n, 0n, 5n * M, false, NO_FEES)).toBe(5n * M);
    expect(buyReserve("MARKET", 600_000n, 0n, 0n, false, CRYPTO_FEES)).toBe(0n);
  });
});

describe("buyReserve — property: it covers every fill the order can get", () => {
  let seed = 11;
  const rnd = (n: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed % n;
  };
  /** 1–4 makers at `limit` (micros) or better, each with up to 12 decimals of price. */
  const legsUpTo = (limit: number, maxShares: number): FillLeg[] =>
    Array.from({ length: 1 + rnd(4) }, () => {
      const micros = 1 + rnd(limit);
      const raw =
        micros === limit || rnd(4) === 0 ? BigInt(limit) * M : BigInt(micros - 1) * M + BigInt(rnd(1_000_000));
      return {
        assetId: "t-up",
        matchedAmount: BigInt(1 + rnd(maxShares)),
        priceRaw: `0.${String(raw === 0n ? 1n : raw).padStart(12, "0")}`,
      };
    });
  /** Every fourth market has no fee: nothing but the rounding of the notional separates the fill from the reserve. */
  const anyFees = () => ({
    feesEnabled: rnd(4) > 0,
    feeSchedule: { rate: BigInt(rnd(1_000_001)), exponent: 1 + rnd(3), takerOnly: true, rebateRate: 0n },
  });

  it("LIMIT: cost + fee at the limit or any better price never exceeds the reserve", () => {
    for (let i = 0; i < 5_000; i++) {
      const limit = (1 + rnd(999)) * 1_000;
      const legs = legsUpTo(limit, 20_000_000);
      const fees = anyFees();
      const fill = computeFill({ role: "taker", side: "BUY", tokenId: "t-up", legs }, fees);
      const reserve = buyReserve("LIMIT", BigInt(limit), fill.shares, null, false, fees);
      expect(fill.amount + fill.fee, JSON.stringify([limit, legs.map((l) => l.priceRaw)])).toBeLessThanOrEqual(reserve);
    }
  });

  it("MARKET: the fee on the spent amount never exceeds amount × rate, whatever the price", () => {
    for (let i = 0; i < 5_000; i++) {
      const legs = legsUpTo(999_000, 20_000_000);
      const fees = anyFees();
      const fill = computeFill({ role: "taker", side: "BUY", tokenId: "t-up", legs }, fees);
      if (fill.amount === 0n) continue;
      const reserve = buyReserve("MARKET", 999_000n, 0n, fill.amount, false, fees);
      expect(fill.amount + fill.fee).toBeLessThanOrEqual(reserve);
    }
  });
});

describe("order reserve", () => {
  it("BUY LIMIT keeps the whole unbooked remainder in every live status", () => {
    for (const status of LIVE) {
      const o = order({ price: 300_000n, size: 10n * M, status });
      expect(cashReserve(o, CRYPTO_FEES)).toBe(3_147_000n);
    }
  });

  it("decreases only as fills are booked", () => {
    const o = order({ price: 300_000n, size: 10n * M, status: "partially_filled", venueMatched: 7n * M });
    // Venue matched 7, nothing booked: the reserve stays whole.
    expect(cashReserve(o, CRYPTO_FEES)).toBe(3_147_000n);
    o.filled = 4n * M;
    o.filledAmount = 1_200_000n;
    // 6 left: 1.8 + 6 × 0.07 × 0.21 = 1.8882
    expect(cashReserve(o, CRYPTO_FEES)).toBe(1_888_200n);
  });

  it("final status keeps only the matched-unbooked part", () => {
    const o = order({ price: 300_000n, size: 10n * M, status: "filled", venueMatched: 10n * M, filled: 4n * M });
    expect(cashReserve(o, CRYPTO_FEES)).toBe(1_888_200n);
    o.filled = 10n * M;
    expect(cashReserve(o, CRYPTO_FEES)).toBe(0n);
    // Cancelled after 6 matched, 4 booked: 2 unbooked = 0.6 + 2 × 0.0147.
    const c = order({ price: 300_000n, size: 10n * M, status: "cancelled", venueMatched: 6n * M, filled: 4n * M });
    expect(cashReserve(c, CRYPTO_FEES)).toBe(629_400n);
    // Cancel / reject without matches releases everything at once.
    expect(cashReserve(order({ status: "cancelled" }), CRYPTO_FEES)).toBe(0n);
    expect(cashReserve(order({ status: "rejected" }), CRYPTO_FEES)).toBe(0n);
    // Booked beyond venueMatched (WS fill before the status) never goes negative.
    expect(cashReserve(order({ status: "cancelled", venueMatched: 1n * M, filled: 2n * M }), CRYPTO_FEES)).toBe(0n);
  });

  it("post-only BUY reserves no fee", () => {
    const o = order({ price: 300_000n, size: 10n * M, postOnly: true });
    expect(cashReserve(o, CRYPTO_FEES)).toBe(3n * M);
  });

  it("MARKET BUY: amount + fee, reduced by booked USD", () => {
    const o = order({
      type: "MARKET",
      tif: "FAK",
      price: 600_000n,
      size: 0n,
      amount: 5n * M,
      status: "pending_submit",
    });
    expect(cashReserve(o, CRYPTO_FEES)).toBe(5_350_000n);
    o.filled = 3_333_333n;
    o.filledAmount = 2n * M;
    // 3 + 0.21
    expect(cashReserve(o, CRYPTO_FEES)).toBe(3_210_000n);
  });

  it("MARKET BUY final: matched-unbooked valued at the worst price, capped by the unspent amount", () => {
    const o = order({ type: "MARKET", tif: "FAK", price: 600_000n, size: 0n, amount: 5n * M, status: "cancelled" });
    o.venueMatched = 8n * M; // 8 × 0.6 = 4.8 ≤ 5
    expect(cashReserve(o, CRYPTO_FEES)).toBe(4_800_000n + 336_000n);
    o.venueMatched = 8_333_333n; // 4.9999998 → 5.000000 (ceil) = the cap
    o.status = "filled";
    expect(cashReserve(o, CRYPTO_FEES)).toBe(5_350_000n);
    o.venueMatched = 9n * M; // 5.4 > 5 → the amount caps
    expect(cashReserve(o, CRYPTO_FEES)).toBe(5_350_000n);
    o.filled = 9n * M;
    o.filledAmount = 4_950_000n;
    expect(cashReserve(o, CRYPTO_FEES)).toBe(0n);
    // FAK killed without a match.
    expect(cashReserve({ ...o, venueMatched: 0n, filled: 0n, filledAmount: 0n }, CRYPTO_FEES)).toBe(0n);
  });

  it("SELL reserves shares: live remainder, then matched-unbooked", () => {
    const o = order({ side: "SELL", size: 10n * M, status: "open" });
    expect(shareReserve(o)).toBe(10n * M);
    o.filled = 3n * M;
    expect(shareReserve(o)).toBe(7n * M);
    o.status = "cancelled";
    o.venueMatched = 5n * M;
    expect(shareReserve(o)).toBe(2n * M);
    o.filled = 5n * M;
    expect(shareReserve(o)).toBe(0n);
    const m = order({ side: "SELL", type: "MARKET", tif: "FOK", size: 4n * M, status: "unknown" });
    expect(shareReserve(m)).toBe(4n * M);
  });
});

describe("applyReserve", () => {
  it("moves the bot totals by the change and keeps Σ order reserves == bot totals", () => {
    const b = bot();
    const buy = order({ price: 300_000n, size: 10n * M, status: "pending_submit" });
    const sell1 = order({ side: "SELL", tokenId: "t-up", size: 4n * M, status: "pending_submit" });
    const sell2 = order({ side: "SELL", tokenId: "t-up", size: 2n * M, status: "pending_submit" });
    const sell3 = order({ side: "SELL", tokenId: "t-down", size: 1n * M, status: "pending_submit" });
    const all = [buy, sell1, sell2, sell3];
    for (const o of all) applyReserve(b, o, CRYPTO_FEES);
    expect(b.reservedCash).toBe(3_147_000n);
    expect(b.reservedShares.get("t-up")).toBe(6n * M);
    expectInvariant(b, all);

    // HTTP says matched 10: nothing changes until the fills are booked.
    buy.status = "filled";
    buy.venueMatched = 10n * M;
    applyReserve(b, buy, CRYPTO_FEES);
    expect(b.reservedCash).toBe(3_147_000n);
    // Booking 4 of 10.
    buy.filled = 4n * M;
    applyReserve(b, buy, CRYPTO_FEES);
    expect(b.reservedCash).toBe(1_888_200n);
    expectInvariant(b, all);
    // Booking the rest releases everything.
    buy.filled = 10n * M;
    applyReserve(b, buy, CRYPTO_FEES);
    expect(b.reservedCash).toBe(0n);

    // Cancel of an untouched SELL releases its shares; the key disappears at zero.
    sell1.status = "cancelled";
    applyReserve(b, sell1, CRYPTO_FEES);
    expect(b.reservedShares.get("t-up")).toBe(2n * M);
    sell2.status = "rejected";
    applyReserve(b, sell2, CRYPTO_FEES);
    expect(b.reservedShares.has("t-up")).toBe(false);
    expect(b.reservedShares.get("t-down")).toBe(1n * M);
    expectInvariant(b, all);

    // Idempotent.
    applyReserve(b, sell3, CRYPTO_FEES);
    applyReserve(b, sell3, CRYPTO_FEES);
    expectInvariant(b, all);
  });

  it("a fee schedule change re-prices the reserve by delta", () => {
    const b = bot();
    const o = order({ price: 300_000n, size: 10n * M });
    applyReserve(b, o, NO_FEES);
    expect(b.reservedCash).toBe(3n * M);
    applyReserve(b, o, CRYPTO_FEES);
    expect(b.reservedCash).toBe(3_147_000n);
    expectInvariant(b, [o]);
  });
});

describe("free cash and shares", () => {
  it("free cash = cash − reserved − pending command", () => {
    const b = bot();
    b.acct.cash = 100n * M;
    b.reservedCash = 30n * M;
    b.pendingCommand = 20n * M;
    expect(freeCash(b)).toBe(50n * M);
    b.reservedCash = 90n * M;
    expect(freeCash(b)).toBe(-10n * M);
  });

  it("free shares = open position − SELL reserves of the token", () => {
    const b = bot();
    b.positions.set("t-up", position({ shares: 10n * M }));
    b.reservedShares.set("t-up", 7n * M);
    expect(freeShares(b, "t-up")).toBe(3n * M);
    expect(freeShares(b, "t-down")).toBe(0n);
    b.positions.get("t-up")!.status = "resolved";
    expect(freeShares(b, "t-up")).toBe(-7n * M);
  });
});
