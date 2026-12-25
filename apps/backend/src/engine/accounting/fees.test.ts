import { describe, expect, it } from "vitest";
import type { FeeSchedule } from "../../venues/types.js";
import { exactOf, maxFeeLimit, maxFeeMarketBuy, takerFee } from "./fees.js";

const crypto: FeeSchedule = { rate: 70_000n, exponent: 1, takerOnly: true, rebateRate: 200_000n };

describe("takerFee", () => {
  it("C × rate × p(1−p), truncated to 5 dp", () => {
    // 100 × 0.07 × 0.5 × 0.5 = 1.75
    expect(takerFee(100_000_000n, exactOf(500_000n), true, crypto)).toBe(1_750_000n);
    // 8.108109 × 0.07 × 0.37 × 0.63 = 0.13230001…
    expect(takerFee(8_108_109n, exactOf(370_000n), true, crypto)).toBe(132_300n);
  });

  it("takes a price with more than 6 decimals exactly", () => {
    const p = { num: 61_999_999_873n, den: 1_000_000_000_000n };
    // 10 × 0.07 × p(1−p) = 0.04070919… → 0.04070
    expect(takerFee(10_000_000n, p, true, crypto)).toBe(40_700n);
  });

  it("truncates, never rounds to the nearest (rate 0.04)", () => {
    const politics: FeeSchedule = { rate: 40_000n, exponent: 1, takerOnly: true, rebateRate: 250_000n };
    // 7.407407 × 0.04 × 0.27 × 0.73 = 0.05839999… → 0.05839 (half-even would give 0.05840)
    expect(takerFee(7_407_407n, exactOf(270_000n), true, politics)).toBe(58_390n);
    // 8.108 × 0.04 × 0.372 × 0.628 = 0.07576634… → 0.07576 (half-even would give 0.07577)
    expect(takerFee(8_108_000n, exactOf(372_000n), true, politics)).toBe(75_760n);
  });

  it("below 0.00001 is 0; makers and fee-free markets pay 0", () => {
    expect(takerFee(100n, exactOf(500_000n), true, crypto)).toBe(0n);
    expect(takerFee(100_000_000n, exactOf(500_000n), true, crypto, "maker")).toBe(0n);
    expect(takerFee(100_000_000n, exactOf(500_000n), false, crypto)).toBe(0n);
    expect(takerFee(100_000_000n, exactOf(500_000n), true, null)).toBe(0n);
  });

  it("exponent 2", () => {
    // 100 × 0.07 × 0.0625 = 0.4375
    expect(takerFee(100_000_000n, exactOf(500_000n), true, { ...crypto, exponent: 2 })).toBe(437_500n);
  });
});

describe("reserve fees", () => {
  it("limit: ceil at the order price; post-only 0", () => {
    // 10 × 0.07 × 0.3 × 0.7 = 0.147
    expect(maxFeeLimit(10_000_000n, 300_000n, true, crypto, false)).toBe(147_000n);
    // 1 share × 0.07 × 0.01 × 0.99 = 0.000693 → 0.00070
    expect(maxFeeLimit(1_000_000n, 10_000n, true, crypto, false)).toBe(700n);
    expect(maxFeeLimit(10_000_000n, 300_000n, true, crypto, true)).toBe(0n);
  });

  it("market BUY: amount × rate, ceil to 5 dp", () => {
    expect(maxFeeMarketBuy(5_000_000n, true, crypto)).toBe(350_000n);
    expect(maxFeeMarketBuy(1_000_001n, true, crypto)).toBe(70_010n);
    expect(maxFeeMarketBuy(5_000_000n, false, crypto)).toBe(0n);
  });
});
