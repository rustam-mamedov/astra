import { describe, expect, it } from "vitest";
import { buildPlot, plotDomain } from "./equity-plot";

const pt = (ts: number, value: string, capital?: string) => ({ ts, value, capital });

describe("buildPlot", () => {
  it("without capital: plain equity rows, no baseline", () => {
    const rows = buildPlot([pt(0, "100"), pt(10, "110")]);
    expect(rows.map((r) => [r.ts, r.y, r.cap])).toEqual([
      [0, 100, undefined],
      [10, 110, undefined],
    ]);
  });

  it("capital on only some points is ignored", () => {
    expect(buildPlot([pt(0, "100", "100"), pt(10, "110")]).every((r) => r.cap === undefined)).toBe(true);
  });

  it("splits the fill at a crossing of the baseline", () => {
    const rows = buildPlot([pt(0, "1010", "1000"), pt(10, "990", "1000")]);
    expect(rows.map((r) => [r.ts, r.y, r.gain, r.loss])).toEqual([
      [0, 1010, [1000, 1010], [1000, 1000]],
      [5, 1000, [1000, 1000], [1000, 1000]],
      [10, 990, [1000, 1000], [990, 1000]],
    ]);
  });

  it("the crossing row shows the nearer real point", () => {
    const rows = buildPlot([pt(0, "1030", "1000"), pt(10, "990", "1000")]);
    expect(rows[1]!.ts).toBe(7.5);
    expect(rows[1]!.src.ts).toBe(10);
  });

  it("a top-up is a vertical step at the point that carries the new capital", () => {
    const rows = buildPlot([pt(0, "1000", "1000"), pt(10, "1500", "1500"), pt(20, "1520", "1500")]);
    expect(rows.map((r) => [r.ts, r.y, r.cap])).toEqual([
      [0, 1000, 1000],
      [10, 1500, 1000],
      [10, 1500, 1500],
      [20, 1520, 1500],
    ]);
    expect(rows[1]!.src.capital).toBe("1500");
  });

  it("no crossing row when equity only touches the baseline", () => {
    expect(buildPlot([pt(0, "1000", "1000"), pt(10, "990", "1000"), pt(20, "1000", "1000")])).toHaveLength(3);
  });
});

describe("plotDomain", () => {
  it("covers the baseline even when equity stays far above it", () => {
    const [lo, hi] = plotDomain(buildPlot([pt(0, "1500", "1000"), pt(10, "1600", "1000")]));
    expect(lo).toBeLessThan(1000);
    expect(hi).toBeGreaterThan(1600);
  });
});
