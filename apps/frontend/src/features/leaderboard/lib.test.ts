import type { Bot, BotStatus, PeriodMetrics, StrategyManifest } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { paramText, strategyStats } from "./lib";

const bot = (id: string, strategyId: string, m: Partial<Bot["metrics"]> & { status?: BotStatus } = {}): Bot => {
  const { status = "running", ...metrics } = m;
  return {
    id,
    strategyId,
    status,
    metrics: {
      capital: "100",
      peakCapital: "100",
      totalPnl: "0",
      roi: "0",
      maxDrawdownUsd: "0",
      maxDrawdownPct: "0",
      winRate: "0",
      closedPositionsCount: 0,
      ...metrics,
    },
  } as Bot;
};
const pm = (botId: string, pnl: string, roi: string, dd: string, ddPct: string): PeriodMetrics => ({
  botId,
  pnl,
  roi,
  maxDrawdownUsd: dd,
  maxDrawdownPct: ddPct,
});

describe("strategyStats", () => {
  const bots = [
    bot("a", "mm", { capital: "100", peakCapital: "100", winRate: "0.5", closedPositionsCount: 4 }),
    bot("b", "mm", { capital: "50", peakCapital: "300", winRate: "0.8", closedPositionsCount: 1, status: "stopped" }),
    bot("c", "mm", { capital: "10", peakCapital: "10" }), // no period metrics, no closed positions
    bot("d", "fnr", { capital: "20", peakCapital: "20" }),
  ];
  const metrics = [
    pm("a", "10", "0.1", "5", "0.05"),
    pm("b", "-30", "-0.1", "40", "0.2"),
    pm("d", "2", "0.1", "0", "0"),
  ];

  it("sums PnL, weights ROI by peak capital, averages win rate and takes the worst drawdown", () => {
    const mm = strategyStats(bots, metrics, "7d").find((s) => s.id === "mm")!;
    expect(mm).toMatchObject({
      bots: 3,
      active: 2, // a and c run, b is stopped
      capital: "160",
      pnl: "-20",
      roi: "-0.05", // (10 − 30) / (100 + 300): the bot without period values is left out
      winRate: "0.65", // (0.5 + 0.8) / 2: only bots with closed positions
      worstDdPct: "0.2",
      worstDdUsd: "40",
    });
    expect(mm.best?.bot.id).toBe("a");
    expect(mm.ranked.map((b) => b.id)).toEqual(["a", "b"]);
  });

  it("has no period values while the metrics are missing, except for all time (lifetime metrics)", () => {
    const fnr = strategyStats(bots, undefined, "24h").find((s) => s.id === "fnr")!;
    expect(fnr).toMatchObject({ pnl: undefined, roi: undefined, worstDdPct: undefined, best: undefined, ranked: [] });
    const all = strategyStats(
      [bot("x", "cm", { totalPnl: "-4", roi: "-0.04", maxDrawdownUsd: "6", maxDrawdownPct: "0.06" })],
      undefined,
      "all",
    )[0]!;
    expect(all).toMatchObject({ pnl: "-4", roi: "-0.04", worstDdUsd: "6", worstDdPct: "0.06" });
  });
});

describe("paramText", () => {
  const strategy = {
    version: "1.1.0",
    params: [{ key: "levels", label: "Levels", type: "integer", default: 3, required: true, min: 1, max: 9 }],
  } as unknown as StrategyManifest;

  it("shows the default for a param left unset on the current version only", () => {
    expect(paramText({ strategyVersion: "1.1.0", params: {} }, strategy, "levels")).toBe("3");
    // The param (or its default) may not exist in the version this bot runs.
    expect(paramText({ strategyVersion: "1.0.0", params: {} }, strategy, "levels")).toBeNull();
  });

  it("shows a value the bot has, even when its strategy no longer describes the param", () => {
    expect(paramText({ strategyVersion: "1.0.0", params: { levels: 5 } }, strategy, "levels")).toBe("5");
    expect(paramText({ strategyVersion: "1.0.0", params: { old: 7 } }, strategy, "old")).toBe("7");
  });
});
