import { describe, expect, it } from "vitest";
import { golden } from "../../../test/fixtures/polymarket/golden.js";
import {
  AMOUNT_TOO_SMALL,
  AmountError,
  priceGridError,
  computeAmounts,
  roundAmount,
  type AmountsInput,
} from "./amounts.js";

function inputOf(c: ReturnType<typeof golden>["amounts"][number]): AmountsInput {
  const base = { side: c.side, price: BigInt(c.price), tickSize: c.tickSize };
  return c.type === "LIMIT"
    ? { type: "LIMIT", ...base, size: BigInt(c.size!) }
    : { type: "MARKET", ...base, amount: BigInt(c.amount!) };
}

describe("computeAmounts", () => {
  it("matches hand-checked reference values", () => {
    expect(
      computeAmounts({ type: "LIMIT", side: "BUY", price: 520_000n, size: 10_000_000n, tickSize: "0.01" }),
    ).toEqual({
      makerAmount: 5_200_000n,
      takerAmount: 10_000_000n,
    });
    expect(
      computeAmounts({ type: "MARKET", side: "BUY", price: 520_000n, amount: 10_000_000n, tickSize: "0.01" }),
    ).toEqual({
      makerAmount: 10_000_000n,
      takerAmount: 19_230_700n,
    });
  });

  const cases = golden().amounts;
  it(`matches the reference client on ${cases.length} golden vectors`, () => {
    let errors = 0;
    for (const c of cases) {
      const input = inputOf(c);
      if (c.error) {
        errors++;
        expect(() => computeAmounts(input), JSON.stringify(c)).toThrow(AmountError);
        continue;
      }
      expect(computeAmounts(input), JSON.stringify(c)).toEqual({
        makerAmount: BigInt(c.makerAmount!),
        takerAmount: BigInt(c.takerAmount!),
      });
    }
    expect(errors).toBeGreaterThan(0);
  });

  it("rejects protected BUYs whose implied price would reach the next tick", () => {
    const tooSmall = golden().amounts.find((c) => c.error === "too_small")!;
    expect(() => computeAmounts(inputOf(tooSmall))).toThrow(AMOUNT_TOO_SMALL);
  });

  it("rejects prices off the grid or out of range", () => {
    expect(priceGridError(515_000n, "0.01")).toMatch(/multiple/);
    expect(priceGridError(0n, "0.01")).toMatch(/between/);
    expect(priceGridError(995_000n, "0.01")).toMatch(/between/);
    expect(priceGridError(990_000n, "0.01")).toBeNull();
    expect(priceGridError(100n, "0.0001")).toBeNull();
  });

  it("rejects non-positive sizes and sizes that floor to zero", () => {
    expect(() => computeAmounts({ type: "LIMIT", side: "BUY", price: 500_000n, size: 0n, tickSize: "0.01" })).toThrow(
      AmountError,
    );
    expect(() =>
      computeAmounts({ type: "LIMIT", side: "BUY", price: 500_000n, size: 9_999n, tickSize: "0.01" }),
    ).toThrow(/zero/);
    expect(() =>
      computeAmounts({ type: "MARKET", side: "SELL", price: 500_000n, amount: -1n, tickSize: "0.01" }),
    ).toThrow(AmountError);
  });

  it("floors size to 2 decimals and keeps exact USD", () => {
    expect(
      computeAmounts({ type: "LIMIT", side: "SELL", price: 330_000n, size: 3_339_999n, tickSize: "0.01" }),
    ).toEqual({
      makerAmount: 3_330_000n,
      takerAmount: 1_098_900n,
    });
  });
});

describe("roundAmount", () => {
  it("keeps exact values and applies ceil(a+4) then floor(a) otherwise", () => {
    expect(roundAmount(1n, 4n, 2)).toBe(250_000n); // 0.25 exact
    expect(roundAmount(1n, 3n, 2)).toBe(330_000n); // 0.3333.. → ceil 0.333334 → floor 0.33
    expect(roundAmount(2n, 3n, 4)).toBe(666_600n); // 0.6666.. → ceil 0.66666667 → floor 0.6666
    expect(roundAmount(10_000_000n, 520_000n, 4)).toBe(19_230_700n);
  });
});
