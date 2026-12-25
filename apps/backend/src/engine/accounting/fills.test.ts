import { describe, expect, it } from "vitest";
import type { FeeSchedule } from "../../venues/types.js";
import { AccountingError } from "./errors.js";
import { takerFee } from "./fees.js";
import { computeFill, type FeeContext, type FillLeg, type OwnFillInput } from "./fills.js";
import { parseExactPrice } from "./price.js";

const crypto: FeeSchedule = { rate: 70_000n, exponent: 1, takerOnly: true, rebateRate: 200_000n };
const fees: FeeContext = { feesEnabled: true, feeSchedule: crypto };
const noFees: FeeContext = { feesEnabled: false, feeSchedule: null };

const YES = "yes-token";
const NO = "no-token";
const leg = (assetId: string, matchedAmount: bigint, priceRaw: string): FillLeg => ({
  assetId,
  matchedAmount,
  priceRaw,
});
const taker = (side: "BUY" | "SELL", legs: FillLeg[]): OwnFillInput => ({ role: "taker", side, tokenId: YES, legs });

describe("computeFill — rounding of the USD amount", () => {
  it("a taker BUY costs the nearest micro plus a truncated fee; a SELL brings the floor", () => {
    const politics = { feesEnabled: true, feeSchedule: { ...crypto, rate: 40_000n, rebateRate: 250_000n } };
    // 8.108109 × 0.37 = 3.00000033: ceil would charge 3.000001.
    expect(computeFill(taker("BUY", [leg(YES, 8_108_109n, "0.37")]), politics).amount).toBe(3_000_000n);
    // 7.407407 × 0.27 = 1.99999989: floor would charge 1.999999.
    const buy = computeFill(taker("BUY", [leg(YES, 7_407_407n, "0.27")]), politics);
    expect(buy.amount).toBe(2_000_000n);
    expect(buy.fee).toBe(58_390n); // 0.05839999…
    const sell = computeFill(taker("SELL", [leg(YES, 7_407_407n, "0.27")]), politics);
    expect(sell.amount).toBe(1_999_999n);
    expect(sell.fee).toBe(58_390n);
  });

  it("a maker BUY books the ceiling", () => {
    const b = computeFill({ role: "maker", side: "BUY", tokenId: YES, legs: [leg(YES, 8_108_109n, "0.37")] }, fees);
    expect(b.amount).toBe(3_000_001n);
    expect(b.fee).toBe(0n);
  });
});

describe("computeFill — prices with more than 6 decimals", () => {
  it("complementary maker: taker price = 1 − price, USD rounded once", () => {
    // Maker rests on NO at 0.6300000407 → our taker BUY of YES at 0.3699999593.
    const f = computeFill(taker("BUY", [leg(NO, 8_108_109n, "0.630000040700")]), fees);
    expect(f.shares).toBe(8_108_109n);
    // Exact 8.108109 × 0.3699999593 = 2.99999999999996… → nearest micro 3.000000. Rounding the price first
    // (0.37 → 3.00000033) and then taking the ceiling would give 3.000001; the floor of the exact sum, 2.999999.
    expect(f.amount).toBe(3_000_000n);
    expect(f.price).toBe(370_000n);
    // 8.108109 × 0.07 × p(1−p) = 0.13230000854… → 0.13230
    expect(f.fee).toBe(132_300n);
    expect(f.legs[0]!.p).toEqual({ num: 369_999_959_300n, den: 10n ** 12n });
  });

  it("same-token maker: the price is used as it is", () => {
    const f = computeFill(taker("BUY", [leg(YES, 10_000_000n, "0.061999999873")]), fees);
    expect(f.amount).toBe(620_000n); // 0.61999999873 → nearest micro
    expect(f.price).toBe(62_000n);
    expect(f.fee).toBe(takerFee(10_000_000n, parseExactPrice("0.061999999873"), true, crypto));
    expect(f.fee).toBe(40_700n); // 0.0407091… truncated
    const sell = computeFill(taker("SELL", [leg(YES, 10_000_000n, "0.061999999873")]), fees);
    expect(sell.amount).toBe(619_999n); // floor
  });
});

describe("computeFill — taker over several maker orders", () => {
  const legs = [leg(YES, 10_000_000n, "0.5"), leg(YES, 5_000_000n, "0.3000001"), leg(NO, 7_000_000n, "0.6")];

  it("Σ shares, Σ shares × price exactly, one rounding per side", () => {
    // 10 × 0.5 + 5 × 0.3000001 + 7 × 0.4 = 9.3000005
    const buy = computeFill(taker("BUY", legs), fees);
    expect(buy.shares).toBe(22_000_000n);
    expect(buy.amount).toBe(9_300_000n); // half-even: a tie goes to the even micro
    expect(buy.price).toBe(422_727n); // 9.3000005 / 22 = 0.42272729…
    // 0.07 × 22 × p(1−p) at the VWAP p = 9.3000005 / 22: 0.3758045… → 0.37580
    expect(buy.fee).toBe(375_800n);
    const sell = computeFill(taker("SELL", legs), fees);
    expect(sell.amount).toBe(9_300_000n);
  });

  it("fee is rounded once for the whole fill (not per leg)", () => {
    // Each leg: 0.000343 × 0.07 × 0.25 = 0.0000060025 → 0.00001 per leg, but 0.000012005 → 0.00001 in total.
    const f = computeFill(taker("BUY", [leg(YES, 343n, "0.5"), leg(YES, 343n, "0.5")]), fees);
    expect(f.fee).toBe(10n);
  });

  it("the fee is charged at the VWAP of the fill, not summed per leg", () => {
    // A BUY against three makers of the complementary token: 12 @ 0.62 + 6 @ 0.65 + 9.500003 @ 0.65 = 17.51500195.
    const f = computeFill(
      taker("BUY", [leg(NO, 12_000_000n, "0.38"), leg(NO, 6_000_000n, "0.35"), leg(NO, 9_500_003n, "0.35")]),
      fees,
    );
    expect(f.shares).toBe(27_500_003n);
    expect(f.amount).toBe(17_515_002n);
    expect(f.fee).toBe(445_160n); // 0.4451676…; per leg: 0.197904 + 0.09555 + 0.151287 = 0.44474
  });

  it("a taker SELL over several legs pays the fee at its VWAP too", () => {
    const f = computeFill(taker("SELL", [leg(YES, 10_000_000n, "0.6"), leg(YES, 10_000_000n, "0.5")]), fees);
    expect(f.amount).toBe(11_000_000n);
    expect(f.fee).toBe(346_500n); // 20 × 0.07 × 0.55 × 0.45; per leg 0.168 + 0.175 = 0.343
  });

  it("exponent 2: (p̄(1−p̄))² at the VWAP", () => {
    const sq = { feesEnabled: true, feeSchedule: { ...crypto, exponent: 2 } };
    const f = computeFill(taker("BUY", [leg(YES, 10_000_000n, "0.2"), leg(YES, 10_000_000n, "0.8")]), sq);
    expect(f.fee).toBe(87_500n); // 20 × 0.07 × 0.25²; per leg 2 × 10 × 0.07 × 0.16² = 0.03584
  });

  it("mixed denominators line up", () => {
    const f = computeFill(taker("BUY", [leg(YES, 1n, "0.1"), leg(YES, 1n, "0.123456789")]), noFees);
    // 1e-6 × (0.1 + 0.123456789) USD = 0.000000223456789 USD → half-even 0 micros
    expect(f.amount).toBe(0n);
    expect(f.price).toBe(111_728n); // 0.1117283945 → half-even
    expect(f.fee).toBe(0n);
  });
});

describe("computeFill — our maker order", () => {
  it("own matched_amount and price, fee 0", () => {
    const f = computeFill({ role: "maker", side: "SELL", tokenId: YES, legs: [leg(YES, 3_333_333n, "0.33")] }, fees);
    expect(f.shares).toBe(3_333_333n);
    expect(f.amount).toBe(1_099_999n); // 1.09999989 → floor
    expect(f.price).toBe(330_000n);
    expect(f.fee).toBe(0n);
    const b = computeFill({ role: "maker", side: "BUY", tokenId: YES, legs: [leg(YES, 3_333_333n, "0.33")] }, fees);
    expect(b.amount).toBe(1_100_000n);
  });

  it("rejects a leg on another token or more than one leg", () => {
    expect(() => computeFill({ role: "maker", side: "BUY", tokenId: YES, legs: [leg(NO, 1n, "0.5")] }, fees)).toThrow(
      AccountingError,
    );
    expect(() =>
      computeFill({ role: "maker", side: "BUY", tokenId: YES, legs: [leg(YES, 1n, "0.5"), leg(YES, 1n, "0.5")] }, fees),
    ).toThrow(AccountingError);
  });
});

describe("computeFill — invalid input", () => {
  it("throws", () => {
    expect(() => computeFill(taker("BUY", []), fees)).toThrow(AccountingError);
    expect(() => computeFill(taker("BUY", [leg(YES, 0n, "0.5")]), fees)).toThrow(AccountingError);
    expect(() => computeFill(taker("BUY", [leg(NO, 1n, "1")]), fees)).toThrow(AccountingError); // complement 0
    expect(() => computeFill(taker("BUY", [leg(YES, 1n, "1.5")]), fees)).toThrow();
  });
});

describe("computeFill — property: one rounding bounds", () => {
  it("taker BUY amount is the nearest micro and SELL the floor of the exact sum", () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed % n;
    };
    for (let i = 0; i < 500; i++) {
      const legs: FillLeg[] = [];
      const k = 1 + rnd(4);
      for (let j = 0; j < k; j++) {
        const decimals = 1 + rnd(12);
        const num = 1 + rnd(10 ** Math.min(decimals, 9) - 1);
        const raw = `0.${String(num).padStart(decimals, "0")}`;
        legs.push(leg(rnd(2) === 0 ? YES : NO, BigInt(1 + rnd(50_000_000)), raw));
      }
      const buy = computeFill(taker("BUY", legs), fees);
      const sell = computeFill(taker("SELL", legs), fees);
      expect(buy.shares).toBe(sell.shares);
      expect(buy.amount - sell.amount).toBeGreaterThanOrEqual(0n);
      expect(buy.amount - sell.amount).toBeLessThanOrEqual(1n);
      expect(buy.fee).toBe(sell.fee);
      expect(buy.fee % 10n).toBe(0n);
    }
  });
});
