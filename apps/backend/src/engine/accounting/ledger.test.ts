import { describe, expect, it } from "vitest";
import { emptyAccounting } from "../model.js";
import { AccountingError } from "./errors.js";
import { applyLedger } from "./ledger.js";

describe("applyLedger", () => {
  it("initial / top up raise cash, capital and the peak; withdraw lowers cash and capital only", () => {
    const a = emptyAccounting();
    expect(applyLedger(a, "initial", 100_000_000n)).toEqual({ capitalAfter: 100_000_000n, peakRaised: true });
    expect(a).toMatchObject({ cash: 100_000_000n, capital: 100_000_000n, peakCapital: 100_000_000n });

    expect(applyLedger(a, "withdraw", 30_000_000n)).toEqual({ capitalAfter: 70_000_000n, peakRaised: false });
    expect(a).toMatchObject({ cash: 70_000_000n, capital: 70_000_000n, peakCapital: 100_000_000n });

    // Back to 90: still below the peak.
    expect(applyLedger(a, "top_up", 20_000_000n).peakRaised).toBe(false);
    expect(a.peakCapital).toBe(100_000_000n);
    // Above the old peak: the ROI base moves.
    expect(applyLedger(a, "top_up", 20_000_001n)).toEqual({ capitalAfter: 110_000_001n, peakRaised: true });
    expect(a.peakCapital).toBe(110_000_001n);
  });

  it("capital may go ≤ 0 after withdrawing profit; the peak stays", () => {
    const a = emptyAccounting();
    applyLedger(a, "initial", 100_000_000n);
    a.cash += 50_000_000n; // profit
    a.realizedPnl += 50_000_000n;
    applyLedger(a, "withdraw", 150_000_000n);
    expect(a).toMatchObject({ cash: 0n, capital: -50_000_000n, peakCapital: 100_000_000n });
  });

  it("refuses non-positive amounts", () => {
    const a = emptyAccounting();
    expect(() => applyLedger(a, "top_up", 0n)).toThrow(AccountingError);
    expect(() => applyLedger(a, "withdraw", -1n)).toThrow(AccountingError);
    expect(a).toEqual(emptyAccounting());
  });
});
