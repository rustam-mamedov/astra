import { describe, expect, it } from "vitest";
import { formatMoney, formatUnallocated, isShort } from "./format";

describe("formatMoney", () => {
  it("rounds half-even, or away from zero with `up`", () => {
    expect(formatMoney("1234.565")).toBe("$1,234.56");
    expect(formatMoney("-0.004")).toBe("$0.00");
    expect(formatMoney("0.000048", { up: true })).toBe("$0.01");
    expect(formatMoney("-0.000048", { up: true })).toBe("−$0.01");
    expect(formatMoney("2.5", { up: true })).toBe("$2.50");
  });
});

describe("formatUnallocated", () => {
  it("never shows a shortfall as $0.00 (a balance mismatch of $0.000048)", () => {
    expect(isShort("-0.000048")).toBe(true);
    expect(formatUnallocated("-0.000048")).toBe("−$0.01");
    expect(formatUnallocated("-12.341")).toBe("−$12.35");
  });

  it("keeps the usual rounding for cash that is there", () => {
    expect(isShort("0")).toBe(false);
    expect(formatUnallocated("0")).toBe("$0.00");
    expect(formatUnallocated("0.004")).toBe("$0.00");
    expect(formatUnallocated("12.345")).toBe("$12.34");
  });
});
