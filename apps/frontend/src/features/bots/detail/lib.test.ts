import { ONE, type EquityPoint, type StrategyManifest, type StrategyParam } from "@astra/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { botParams, dailyPnl, floorCents, periodPnl, zeroLabelFits } from "./lib";

const point = (ts: Date, equity: string, capital: string): EquityPoint => ({
  botId: "b1",
  ts: ts.toISOString(),
  equity,
  capital,
});

describe("money helpers", () => {
  it("rounds a maximum down to cents, never up", () => {
    expect(floorCents("12.349999")).toBe("12.34");
    expect(floorCents("0.009")).toBe("0");
  });

  it("takes the PnL of a period from equity minus capital, so a top-up is not a profit", () => {
    const from = new Date(2026, 2, 1);
    const to = new Date(2026, 2, 2);
    expect(periodPnl([point(from, "1010", "1000"), point(to, "1530", "1500")], "1500")).toEqual({
      pnl: "20",
      roi: "0.013333",
    });
    expect(periodPnl([point(from, "1010", "1000")], "1000")).toBeUndefined();
  });
});

describe("daily PnL", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 2, 10, 15));
  });
  afterEach(() => vi.useRealTimers());

  it("compares the close of each local day with the previous close; today comes from the bot's metrics", () => {
    const points = [
      point(new Date(2026, 2, 7, 23, 30), "1000", "1000"),
      point(new Date(2026, 2, 8, 0, 30), "1010", "1000"),
      point(new Date(2026, 2, 8, 23, 30), "1025", "1000"),
      point(new Date(2026, 2, 10, 9), "1500", "1500"),
    ];
    expect(dailyPnl(points, "-7.5", 3).map((d) => [new Date(d.day).getDate(), d.pnl, d.today])).toEqual([
      [8, "25", false],
      [9, "0", false],
      [10, "-7.5", true],
    ]);
  });
});

describe("strategy params of a bot", () => {
  const param = (key: string) => ({ key }) as StrategyParam;
  const strategy = { version: "1.2.0", params: [param("window"), param("direction")] } as StrategyManifest;

  it("leaves out params that the version the bot runs does not have", () => {
    const keys = (strategyVersion: string, params: Record<string, string>) =>
      botParams(strategy, { strategyVersion, params }).map((p) => p.key);
    expect(keys("1.0.0", { window: "5" })).toEqual(["window"]);
    expect(keys("1.2.0", { window: "5" })).toEqual(["window", "direction"]);
  });
});

it("hides the zero label where it would touch the label of the trigger or of the current PnL", () => {
  const labels: [string, string] = ["-$80.00 trigger", "+$33.55 now"];
  expect(zeroLabelFits((ONE * 70n) / 100n, labels)).toBe(false);
  expect(zeroLabelFits((ONE * 30n) / 100n, labels)).toBe(false);
  expect(zeroLabelFits((ONE * 55n) / 100n, labels)).toBe(true);
});
