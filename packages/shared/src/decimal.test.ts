import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEC_RE,
  Dec,
  Dec8,
  fitsInt8,
  INT8_MAX,
  DecimalError,
  ONE,
  divRound,
  formatDec,
  fromDec,
  groupThousands,
  mulDiv,
  notional,
  parseDec,
  parseDecRound,
  percentToRatio,
  priceToCents,
  ratio,
  roundSize,
  roundToTick,
  sumDec,
  toDec,
  type Rounding,
} from "./decimal.js";

const MODES: Rounding[] = ["floor", "ceil", "halfEven", "trunc"];
const big = fc.bigInt({ min: -(10n ** 24n), max: 10n ** 24n });
const nonZero = big.filter((d) => d !== 0n);

describe("parseDec", () => {
  it.each([
    ["0", 0n],
    ["12.5", 12_500_000n],
    ["0.62", 620_000n],
    ["-0.000001", -1n],
    ["1000000", 1_000_000_000_000n],
    ["0.520000000", 520_000n], // trailing zeros beyond scale carry no information
    ["007.1", 7_100_000n],
  ])("%s → %s", (s, v) => expect(parseDec(s)).toBe(v));

  it.each(["", " 1", "1 ", "+1", "1e6", "1.", ".5", "0x10", "NaN", "1,5", "--1", "0.0000001"])("rejects %j", (s) =>
    expect(() => parseDec(s)).toThrow(DecimalError),
  );

  it("supports other scales", () => {
    expect(parseDec("65000.12345678", 8)).toBe(6_500_012_345_678n);
    expect(parseDec("20", 4)).toBe(200_000n);
    expect(parseDec("3", 0)).toBe(3n);
    expect(() => parseDec("3.5", 0)).toThrow(DecimalError);
  });

  it("round-trips with formatDec (property)", () => {
    fc.assert(fc.property(big, (v) => parseDec(formatDec(v)) === v));
    fc.assert(fc.property(big, (v) => parseDec(formatDec(v, 8), 8) === v));
  });

  it("formatDec output always matches the wire regex within the int8 range (property)", () => {
    const int8 = fc.bigInt({ min: -(2n ** 63n) + 1n, max: 2n ** 63n - 1n });
    fc.assert(fc.property(int8, (v) => DEC_RE.test(toDec(v))));
    expect(DEC_RE.test("1".repeat(14))).toBe(false);
  });

  it("fitsInt8 bounds stored values", () => {
    expect(fitsInt8(parseDec("9223372036854.775807"))).toBe(true);
    expect(fitsInt8(parseDec("9223372036854.775808"))).toBe(false);
    expect(fitsInt8(parseDec("-9223372036854.775807"))).toBe(true);
    expect(fitsInt8(parseDec("9999999999999.999999"))).toBe(false);
  });

  it("every string accepted by Dec / Dec8 fits int8 (property)", () => {
    const digits = fc.stringMatching(/^-?\d{1,13}(\.\d{1,6})?$/);
    fc.assert(fc.property(digits, (s) => !Dec.safeParse(s).success || fitsInt8(parseDec(s))));
    const digits8 = fc.stringMatching(/^-?\d{1,11}(\.\d{1,8})?$/);
    fc.assert(fc.property(digits8, (s) => !Dec8.safeParse(s).success || fitsInt8(parseDec(s, 8))));
    expect(Dec.safeParse("9223372036854.775807").success).toBe(true);
    expect(Dec.safeParse("9300000000000").success).toBe(false);
    expect(Dec8.safeParse("92233720368.54775807").success).toBe(true);
    expect(Dec8.safeParse("99999999999").success).toBe(false);
  });

  it("every int8 value, including near ±INT8_MAX, is accepted by Dec / Dec8 (property)", () => {
    const edge = fc.bigInt({ min: 0n, max: 10n ** 6n });
    const int8 = fc.oneof(
      fc.bigInt({ min: -INT8_MAX, max: INT8_MAX }),
      edge.map((d) => INT8_MAX - d),
      edge.map((d) => -INT8_MAX + d),
    );
    fc.assert(fc.property(int8, (v) => Dec.safeParse(toDec(v)).success));
    // Dec8 keeps 11 integer digits: every int8 value at scale 8 (≈ 9.2e10) fits.
    fc.assert(fc.property(int8, (v) => Dec8.safeParse(formatDec(v, 8)).success));
    expect(Dec.safeParse(toDec(INT8_MAX + 1n)).success).toBe(false);
    expect(Dec.safeParse(toDec(-INT8_MAX - 1n)).success).toBe(false);
  });

  it("roundSize rejects invalid decimals", () => {
    expect(() => roundSize(1n, -1, "floor")).toThrow(DecimalError);
    expect(() => roundSize(1n, 1.5, "floor")).toThrow(DecimalError);
  });
});

describe("parseDecRound", () => {
  it("rounds extra precision explicitly", () => {
    expect(parseDecRound("0.1234565", 6, "halfEven")).toBe(123_456n);
    expect(parseDecRound("0.1234575", 6, "halfEven")).toBe(123_458n);
    expect(parseDecRound("0.1234561", 6, "ceil")).toBe(123_457n);
    expect(parseDecRound("-0.1234561", 6, "floor")).toBe(-123_457n);
    expect(parseDecRound("65000.123456789", 8, "halfEven")).toBe(6_500_012_345_679n);
    expect(parseDecRound("1.5", 6, "halfEven")).toBe(1_500_000n);
  });

  it("equals rounding the exact value (property)", () => {
    fc.assert(
      fc.property(big, fc.integer({ min: 0, max: 12 }), fc.constantFrom(...MODES), (v, scale, mode) => {
        // `v` at 12 decimals, written out exactly.
        expect(parseDecRound(formatDec(v, 12), scale, mode)).toBe(divRound(v, 10n ** BigInt(12 - scale), mode));
      }),
    );
  });
});

describe("formatDec", () => {
  it.each([
    [12_500_000n, {}, "12.5"],
    [0n, {}, "0"],
    [-1n, {}, "-0.000001"],
    [12_500_000n, { fixed: 2 }, "12.50"],
    [12_345_678n, { fixed: 2 }, "12.35"],
    [12_345_000n, { fixed: 2 }, "12.34"], // half-even
    [12_355_000n, { fixed: 2 }, "12.36"],
    [-4_000n, { fixed: 2 }, "0.00"], // no negative zero
    [12_345_678n, { maxFrac: 2, rounding: "floor" }, "12.34"],
    [12_000_000n, { minFrac: 2 }, "12.00"],
    [12_300_000n, { minFrac: 2 }, "12.30"],
    [12_345_600n, { minFrac: 2 }, "12.3456"],
    [5n, { fixed: 8 }, "0.00000500"],
  ] as const)("%s %j → %s", (v, opts, out) => expect(formatDec(v, 6, opts)).toBe(out));

  it("never uses exponent notation", () => {
    expect(formatDec(10n ** 30n)).toBe(`1${"0".repeat(24)}`);
  });
});

describe("divRound / mulDiv", () => {
  it.each([
    [7n, 2n, "floor", 3n],
    [7n, 2n, "ceil", 4n],
    [7n, 2n, "trunc", 3n],
    [5n, 2n, "halfEven", 2n],
    [7n, 2n, "halfEven", 4n],
    [-7n, 2n, "floor", -4n],
    [-7n, 2n, "ceil", -3n],
    [-7n, 2n, "trunc", -3n],
    [-5n, 2n, "halfEven", -2n],
    [-7n, 2n, "halfEven", -4n],
    [7n, -2n, "floor", -4n],
    [11n, 4n, "halfEven", 3n],
    [9n, 4n, "halfEven", 2n],
  ] as const)("%s/%s %s = %s", (n, d, m, q) => expect(divRound(n, d, m)).toBe(q));

  it("throws on zero divisor", () => expect(() => divRound(1n, 0n, "floor")).toThrow(DecimalError));

  it("brackets the exact quotient (property)", () => {
    fc.assert(
      fc.property(big, nonZero, (n, d) => {
        const f = divRound(n, d, "floor");
        const c = divRound(n, d, "ceil");
        const h = divRound(n, d, "halfEven");
        const t = divRound(n, d, "trunc");
        // floor ≤ n/d ≤ ceil, and ceil − floor ∈ {0, 1}
        const ad = d < 0n ? -d : d;
        const nn = d < 0n ? -n : n;
        expect(f * ad <= nn && nn <= c * ad).toBe(true);
        expect(c - f === 0n || c - f === 1n).toBe(true);
        expect(h === f || h === c).toBe(true);
        expect(t === f || t === c).toBe(true);
        // |n − h·d| ≤ |d|/2
        const err = nn - h * ad;
        expect((err < 0n ? -err : err) * 2n <= ad).toBe(true);
      }),
    );
  });

  it("mulDiv is exact when divisible", () => {
    fc.assert(fc.property(big, big, nonZero, (a, b, d) => MODES.every((m) => mulDiv(a * d, b, d, m) === a * b)));
  });
});

describe("money helpers", () => {
  it("notional", () => {
    expect(notional(10_000_000n, 520_000n, "ceil")).toBe(5_200_000n);
    expect(notional(19_230_700n, 520_000n, "floor")).toBe(9_999_964n);
    expect(notional(1n, 520_000n, "ceil")).toBe(1n);
    expect(notional(1n, 520_000n, "floor")).toBe(0n);
  });

  it("ratio", () => {
    expect(ratio(1n, 3n)).toBe(333_333n);
    expect(ratio(2n, 3n)).toBe(666_667n);
    expect(ratio(5n, 0n)).toBe(0n);
    expect(ratio(-1n, 8n)).toBe(-125_000n);
  });

  it("roundToTick", () => {
    expect(roundToTick(523_000n, 10_000n, "floor")).toBe(520_000n);
    expect(roundToTick(523_000n, 10_000n, "ceil")).toBe(530_000n);
    expect(roundToTick(525_000n, 10_000n, "halfEven")).toBe(520_000n);
    expect(roundToTick(520_000n, 1_000n, "ceil")).toBe(520_000n);
    expect(() => roundToTick(1n, 0n, "floor")).toThrow(DecimalError);
  });

  it("roundToTick / roundSize stay on the grid, less than one step away, on the side of the mode (property)", () => {
    const micros = fc.bigInt({ min: -(10n ** 15n), max: 10n ** 15n });
    const check = (v: bigint, r: bigint, step: bigint, mode: Rounding) => {
      expect(r % step).toBe(0n);
      const moved = r - v;
      if (mode === "floor") expect(moved <= 0n && moved > -step).toBe(true);
      if (mode === "ceil") expect(moved >= 0n && moved < step).toBe(true);
      if (mode === "trunc") expect(v < 0n ? moved >= 0n && moved < step : moved <= 0n && moved > -step).toBe(true);
      if (mode === "halfEven") expect((moved < 0n ? -moved : moved) * 2n <= step).toBe(true);
    };
    const mode = fc.constantFrom(...MODES);
    fc.assert(
      fc.property(micros, fc.constantFrom(100n, 1_000n, 2_500n, 5_000n, 10_000n, 100_000n), mode, (v, tick, m) =>
        check(v, roundToTick(v, tick, m), tick, m),
      ),
    );
    fc.assert(
      fc.property(micros, fc.integer({ min: 0, max: 6 }), mode, (v, decimals, m) =>
        check(v, roundSize(v, decimals, m), 10n ** BigInt(6 - decimals), m),
      ),
    );
  });

  it("roundSize", () => {
    expect(roundSize(19_230_769n, 2, "floor")).toBe(19_230_000n);
    expect(roundSize(19_230_769n, 4, "floor")).toBe(19_230_700n);
    expect(roundSize(19_230_769n, 6, "floor")).toBe(19_230_769n);
    expect(roundSize(19_230_769n, 0, "ceil")).toBe(20_000_000n);
  });

  it("percent / cents are string-exact", () => {
    expect(percentToRatio("20")).toBe(200_000n);
    expect(percentToRatio("12.3456")).toBe(123_456n);
    expect(() => percentToRatio("12.34567")).toThrow(DecimalError);
    expect(priceToCents(625_000n)).toBe("62.5");
    expect(priceToCents(1_234n, { maxFrac: 1 })).toBe("0.1");
  });

  it("groupThousands", () => {
    expect(groupThousands("1234567.891")).toBe("1,234,567.891");
    expect(groupThousands("-1000")).toBe("-1,000");
    expect(groupThousands("999")).toBe("999");
  });

  it("dec-string sums are exact where floats are not", () => {
    expect(sumDec(["0.1", "0.2"])).toBe("0.3");
    expect(fromDec(sumDec(Array.from({ length: 1000 }, () => "0.000001")))).toBe(1000n);
    expect(ONE).toBe(1_000_000n);
  });
});
