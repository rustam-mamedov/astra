import { ONE, fromDec } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { emptyAccounting, type BotAccounting, type PositionState } from "../model.js";
import {
  PAYOUT_CANCELED,
  PAYOUT_LOSE,
  PAYOUT_WIN,
  bookFill,
  bookedFillOf,
  mergePosition,
  openPosition,
  redeemPosition,
  resolvePosition,
  reverseFill,
} from "./book.js";
import { AccountingError } from "./errors.js";
import { applyLedger } from "./ledger.js";

/** Dollars as micros, exact (the literal is parsed as a decimal string). */
const $ = (v: number) => fromDec(String(v));

function setup(budget = 100): { acct: BotAccounting; pos: PositionState } {
  const acct = emptyAccounting();
  applyLedger(acct, "initial", $(budget));
  const pos = openPosition(
    { id: "p1", botId: "b1", accountId: "a1", marketId: "m1", tokenId: "t1", outcome: "Yes" },
    1_000,
  );
  return { acct, pos };
}

const buy = (shares: bigint, amount: bigint, fee = 0n) => ({ side: "BUY" as const, shares, amount, fee });
const sell = (shares: bigint, amount: bigint, fee = 0n) => ({ side: "SELL" as const, shares, amount, fee });

/** cash + Σ open cost basis + pending == capital + realized. */
function conserved(acct: BotAccounting, positions: PositionState[]): boolean {
  const open = positions.filter((p) => p.status === "open").reduce((s, p) => s + p.costBasis, 0n);
  return acct.cash + open + acct.pendingRedemption === acct.capital + acct.realizedPnl;
}

const snapshot = (acct: BotAccounting, pos: PositionState) => structuredClone({ acct, pos });

describe("bookFill — average cost", () => {
  it("worked example: buy, partial sell, resolution, redeem", () => {
    const { acct, pos } = setup(100);
    // BUY 100 @ 0.40, fee 0.30 → cost basis 40.30
    const b = bookFill(acct, pos, buy($(100), $(40), $(0.3)), 2_000);
    expect(b.cashDelta).toBe(-$(40.3));
    expect(pos).toMatchObject({ shares: $(100), costBasis: $(40.3), status: "open" });
    expect(acct).toMatchObject({ cash: $(59.7), feesPaid: $(0.3), tradesCount: 1 });

    // SELL 50 @ 0.60 = 30, fee 0.25 → basis_part 20.15, realized 30 − 0.25 − 20.15 = 9.60
    const s = bookFill(acct, pos, sell($(50), $(30), $(0.25)), 3_000);
    expect(s.booked.basisPart).toBe($(20.15));
    expect(s.realizedDelta).toBe($(9.6));
    expect(s.closed).toBe(false);
    expect(pos).toMatchObject({ shares: $(50), costBasis: $(20.15), realizedPnl: $(9.6) });
    expect(acct).toMatchObject({ cash: $(89.45), realizedPnl: $(9.6), feesPaid: $(0.55), tradesCount: 2 });

    // Win at $1: payout 50, realized += 50 − 20.15
    const r = resolvePosition(acct, pos, PAYOUT_WIN, 4_000);
    expect(r).toEqual({ payout: $(50), realizedDelta: $(29.85), win: true });
    expect(pos).toMatchObject({ status: "resolved", payout: $(50), redeemStatus: "pending", closedAt: 4_000 });
    expect(acct).toMatchObject({
      cash: $(89.45),
      pendingRedemption: $(50),
      realizedPnl: $(39.45),
      closedPositionsCount: 1,
      winsCount: 1,
      sumClosedPnl: $(39.45),
      tradesCount: 2,
    });
    expect(conserved(acct, [pos])).toBe(true);

    expect(redeemPosition(acct, pos)).toBe($(50));
    expect(acct).toMatchObject({ cash: $(139.45), pendingRedemption: 0n, realizedPnl: $(39.45) });
    expect(pos.redeemStatus).toBe("redeemed");
    expect(conserved(acct, [pos])).toBe(true);
    expect(() => redeemPosition(acct, pos)).toThrow(AccountingError);
  });

  it("basis_part is half-even; the closing sale takes the whole remaining basis", () => {
    const { acct, pos } = setup();
    bookFill(acct, pos, buy(3n, 1_000_001n), 0);
    // 1_000_001 × 1 / 3 = 333_333.67 → 333_334
    expect(bookFill(acct, pos, sell(1n, 0n), 0).booked.basisPart).toBe(333_334n);
    // 666_667 × 1 / 2 = 333_333.5 → 333_334 (even)
    expect(bookFill(acct, pos, sell(1n, 0n), 0).booked.basisPart).toBe(333_334n);
    const last = bookFill(acct, pos, sell(1n, 0n), 9_000);
    expect(last.booked.basisPart).toBe(333_333n);
    expect(last.closed).toBe(true);
    expect(pos).toMatchObject({ shares: 0n, costBasis: 0n, status: "closed", closedAt: 9_000 });
    expect(pos.realizedPnl).toBe(-1_000_001n);
    expect(acct).toMatchObject({ closedPositionsCount: 1, winsCount: 0, sumClosedPnl: -1_000_001n });
    expect(conserved(acct, [pos])).toBe(true);
  });

  it("win is the lifetime realized of the position, including partial sells", () => {
    const { acct, pos } = setup();
    bookFill(acct, pos, buy($(10), $(5)), 0);
    bookFill(acct, pos, sell($(5), $(4)), 0); // +1.5
    const last = bookFill(acct, pos, sell($(5), $(2)), 0); // −0.5 → lifetime +1
    expect(last).toMatchObject({ closed: true, win: true, realizedDelta: -$(0.5) });
    expect(acct).toMatchObject({ winsCount: 1, sumClosedPnl: $(1), realizedPnl: $(1) });
  });

  it("refuses oversell, fills on closed positions, bad sizes — without mutating", () => {
    const { acct, pos } = setup();
    bookFill(acct, pos, buy($(10), $(5)), 0);
    const before = snapshot(acct, pos);
    expect(() => bookFill(acct, pos, sell($(11), $(5)), 0)).toThrow(AccountingError);
    expect(() => bookFill(acct, pos, buy(0n, 0n), 0)).toThrow(AccountingError);
    expect(() => bookFill(acct, pos, buy(1n, -1n), 0)).toThrow(AccountingError);
    expect(snapshot(acct, pos)).toEqual(before);
    bookFill(acct, pos, sell($(10), $(5)), 0);
    expect(() => bookFill(acct, pos, buy(1n, 1n), 0)).toThrow(AccountingError);
  });
});

describe("resolution", () => {
  it("payout = floor(shares × payout per share); canceled at $0.50", () => {
    const { acct, pos } = setup();
    bookFill(acct, pos, buy(3_333_333n, 1_000_000n), 0);
    const r = resolvePosition(acct, pos, PAYOUT_CANCELED, 5_000);
    expect(r.payout).toBe(1_666_666n); // 1.6666665 → floor
    expect(r.realizedDelta).toBe(666_666n);
    expect(conserved(acct, [pos])).toBe(true);
  });

  it("loser: payout 0, full basis realized as a loss, not a win", () => {
    const { acct, pos } = setup();
    bookFill(acct, pos, buy($(10), $(4), $(0.1)), 0);
    const r = resolvePosition(acct, pos, PAYOUT_LOSE, 5_000);
    expect(r).toEqual({ payout: 0n, realizedDelta: -$(4.1), win: false });
    expect(acct).toMatchObject({ closedPositionsCount: 1, winsCount: 0, sumClosedPnl: -$(4.1), pendingRedemption: 0n });
    expect(pos.redeemStatus).toBe("pending");
    expect(() => resolvePosition(acct, pos, PAYOUT_WIN, 6_000)).toThrow(AccountingError);
  });

  it("refuses empty positions and out-of-range payouts", () => {
    const { acct, pos } = setup();
    expect(() => resolvePosition(acct, pos, PAYOUT_WIN, 1)).toThrow(AccountingError);
    bookFill(acct, pos, buy(1n, 1n), 0);
    expect(() => resolvePosition(acct, pos, ONE + 1n, 1)).toThrow(AccountingError);
    expect(() => redeemPosition(acct, pos)).toThrow(AccountingError);
  });
});

describe("reverseFill (settlement FAILED)", () => {
  it("BUY then its reversal restores the state exactly; the position is left empty", () => {
    const { acct, pos } = setup();
    const before = snapshot(acct, pos);
    const b = bookFill(acct, pos, buy($(10), $(4.2), $(0.07)), 2_000);
    const r = reverseFill(acct, pos, b.booked, 3_000);
    expect(r).toEqual({
      cashDelta: $(4.27),
      realizedDelta: 0n,
      reopened: false,
      closed: false,
      empty: true,
      writeOff: 0n,
      shortfall: false,
    });
    expect(snapshot(acct, pos)).toEqual(before);
  });

  it("a failed closing SELL reopens the position and takes its counters back", () => {
    const { acct, pos } = setup();
    bookFill(acct, pos, buy($(10), $(4)), 0);
    const before = snapshot(acct, pos);
    const s = bookFill(acct, pos, sell($(10), $(6), $(0.1)), 5_000);
    expect(acct).toMatchObject({ closedPositionsCount: 1, winsCount: 1 });
    const r = reverseFill(acct, pos, s.booked, 6_000);
    expect(r).toMatchObject({
      reopened: true,
      closed: false,
      empty: false,
      realizedDelta: -$(1.9),
      cashDelta: -$(5.9),
    });
    expect(snapshot(acct, pos)).toEqual(before);
  });

  it("BUY reversed after its shares were sold: shortfall, then the SELL's reversal voids the position", () => {
    const { acct, pos } = setup();
    const before = snapshot(acct, pos);
    const b = bookFill(acct, pos, buy($(10), $(4)), 0);
    const s = bookFill(acct, pos, sell($(10), $(5)), 3_000);
    const r1 = reverseFill(acct, pos, b.booked, 4_000);
    expect(r1).toMatchObject({ reopened: true, shortfall: true, closed: false, empty: false });
    expect(pos).toMatchObject({ shares: -$(10), costBasis: -$(4), status: "open" });
    expect(acct).toMatchObject({ closedPositionsCount: 0, winsCount: 0, sumClosedPnl: 0n });
    expect(conserved(acct, [pos])).toBe(true);
    const r2 = reverseFill(acct, pos, s.booked, 5_000);
    expect(r2).toMatchObject({ empty: true, shortfall: false, closed: false });
    expect(snapshot(acct, pos)).toEqual(before);
  });

  it("reversals commute", () => {
    const run = (order: number[]) => {
      const { acct, pos } = setup();
      const f = [
        bookFill(acct, pos, buy($(10), $(3.3), $(0.01)), 0),
        bookFill(acct, pos, buy($(7), $(4.123457), $(0.02)), 0),
        bookFill(acct, pos, sell($(6), $(3.9), $(0.03)), 0),
        bookFill(acct, pos, buy($(1), $(0.5)), 0),
      ];
      for (const i of order) reverseFill(acct, pos, f[i]!.booked, 9_000);
      expect(conserved(acct, [pos])).toBe(true);
      return snapshot(acct, pos);
    };
    const a = run([1, 2]);
    expect(run([2, 1])).toEqual(a);
    const b = run([0, 2, 3]);
    expect(run([3, 0, 2])).toEqual(b);
    expect(run([2, 3, 0])).toEqual(b);
  });

  it("landing on 0 shares writes the residual basis off into realized and closes", () => {
    const { acct, pos } = setup();
    bookFill(acct, pos, buy($(3), $(1)), 0); // A
    const b = bookFill(acct, pos, buy($(3), $(2)), 0); // B
    bookFill(acct, pos, sell($(3), $(2)), 0); // basis 1.5, realized +0.5
    const r = reverseFill(acct, pos, b.booked, 7_000);
    // Without B, A's 3 shares cost 1 and sold for 2: realized 1 — the write-off (−0.5 basis) restores it.
    expect(r).toMatchObject({ writeOff: -$(0.5), realizedDelta: $(0.5), closed: true, empty: false });
    expect(pos).toMatchObject({ shares: 0n, costBasis: 0n, realizedPnl: $(1), status: "closed", closedAt: 7_000 });
    expect(acct).toMatchObject({ realizedPnl: $(1), closedPositionsCount: 1, winsCount: 1, sumClosedPnl: $(1) });
    expect(conserved(acct, [pos])).toBe(true);
  });

  it("a BUY that exactly covers a shortfall closes the position: no cost basis stays on 0 shares", () => {
    const { acct, pos } = setup();
    const b = bookFill(acct, pos, buy($(10), $(4)), 0);
    bookFill(acct, pos, sell($(10), $(5)), 1_000);
    reverseFill(acct, pos, b.booked, 2_000);
    expect(pos.shares).toBe(-$(10));
    // The sale stands; the shares are bought again at a worse price: the round trip lost 5 − 7 = −2.
    const cover = bookFill(acct, pos, buy($(10), $(7)), 3_000);
    expect(cover).toMatchObject({ closed: true, win: false, realizedDelta: -$(3), cashDelta: -$(7) });
    expect(pos).toMatchObject({ shares: 0n, costBasis: 0n, realizedPnl: -$(2), status: "closed", closedAt: 3_000 });
    expect(acct).toMatchObject({ cash: $(98), realizedPnl: -$(2), closedPositionsCount: 1, winsCount: 0 });
    expect(conserved(acct, [pos])).toBe(true);
  });

  it("refuses a resolved position or another position's fill", () => {
    const { acct, pos } = setup();
    const b = bookFill(acct, pos, buy($(1), $(0.5)), 0);
    expect(() => reverseFill(acct, pos, { ...b.booked, positionId: "other" }, 1)).toThrow(AccountingError);
    resolvePosition(acct, pos, PAYOUT_WIN, 2);
    const before = snapshot(acct, pos);
    expect(() => reverseFill(acct, pos, b.booked, 3)).toThrow(AccountingError);
    expect(snapshot(acct, pos)).toEqual(before);
  });

  it("bookedFillOf rebuilds the booking from a trades row", () => {
    const { acct, pos } = setup();
    const b = bookFill(acct, pos, buy($(10), $(4.1), $(0.02)), 0);
    const s = bookFill(acct, pos, sell($(4), $(2.2), $(0.01)), 0);
    for (const { booked: x } of [b, s]) {
      expect(
        bookedFillOf(x.positionId, x.side, x.shares, x.amount, x.fee, x.side === "SELL" ? x.realized : null),
      ).toEqual(x);
    }
  });

  it("a reopened position merges into the newer open one of the same token", () => {
    const { acct, pos: p1 } = setup();
    bookFill(acct, p1, buy($(10), $(4)), 0);
    const s = bookFill(acct, p1, sell($(10), $(5)), 1_000); // closes P1: +1
    const p2 = openPosition({ ...p1, id: "p2" }, 2_000);
    bookFill(acct, p2, buy($(5), $(3)), 2_000);
    reverseFill(acct, p1, s.booked, 3_000); // P1 open again: 10 sh, basis 4, realized 0
    expect(acct.closedPositionsCount).toBe(0);
    const z = mergePosition(acct, p2, p1, 3_000);
    expect(z).toEqual({ closed: false, empty: false, writeOff: 0n });
    expect(p2).toMatchObject({ shares: $(15), costBasis: $(7), realizedPnl: 0n, openedAt: 1_000, status: "open" });
    expect(p1).toMatchObject({ shares: 0n, costBasis: 0n, realizedPnl: 0n, status: "open" });
    expect(conserved(acct, [p2])).toBe(true);
    expect(() => mergePosition(acct, p2, p2, 1)).toThrow(AccountingError);
    expect(() => mergePosition(acct, p2, { ...p1, id: "p3", tokenId: "t2" }, 1)).toThrow(AccountingError);
  });
});
