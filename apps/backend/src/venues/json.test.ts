import { describe, expect, it } from "vitest";
import { compactJson, decOf, decOrNull, jsonStringArray, parseJson, toMs } from "./json.js";

describe("lossless JSON", () => {
  it("keeps non-integer numbers as their source text", () => {
    const v = parseJson('{"p":0.1,"q":1e-7,"n":42,"big":12345678901234567890,"s":"0.3"}') as Record<string, unknown>;
    expect(v).toEqual({ p: "0.1", q: "1e-7", n: 42, big: "12345678901234567890", s: "0.3" });
    expect(decOf(v.p)).toBe(100_000n);
    expect(decOf(" 0.52 ")).toBe(520_000n);
    expect(decOrNull("")).toBeNull();
    expect(() => decOf(null)).toThrow(TypeError);
  });

  it("serialises compactly and refuses bigint", () => {
    expect(compactJson({ b: 1, a: [1, "x"] })).toBe('{"b":1,"a":[1,"x"]}');
    expect(() => compactJson({ x: 1n })).toThrow(/bigint/);
  });

  it("parses Gamma string arrays and timestamps", () => {
    expect(jsonStringArray('["1","2"]')).toEqual(["1", "2"]);
    expect(jsonStringArray("")).toEqual([]);
    expect(toMs(1_790_000_000)).toBe(1_790_000_000_000);
    expect(toMs("1790000000123")).toBe(1_790_000_000_123);
    expect(toMs("2026-09-26T00:00:00Z")).toBe(Date.UTC(2026, 8, 26));
    expect(toMs("nope")).toBeNull();
  });
});
