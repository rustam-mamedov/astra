import { fromDec, notional, toDec, type Order, type Position, type Trade } from "@astra/shared";
import { describe, expect, it } from "vitest";
import {
  bookBuy,
  bookSell,
  computeBotMetrics,
  costBasis,
  emptyBotData,
  feeOf,
  MAX_FEE_RATE,
  releaseAll,
  releasedCost,
  reservedOf,
  tradesSummary,
  unrealizedOf,
} from "./metrics";
import type { CostBook } from "./types";

const TS = "2026-01-01T00:00:00.000Z";
const d = (s: string): bigint => fromDec(s);

function trade(over: Partial<Trade>): Trade {
  return {
    id: "t",
    botId: "b",
    marketId: "m",
    outcome: "Yes",
    kind: "fill",
    side: "BUY",
    price: "0.5",
    shares: "1",
    amount: "0.5",
    fee: "0",
    ts: TS,
    ...over,
  };
}

function position(over: Partial<Position> = {}): Position {
  return {
    id: "pos1",
    accountId: "a",
    botId: "b",
    marketId: "m",
    outcome: "Yes",
    shares: "0",
    avgPrice: "0",
    currentPrice: "0.5",
    status: "open",
    realizedPnl: "0",
    unrealizedPnl: "0",
    openedAt: TS,
    ...over,
  };
}

function order(over: Partial<Order>): Order {
  return {
    id: "o",
    botId: "b",
    marketId: "m",
    outcome: "Yes",
    side: "BUY",
    type: "LIMIT",
    timeInForce: "GTC",
    price: "0.5",
    size: "10",
    filled: "0",
    status: "open",
    createdAt: TS,
    ...over,
  };
}

/** Tiny deterministic LCG so the "many fills" test is reproducible without extra deps. */
function lcg(seed: number): (n: number) => number {
  let s = seed >>> 0;
  return (n) => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s % n;
  };
}

describe("tradesSummary", () => {
  it("is zero for no trades", () => {
    expect(tradesSummary([])).toEqual({ count: 0, volume: "0", fees: "0", realizedPnl: "0" });
  });

  it("sums fill amounts as volume, every fee, and realizedPnl where present — exactly", () => {
    const trades: Trade[] = [
      trade({ side: "BUY", amount: "0.100001", fee: "0.000601" }),
      trade({ side: "BUY", amount: "0.2", fee: "0.000002" }),
      trade({ side: "SELL", amount: "0.300003", fee: "0.000004", realizedPnl: "-0.000607" }),
      trade({
        kind: "resolution",
        side: undefined,
        amount: "7",
        fee: "0",
        realizedPnl: "1.000001",
      }),
      trade({ kind: "redeem", side: undefined, amount: "7", fee: "0.1" }),
    ];
    expect(tradesSummary(trades)).toEqual({
      count: 5,
      // 0.1 + 0.2 + 0.3 in floats is 0.6000000000000001 — the sum here is exact and excludes resolution/redeem rows.
      volume: "0.600004",
      fees: "0.100607",
      realizedPnl: "0.999394",
    });
  });
});

describe("cost basis", () => {
  it("releases cost × sold / size rounded up, and the whole cost when flat", () => {
    expect(releasedCost(1_000_001n, d("3"), d("1"))).toBe(333_334n); // 333_333.67 → ceil
    expect(releasedCost(1_000_001n, d("3"), d("3"))).toBe(1_000_001n);
    expect(releasedCost(1_000_001n, d("3"), d("4"))).toBe(1_000_001n);
    expect(releasedCost(0n, d("3"), d("1"))).toBe(0n);
  });

  it("keeps the exact cost in the book; avgPrice is a half-even display value", () => {
    const book: CostBook = {};
    const p = position();
    bookBuy(book, p, d("3"), d("1") + 1n); // $1.000001 for 3 shares
    expect(book[p.id]).toBe("1.000001");
    expect(p.shares).toBe("3");
    expect(p.avgPrice).toBe("0.333334"); // 0.33333366… → half-even
    // Cost comes from the book, not from shares × avgPrice (which would be 1.000002).
    expect(costBasis(p, book)).toBe(1_000_001n);
    expect(notional(d(p.shares), d(p.avgPrice), "halfEven")).toBe(1_000_002n);
  });

  it("realizes proceeds − released cost (floored) and reduces the book by exactly that cost", () => {
    const book: CostBook = {};
    const p = position();
    bookBuy(book, p, d("3"), 1_000_001n);
    const r1 = bookSell(book, p, d("1"), d("0.5"));
    expect(r1).toBe(500_000n - 333_334n);
    expect(book[p.id]).toBe(toDec(1_000_001n - 333_334n));
    expect(p.shares).toBe("2");
    const r2 = bookSell(book, p, d("2"), d("0.4"));
    expect(r2).toBe(400_000n - 666_667n);
    expect(book[p.id]).toBeUndefined();
    expect(p.shares).toBe("0");
    // No drift: Σ realized = Σ proceeds − Σ cost.
    expect(r1 + r2).toBe(900_000n - 1_000_001n);
  });

  it("never drifts over many random partial buys and sells", () => {
    const rnd = lcg(42);
    for (let run = 0; run < 200; run++) {
      const book: CostBook = {};
      const p = position({ id: `p${run}` });
      let paid = 0n;
      let proceeds = 0n;
      let realized = 0n;
      for (let step = 0; step < 12; step++) {
        const held = d(p.shares);
        if (held === 0n || rnd(3) > 0) {
          const shares = BigInt(1 + rnd(5_000)) * 10_000n; // 0.01 … 50 shares
          const price = BigInt(1 + rnd(99)) * 10_000n; // 1¢ … 99¢
          const amount = notional(shares, price, "ceil");
          const cost = amount + feeOf(amount, MAX_FEE_RATE);
          bookBuy(book, p, shares, cost);
          paid += cost;
        } else {
          const want = BigInt(1 + rnd(5_000)) * 10_000n;
          const sold = want < held ? want : held;
          const price = BigInt(1 + rnd(99)) * 10_000n;
          const amount = notional(sold, price, "floor");
          const net = amount - feeOf(amount, 2_000n);
          const cost = costBasis(p, book);
          const r = bookSell(book, p, sold, net);
          // Realized is the exact pro-rata value floored: net − cost × sold / size, rounded down.
          const exactNum = net * held - cost * sold;
          expect(r * held <= exactNum && exactNum < (r + 1n) * held).toBe(true);
          proceeds += net;
          realized += r;
        }
        // The book always holds exactly what was paid minus the cost released by closing trades.
        expect(costBasis(p, book)).toBe(paid - (proceeds - realized));
      }
      if (d(p.shares) > 0n) realized += bookSell(book, p, d(p.shares), 0n); // write off the rest
      expect(book[p.id]).toBeUndefined();
      expect(realized).toBe(proceeds - paid);
    }
  });

  it("falls back to shares × avgPrice (half-even) for a position without a book entry", () => {
    const p = position({ shares: "3", avgPrice: "0.333334", currentPrice: "0.4" });
    expect(costBasis(p)).toBe(1_000_002n);
    expect(costBasis(p, {})).toBe(1_000_002n);
    expect(unrealizedOf(p)).toBe(1_200_000n - 1_000_002n);
    expect(costBasis({ ...p, status: "closed" }, { [p.id]: "5" })).toBe(0n);
  });

  it("releaseAll returns the whole remaining cost and drops the entry", () => {
    const book: CostBook = { pos1: "1.000001" };
    const p = position({ shares: "3", avgPrice: "0.333334" });
    expect(releaseAll(book, p)).toBe(1_000_001n);
    expect(book).toEqual({});
  });
});

describe("reservedOf", () => {
  it("reserves ceil(remaining × price) + ceil(max fee) for an open BUY", () => {
    // 7 × 0.333 = 2.331; max fee 2.331 × 0.6% = 0.013986
    expect(reservedOf(order({ price: "0.333", size: "10", filled: "3", status: "partially_filled" }))).toBe(
      2_331_000n + 13_986n,
    );
    // 0.01 × 0.01 = 0.0001; fee 0.0000006 → ceil → 0.000001
    expect(reservedOf(order({ price: "0.01", size: "0.01" }))).toBe(100n + 1n);
  });

  it("reserves a MARKET BUY's amount plus the max fee on it", () => {
    expect(reservedOf(order({ type: "MARKET", amount: "5", price: "0.99", size: "5.05" }))).toBe(5_030_000n);
  });

  it("reserves nothing for SELLs and closed orders", () => {
    expect(reservedOf(order({ side: "SELL" }))).toBe(0n);
    expect(reservedOf(order({ status: "filled", filled: "10" }))).toBe(0n);
    expect(reservedOf(order({ status: "cancelled" }))).toBe(0n);
  });
});

describe("computeBotMetrics", () => {
  it("realized PnL equals Σ trade realizedPnl with an exact cost book; totals add up", () => {
    const data = emptyBotData();
    data.ledger.push({
      id: "l",
      botId: "b",
      type: "initial",
      amount: "10",
      capitalAfter: "10",
      ts: TS,
    });
    const p = position({ currentPrice: "0.41" });
    data.positions.push(p);
    const buy = (shares: string, amount: string, fee: string) => {
      data.trades.push(trade({ side: "BUY", shares, amount, fee }));
      bookBuy(data.costs, p, d(shares), d(amount) + d(fee));
    };
    const sell = (shares: string, amount: string, fee: string) => {
      const realized = bookSell(data.costs, p, d(shares), d(amount) - d(fee));
      data.trades.push(trade({ side: "SELL", shares, amount, fee, realizedPnl: toDec(realized) }));
    };
    buy("3", "1", "0.000001");
    buy("1.37", "0.452101", "0.002713");
    sell("2.11", "0.8651", "0.001731");
    data.orders.push(order({ price: "0.3", size: "2" }));

    const m = computeBotMetrics(data, new Map(), Date.parse(TS));
    const realizedFromTrades = data.trades.reduce((s, t) => s + (t.realizedPnl ? d(t.realizedPnl) : 0n), 0n);
    expect(d(m.realizedPnl)).toBe(realizedFromTrades);
    expect(d(m.unrealizedPnl)).toBe(unrealizedOf(p, data.costs));
    expect(d(m.equity)).toBe(d(m.cash) + d(m.positionsValue));
    expect(d(m.totalPnl)).toBe(d(m.realizedPnl) + d(m.unrealizedPnl));
    expect(d(m.reserved)).toBe(603_600n); // 0.6 + ceil(0.6 × 0.6%)
    expect(d(m.freeCash)).toBe(d(m.cash) - d(m.reserved));
    expect(d(m.feesPaid)).toBe(4_445n);
  });
});
