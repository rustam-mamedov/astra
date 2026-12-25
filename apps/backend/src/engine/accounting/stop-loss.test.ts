import { formatDec, isStopLossBreached, toDec, type Bot } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { isStopLossHit, parseStopLoss, type StopLossSetting } from "./stop-loss.js";

const pct = (value: string): StopLossSetting => ({ type: "percent", value, action: "pause" });
const usd = (value: string): StopLossSetting => ({ type: "usd", value, action: "stop_close" });

const stopLossBreached = (sl: StopLossSetting, totalPnl: bigint, peakCapital: bigint) =>
  isStopLossHit(parseStopLoss(sl), totalPnl, peakCapital);

describe("stop-loss", () => {
  it("percent: total_pnl × 100 ≤ −X × peak_capital, boundary inclusive", () => {
    expect(stopLossBreached(pct("20"), -20_000_000n, 100_000_000n)).toBe(true);
    expect(stopLossBreached(pct("20"), -19_999_999n, 100_000_000n)).toBe(false);
    // 12.3456% of 100 = 12.3456
    expect(stopLossBreached(pct("12.3456"), -12_345_600n, 100_000_000n)).toBe(true);
    expect(stopLossBreached(pct("12.3456"), -12_345_599n, 100_000_000n)).toBe(false);
    // Threshold between micros: 33.3333% of 1.000001 = 0.333333333333
    expect(stopLossBreached(pct("33.3333"), -333_334n, 1_000_001n)).toBe(true);
    expect(stopLossBreached(pct("33.3333"), -333_333n, 1_000_001n)).toBe(false);
  });

  it("usd: total_pnl ≤ −V", () => {
    expect(stopLossBreached(usd("5.5"), -5_500_000n, 1n)).toBe(true);
    expect(stopLossBreached(usd("5.5"), -5_499_999n, 1n)).toBe(false);
  });

  it("disabled when absent", () => {
    expect(parseStopLoss(null)).toBeNull();
    expect(parseStopLoss(undefined)).toBeNull();
    expect(isStopLossHit(null, -(10n ** 15n), 1n)).toBe(false);
    expect(parseStopLoss(pct("12.3456"))).toEqual({ type: "percent", pct: 123_456n });
    expect(parseStopLoss(usd("1.25"))).toEqual({ type: "usd", usd: 1_250_000n });
  });

  it("agrees with isStopLossBreached of @astra/shared", () => {
    let seed = 42;
    const rnd = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed % n;
    };
    for (let i = 0; i < 2000; i++) {
      const sl = rnd(2) === 0 ? pct(formatDec(BigInt(1 + rnd(1_000_000)), 4)) : usd(toDec(BigInt(1 + rnd(50_000_000))));
      const peak = BigInt(1 + rnd(200_000_000));
      const pnl = BigInt(rnd(200_000_000)) - 150_000_000n;
      const bot = { risk: { stopLoss: sl }, metrics: { totalPnl: toDec(pnl), peakCapital: toDec(peak) } };
      expect(stopLossBreached(sl, pnl, peak)).toBe(isStopLossBreached(bot as unknown as Pick<Bot, "metrics" | "risk">));
    }
  });
});
