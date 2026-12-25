import { parseDec } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { aggregateEquity, periodMetrics, roiSeries, type SeriesPoint } from "./analytics.js";

const $ = (v: string) => parseDec(v);
const HOUR = 3_600_000;
const pt = (iso: string, equity: string, capital: string, peak = capital): SeriesPoint => ({
  ts: new Date(iso),
  equity: $(equity),
  capital: $(capital),
  peak: $(peak),
});

describe("period analytics", () => {
  it("computes pnl, roi and drawdown from the base, the scan of the period and the live value", () => {
    const base = pt("2026-09-25T00:00:00Z", "110", "100"); // pnl 10
    // Stored points 30 then 15: top 30, fall 15 at peak capital 100.
    const scan = { top: $("30"), ddUsd: $("15"), ddPeak: $("100") };
    const m = periodMetrics(
      { botId: "b", totalPnl: $("20"), peakCapital: $("100"), equity: $("120"), capital: $("100") },
      base,
      scan,
    );
    expect(m).toEqual({ botId: "b", pnl: "10", roi: "0.1", maxDrawdownUsd: "15", maxDrawdownPct: "0.15" });
  });

  it("the live value can deepen the drawdown past the stored points", () => {
    const scan = { top: $("30"), ddUsd: $("5"), ddPeak: $("100") };
    const m = periodMetrics(
      { botId: "b", totalPnl: $("-10"), peakCapital: $("100"), equity: $("90"), capital: $("100") },
      null,
      scan,
    );
    expect(m).toEqual({ botId: "b", pnl: "-10", roi: "-0.1", maxDrawdownUsd: "40", maxDrawdownPct: "0.4" });
  });

  it("the % belongs to the largest USD fall, not to the largest ratio", () => {
    // Fall 10 at peak capital 50 (20 %), then a top-up to 150 and a fall of 15 (10 %): $15 / 10 %.
    const scan = { top: $("30"), ddUsd: $("15"), ddPeak: $("150") };
    const m = periodMetrics(
      { botId: "b", totalPnl: $("30"), peakCapital: $("150"), equity: $("180"), capital: $("150") },
      null,
      scan,
    );
    expect(m).toMatchObject({ maxDrawdownUsd: "15", maxDrawdownPct: "0.1" });
    // A live fall of 12 is not larger in USD: the stored pair stays even though 12 / 60 would be a larger ratio.
    const live = periodMetrics(
      { botId: "b", totalPnl: $("18"), peakCapital: $("60"), equity: $("78"), capital: $("60") },
      null,
      scan,
    );
    expect(live).toMatchObject({ maxDrawdownUsd: "15", maxDrawdownPct: "0.1" });
  });

  it("without stored points the drawdown is the fall of the live value below the base", () => {
    const base = pt("2026-09-25T00:00:00Z", "110", "100");
    const m = periodMetrics(
      { botId: "b", totalPnl: $("4"), peakCapital: $("100"), equity: $("104"), capital: $("100") },
      base,
      null,
    );
    expect(m).toMatchObject({ pnl: "-6", maxDrawdownUsd: "6", maxDrawdownPct: "0.06" });
    const fresh = periodMetrics(
      { botId: "b", totalPnl: $("0"), peakCapital: $("0"), equity: $("0"), capital: $("0") },
      null,
      null,
    );
    expect(fresh).toEqual({ botId: "b", pnl: "0", roi: "0", maxDrawdownUsd: "0", maxDrawdownPct: "0" });
  });

  it("builds the ROI series relative to the period start", () => {
    const base = pt("2026-09-25T00:00:00Z", "110", "100");
    expect(roiSeries(base, [pt("2026-09-25T01:00:00Z", "120", "100")])).toEqual([
      { ts: "2026-09-25T01:00:00.000Z", roi: "0.1" },
    ]);
  });

  it("aggregates equity at bucket ends with carry-forward, from the period start to now", () => {
    const series = new Map([
      ["a", { base: pt("2026-09-24T23:00:00Z", "100", "100"), points: [pt("2026-09-25T01:59:00Z", "105", "100")] }],
      // b is created inside the period: nothing before its first point.
      ["b", { base: null, points: [pt("2026-09-25T00:30:00Z", "50", "50"), pt("2026-09-25T00:45:00Z", "52", "50")] }],
    ]);
    const out = aggregateEquity(series, HOUR, new Date("2026-09-25T00:10:00Z"), new Date("2026-09-25T03:30:00Z"));
    expect(out).toEqual([
      { ts: "2026-09-25T00:10:00.000Z", equity: "100", capital: "100" },
      { ts: "2026-09-25T01:00:00.000Z", equity: "152", capital: "150" },
      { ts: "2026-09-25T02:00:00.000Z", equity: "157", capital: "150" },
      { ts: "2026-09-25T03:00:00.000Z", equity: "157", capital: "150" },
      { ts: "2026-09-25T03:30:00.000Z", equity: "157", capital: "150" },
    ]);
  });

  it("starts at the first point without a base, and at most one point per bucket (+ start and now)", () => {
    const points = Array.from({ length: 100 }, (_, i) =>
      pt(new Date(Date.UTC(2026, 8, 25, 0, 0, i * 30)).toISOString(), String(100 + i), "100"),
    );
    const out = aggregateEquity(
      new Map([["a", { base: null, points }]]),
      60_000,
      null,
      new Date("2026-09-25T00:50:00Z"),
    );
    expect(out[0]).toEqual({ ts: "2026-09-25T00:00:00.000Z", equity: "100", capital: "100" });
    expect(out).toHaveLength(51); // the first point, 49 minute ends, now
    expect(out.at(-1)).toEqual({ ts: "2026-09-25T00:50:00.000Z", equity: "199", capital: "100" });
    expect(aggregateEquity(new Map(), 60_000, null, new Date())).toEqual([]);
  });
});
