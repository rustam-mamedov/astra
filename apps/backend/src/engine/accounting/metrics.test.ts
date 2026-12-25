import { fromDec } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { emptyAccounting, type PositionState } from "../model.js";
import { PAYOUT_WIN, bookFill, openPosition, redeemPosition, resolvePosition } from "./book.js";
import { applyLedger } from "./ledger.js";
import { checkInvariant, computeLiveMetrics, updateDrawdown } from "./metrics.js";

/** Dollars as micros, exact (the literal is parsed as a decimal string). */
const $ = (v: number) => fromDec(String(v));
const pos = (id: string, tokenId: string) =>
  openPosition({ id, botId: "b", accountId: "a", marketId: "m", tokenId, outcome: "Yes" }, 0);
const noMark = () => null;

describe("computeLiveMetrics", () => {
  it("invest 100, earn 50, withdraw 150 → capital −50, equity 0, total 50, roi 50%", () => {
    const acct = emptyAccounting();
    applyLedger(acct, "initial", $(100));
    const p = pos("p", "t");
    bookFill(acct, p, { side: "BUY", shares: $(100), amount: $(50), fee: 0n }, 0);
    resolvePosition(acct, p, PAYOUT_WIN, 1);
    // Before redeem, equity counts the pending payout: no jump at resolution.
    expect(computeLiveMetrics(acct, [p], noMark)).toMatchObject({ equity: $(150), totalPnl: $(50) });
    redeemPosition(acct, p);
    applyLedger(acct, "withdraw", $(150));
    const m = computeLiveMetrics(acct, [p], noMark);
    expect(acct.capital).toBe(-$(50));
    expect(m).toEqual({
      positionsValue: 0n,
      openCostBasis: 0n,
      unrealizedPnl: 0n,
      equity: 0n,
      totalPnl: $(50),
      roi: 500_000n,
    });
    expect(checkInvariant(acct, m)).toBeNull();
  });

  it("values open positions at mark (floor per position), unknown mark at cost; skips closed / resolved", () => {
    const acct = emptyAccounting();
    applyLedger(acct, "initial", $(100));
    const a = pos("a", "ta");
    const b = pos("b", "tb");
    const c = pos("c", "tc");
    bookFill(acct, a, { side: "BUY", shares: 3_333_333n, amount: $(1), fee: 0n }, 0);
    bookFill(acct, b, { side: "BUY", shares: $(10), amount: $(5), fee: $(0.1) }, 0);
    bookFill(acct, c, { side: "BUY", shares: $(2), amount: $(1), fee: 0n }, 0);
    bookFill(acct, c, { side: "SELL", shares: $(2), amount: $(1.5), fee: 0n }, 0);
    const marks = new Map([
      ["ta", 333_333n],
      ["tc", 900_000n],
    ]);
    const m = computeLiveMetrics(acct, [a, b, c], (t) => marks.get(t) ?? null);
    // a: 3.333333 × 0.333333 = 1.111109888… → 1.111109; b: no mark → 5.10 at cost; c: closed
    expect(m.positionsValue).toBe(1_111_109n + $(5.1));
    expect(m.openCostBasis).toBe($(6.1));
    expect(m.unrealizedPnl).toBe(111_109n);
    expect(m.equity).toBe(acct.cash + m.positionsValue);
    expect(m.totalPnl).toBe(m.equity - $(100));
    expect(m.totalPnl).toBe(acct.realizedPnl + m.unrealizedPnl);
    expect(checkInvariant(acct, m)).toBeNull();
  });

  it("checkInvariant reports a broken conservation with the numbers", () => {
    const acct = emptyAccounting();
    applyLedger(acct, "initial", $(10));
    acct.cash -= 1n; // a lost micro
    const m = computeLiveMetrics(acct, [], noMark);
    expect(checkInvariant(acct, m)).toEqual({
      totalPnl: -1n,
      realizedPnl: 0n,
      unrealizedPnl: 0n,
      diff: -1n,
      cash: $(10) - 1n,
      openCostBasis: 0n,
      pendingRedemption: 0n,
      capital: $(10),
    });
  });

  it("roi is 0 without a peak capital", () => {
    expect(computeLiveMetrics(emptyAccounting(), [] as PositionState[], noMark).roi).toBe(0n);
  });
});

describe("updateDrawdown", () => {
  it("max fall of pnl from its running peak, ratio of peak capital at the trough", () => {
    const acct = emptyAccounting();
    applyLedger(acct, "initial", $(100));
    const at = (equity: number) => updateDrawdown(acct, $(equity));
    expect(at(100)).toEqual({ pnl: 0n, drawdown: 0n, maxChanged: false });
    at(110); // peak +10
    expect(at(95)).toEqual({ pnl: -$(5), drawdown: $(15), maxChanged: true });
    expect(acct).toMatchObject({ pnlPeak: $(10), maxDdUsd: $(15), maxDdRatio: 150_000n });
    at(120);
    expect(at(108).maxChanged).toBe(false); // 12 < 15
    // Withdraw 50: equity and capital fall together — pnl unchanged, no drawdown.
    applyLedger(acct, "withdraw", $(50));
    expect(at(58)).toEqual({ pnl: $(8), drawdown: $(12), maxChanged: false });
    // Top up to a higher peak capital, then a deeper fall: the ratio uses the new peak.
    applyLedger(acct, "top_up", $(150)); // capital 200
    expect(at(197)).toEqual({ pnl: -$(3), drawdown: $(23), maxChanged: true });
    expect(acct).toMatchObject({ pnlPeak: $(20), maxDdUsd: $(23), maxDdRatio: 115_000n, peakCapital: $(200) });
  });
});
