import { afterEach, describe, expect, it, vi } from "vitest";
import { decimalsOf, formatAxisMoney } from "@/lib/chart";
import { timeAxis, valueAxis } from "./axis";

const labels = (from: string, to: string) => {
  const axis = timeAxis(Date.parse(from), Date.parse(to));
  return axis.ticks.map(axis.label);
};

describe("timeAxis", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("7 days: one tick per midnight, no date twice", () => {
    vi.stubEnv("TZ", "UTC");
    expect(labels("2026-12-18T13:20:00Z", "2026-12-25T13:20:00Z")).toEqual([
      "Dec 19",
      "Dec 20",
      "Dec 21",
      "Dec 22",
      "Dec 23",
      "Dec 24",
      "Dec 25",
    ]);
  });

  it("24 hours: round hours, with the date at midnight", () => {
    vi.stubEnv("TZ", "UTC");
    expect(labels("2026-12-24T13:20:00Z", "2026-12-25T13:20:00Z")).toEqual([
      "15:00",
      "18:00",
      "21:00",
      "Dec 25",
      "03:00",
      "06:00",
      "09:00",
      "12:00",
    ]);
  });

  it("an hour: ten-minute ticks", () => {
    vi.stubEnv("TZ", "UTC");
    expect(labels("2026-12-24T13:02:00Z", "2026-12-24T14:02:00Z")).toEqual([
      "13:10",
      "13:20",
      "13:30",
      "13:40",
      "13:50",
      "14:00",
    ]);
  });

  it.each([
    ["UTC", 1 / 60],
    ["UTC", 1.5],
    ["UTC", 2.9],
    ["UTC", 3.1],
    ["UTC", 30],
    ["UTC", 90],
    ["UTC", 400],
    ["UTC", 4000],
    ["America/New_York", 1],
    ["America/New_York", 7],
    ["America/New_York", 30],
    ["Asia/Kathmandu", 7],
  ])("%s, %s days: labels are unique and ticks lie in the range", (tz, days) => {
    vi.stubEnv("TZ", tz);
    // Ends shortly after the autumn DST change of New York.
    const to = Date.parse("2026-11-01T22:07:00Z");
    const from = to - days * 86_400_000;
    const axis = timeAxis(from, to);
    const text = axis.ticks.map(axis.label);
    expect(new Set(text).size).toBe(text.length);
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThanOrEqual(9);
    expect(axis.ticks.every((t) => t >= from && t <= to)).toBe(true);
  });
});

describe("valueAxis", () => {
  it("covers the range with equal round steps", () => {
    expect(valueAxis(277.46, 370.28)).toEqual({ domain: [275, 375], ticks: [275, 300, 325, 350, 375], step: 25 });
    expect(valueAxis(-0.013, 0.021)).toMatchObject({ ticks: [-0.02, -0.01, 0, 0.01, 0.02, 0.03] });
  });
});

describe("axis labels", () => {
  const money = (lo: number, hi: number) => {
    const { ticks, step } = valueAxis(lo, hi);
    return ticks.map((t) => formatAxisMoney(t, step));
  };

  it("keep as many decimals as the step needs, so neighbours never read the same", () => {
    expect(money(1990, 2004)).toEqual(["$1,990", "$1,995", "$2,000", "$2,005"]);
    expect(money(277.46, 370.28)).toEqual(["$275", "$300", "$325", "$350", "$375"]);
    expect(money(1000, 2600)).toEqual(["$1.0k", "$1.5k", "$2.0k", "$2.5k", "$3.0k"]);
    expect(money(10_005, 10_038)).toEqual(["$10.00k", "$10.01k", "$10.02k", "$10.03k", "$10.04k"]);
    expect(money(149, 151)).toEqual(["$149.00", "$149.50", "$150.00", "$150.50", "$151.00"]);
    expect(money(-0.6, 0.4)).toEqual(["−$0.75", "−$0.50", "−$0.25", "$0", "$0.25", "$0.50"]);
  });

  it("percent steps", () => {
    expect([0.05, 0.025, 0.01, 0.0025].map((s) => decimalsOf(s * 100))).toEqual([0, 1, 0, 2]);
  });
});
