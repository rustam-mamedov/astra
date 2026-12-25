import { describe, expect, it } from "vitest";
import { nextMark } from "./mark.js";

describe("nextMark", () => {
  it("mid when the spread is ≤ 10¢ (inclusive)", () => {
    expect(nextMark(410_000n, 500_000n, 700_000n, null)).toBe(455_000n);
    expect(nextMark(400_000n, 500_000n, 700_000n, null)).toBe(450_000n);
    expect(nextMark(400_000n, 400_000n, null, null)).toBe(400_000n);
  });

  it("mid is rounded half-even to micros", () => {
    expect(nextMark(400_000n, 400_003n, null, null)).toBe(400_002n); // 400_001.5 → even
    expect(nextMark(400_002n, 400_003n, null, null)).toBe(400_002n); // 400_002.5 → even
    expect(nextMark(400_001n, 400_004n, null, null)).toBe(400_002n); // 400_002.5 → even
  });

  it("last trade when the spread is wider or a side is empty; previous mark without trades", () => {
    expect(nextMark(399_999n, 500_000n, 700_000n, 1n)).toBe(700_000n);
    expect(nextMark(null, 500_000n, 700_000n, 1n)).toBe(700_000n);
    expect(nextMark(400_000n, null, 700_000n, 1n)).toBe(700_000n);
    expect(nextMark(null, null, null, 123_000n)).toBe(123_000n);
    expect(nextMark(100_000n, 900_000n, null, 123_000n)).toBe(123_000n);
    expect(nextMark(null, null, null, null)).toBeNull();
  });
});
