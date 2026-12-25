import type { StrategyManifest } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { StrategyParamsError, parseStrategyParams, safeParseStrategyParams } from "./params.js";

const manifest: Pick<StrategyManifest, "id" | "version" | "params"> = {
  id: "t",
  version: "1.0.0",
  params: [
    { key: "size", label: "Size", type: "usd", default: "10", required: true },
    { key: "px", label: "Px", type: "price", default: "0.85", min: "0.5", max: "0.99", required: true },
    { key: "n", label: "N", type: "number", default: "2.5", required: true },
    { key: "pct", label: "Pct", type: "percent", default: "0.3", min: "0.05", max: "2", required: true },
    { key: "count", label: "Count", type: "integer", default: 1, min: 1, max: 5, required: true },
    { key: "window", label: "Window", type: "duration", default: 180, required: true },
    { key: "flag", label: "Flag", type: "boolean", default: true },
    {
      key: "mode",
      label: "Mode",
      type: "enum",
      default: "a",
      options: [
        { value: "a", label: "A" },
        { value: "b", label: "B" },
      ],
      required: true,
    },
  ],
};

const defaults = { size: "10", px: "0.85", n: "2.5", pct: "0.3", count: 1, window: 180, mode: "a" };

describe("parseStrategyParams", () => {
  it("converts every param type", () => {
    expect(parseStrategyParams(manifest, { ...defaults, flag: false })).toEqual({
      size: 10_000_000n,
      px: 850_000n,
      n: 2_500_000n,
      pct: 3_000n,
      count: 1,
      window: 180,
      flag: false,
      mode: "a",
    });
  });

  it("maps percent to ratio micros exactly", () => {
    expect(parseStrategyParams(manifest, { ...defaults, pct: "1.2345" }).pct).toBe(12_345n);
    expect(parseStrategyParams(manifest, { ...defaults, pct: "2" }).pct).toBe(20_000n);
  });

  it("fills a missing optional param with its default and drops unknown keys", () => {
    const p = parseStrategyParams(manifest, { ...defaults, extra: 1 });
    expect(p.flag).toBe(true);
    expect(p).not.toHaveProperty("extra");
  });

  it("reports schema issues per key, with the form's messages", () => {
    const r = safeParseStrategyParams(manifest, { ...defaults, px: "0.3", count: 9, mode: "z" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const keys = r.issues.map((i) => i.key);
    expect(keys).toEqual(expect.arrayContaining(["px", "count", "mode"]));
    expect(r.issues.find((i) => i.key === "px")?.message).toMatch(/^Min /);
  });

  it("requires required params", () => {
    const { size: _size, ...rest } = defaults;
    const r = safeParseStrategyParams(manifest, rest);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues.map((i) => i.key)).toContain("size");
  });

  it("rejects non-objects", () => {
    expect(safeParseStrategyParams(manifest, null)).toEqual({
      ok: false,
      issues: [{ key: "", message: "Params must be an object" }],
    });
    expect(safeParseStrategyParams(manifest, [1]).ok).toBe(false);
  });

  it("throws StrategyParamsError naming the strategy version", () => {
    expect(() => parseStrategyParams(manifest, { ...defaults, size: "abc" })).toThrow(StrategyParamsError);
    expect(() => parseStrategyParams(manifest, { ...defaults, size: "abc" })).toThrow(
      /^Invalid params for t@1\.0\.0: size: /,
    );
  });
});
