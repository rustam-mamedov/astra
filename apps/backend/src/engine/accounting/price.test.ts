import { DecimalError } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { complement, parseExactPrice } from "./price.js";

describe("parseExactPrice", () => {
  it("keeps every decimal", () => {
    expect(parseExactPrice("0.061999999873")).toEqual({ num: 61_999_999_873n, den: 10n ** 12n });
    expect(parseExactPrice("0.5")).toEqual({ num: 5n, den: 10n });
    expect(parseExactPrice("1")).toEqual({ num: 1n, den: 1n });
    expect(parseExactPrice("1.000")).toEqual({ num: 1000n, den: 1000n });
    expect(parseExactPrice(`0.${"0".repeat(39)}1`)).toEqual({ num: 1n, den: 10n ** 40n });
  });

  it("rejects out of (0, 1] and malformed input", () => {
    for (const bad of ["0", "0.000", "1.0000001", "2", "-0.5", "+0.5", ".5", "0.", "", " 0.5", "5e-1", "0x1", "abc"]) {
      expect(() => parseExactPrice(bad), bad).toThrow(DecimalError);
    }
    expect(() => parseExactPrice(`0.${"1".repeat(41)}`)).toThrow(DecimalError);
    expect(() => parseExactPrice(null as unknown as string)).toThrow(DecimalError);
  });
});

describe("complement", () => {
  it("1 − p exactly", () => {
    const p = parseExactPrice("0.630000040700");
    expect(complement(p)).toEqual({ num: 369_999_959_300n, den: 10n ** 12n });
    expect(complement(complement(p))).toEqual(p);
    expect(complement(parseExactPrice("1")).num).toBe(0n);
  });
});
