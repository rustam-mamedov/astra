import type {
  Account,
  AccountStatus,
  BotMetrics,
  BudgetLedgerEntry,
  EquityPoint,
  Market,
  Order,
  Position,
  Trade,
  TradesSummary,
} from "@astra/shared";
import { fromDec, mulDiv, notional, ONE, ratio, toDec } from "@astra/shared";
import type { BotData, CostBook, MockDb } from "./types";
import { fmtUsd, lastIndexAtOrBefore, ms } from "./util";

/*
 * All accounting here is exact: bigint micro-units in, `Dec` strings out (only at the entity boundary).
 * Rounding: mark value of a position floors, reservations and fees ceil, realized PnL of a partial sell floors.
 * A bot position's cost basis is kept exactly in the bot's cost book (`BotData.costs`); `avgPrice` is display only.
 */

/**
 * Worst-case fee rate an open BUY reserves for, micro-units: the highest taker fee the mock charges
 * (15-minute series, 0.6% — see `feeRate` in ops.ts). Reserving the maximum keeps a fill from ever overdrawing cash.
 */
export const MAX_FEE_RATE = 6_000n;

/** Fee of a fill: `amount × rate`, rounded up. */
export const feeOf = (amount: bigint, rate: bigint): bigint => mulDiv(amount, rate, ONE, "ceil");

/* ---------------------------------------------------------------- trades & ledger */

/** Cash effect of a trade on the bot (and on the account's real cash), micro-units. */
export function tradeCashFlow(t: Trade): bigint {
  const amount = fromDec(t.amount);
  const fee = fromDec(t.fee);
  if (t.kind === "fill") return t.side === "BUY" ? -(amount + fee) : amount - fee;
  if (t.kind === "redeem") return amount - fee;
  return 0n;
}

export function capitalOf(ledger: readonly BudgetLedgerEntry[]): bigint {
  return ledger.length ? fromDec(ledger[ledger.length - 1]!.capitalAfter) : 0n;
}

export function peakCapitalOf(ledger: readonly BudgetLedgerEntry[]): bigint {
  let peak = 0n;
  for (const e of ledger) {
    const c = fromDec(e.capitalAfter);
    if (c > peak) peak = c;
  }
  return peak;
}

/** Capital and peak capital as of time t. */
export function capitalAt(ledger: readonly BudgetLedgerEntry[], t: number): { capital: bigint; peak: bigint } {
  let capital = 0n;
  let peak = 0n;
  for (const e of ledger) {
    if (ms(e.ts) > t) break;
    capital = fromDec(e.capitalAfter);
    if (capital > peak) peak = capital;
  }
  return { capital, peak };
}

/* ---------------------------------------------------------------- positions & orders */

/** Mark value of an open position (floor). */
export function markValue(p: Position): bigint {
  return p.status === "open" ? notional(fromDec(p.shares), fromDec(p.currentPrice), "floor") : 0n;
}

/**
 * Cost basis of an open position, micro-units. Bot positions read their exact cost from the book; a position with no
 * book entry (an unattributed wallet position, whose cost the exchange reports only as an average) falls back to
 * `shares × avgPrice`, half-even.
 */
export function costBasis(p: Position, book?: CostBook): bigint {
  if (p.status !== "open") return 0n;
  const exact = book?.[p.id];
  return exact !== undefined ? fromDec(exact) : notional(fromDec(p.shares), fromDec(p.avgPrice), "halfEven");
}

/** Display average price: `cost / shares`, half-even (never used to derive money). */
export function avgPriceOf(cost: bigint, shares: bigint): bigint {
  return shares > 0n ? mulDiv(cost, ONE, shares, "halfEven") : 0n;
}

/**
 * Books a BUY fill into an open position: the exact cost grows by `amount + fee`, shares by `shares`, and the display
 * average is re-derived from the exact totals.
 */
export function bookBuy(book: CostBook, p: Position, shares: bigint, paid: bigint): void {
  const cost = costBasis(p, book) + paid;
  const total = fromDec(p.shares) + shares;
  book[p.id] = toDec(cost);
  p.shares = toDec(total);
  p.avgPrice = toDec(avgPriceOf(cost, total));
}

/**
 * Cost released by selling `sold` of `size` shares that cost `cost` in total: `cost × sold / size`, rounded up, so the
 * realized PnL `proceeds − released` is the exact value floored. Selling everything releases the whole cost.
 */
export function releasedCost(cost: bigint, size: bigint, sold: bigint): bigint {
  if (sold >= size) return cost;
  return mulDiv(cost, sold, size, "ceil");
}

/**
 * Books a SELL fill: releases the sold shares' cost from the book (exactly the amount subtracted from the proceeds)
 * and returns the realized PnL `proceeds − released`, where `proceeds = amount − fee`. The book entry is dropped once
 * the position is flat.
 */
export function bookSell(book: CostBook, p: Position, sold: bigint, proceeds: bigint): bigint {
  const size = fromDec(p.shares);
  const cost = costBasis(p, book);
  const released = releasedCost(cost, size, sold);
  const left = size - sold;
  if (left > 0n) {
    book[p.id] = toDec(cost - released);
  } else {
    delete book[p.id];
  }
  p.shares = toDec(left > 0n ? left : 0n);
  return proceeds - released;
}

/**
 * Closes a position's book entry at resolution / redemption, returning the cost it held (the whole remaining cost is
 * realized against the payout).
 */
export function releaseAll(book: CostBook | undefined, p: Position): bigint {
  const cost = costBasis(p, book);
  if (book) delete book[p.id];
  return cost;
}

/** Unrealized PnL of an open position: `markValue − costBasis` (so bot totals add up exactly). */
export function unrealizedOf(p: Position, book?: CostBook): bigint {
  return markValue(p) - costBasis(p, book);
}

/**
 * Refreshes mark prices / unrealized PnL of open positions from market prices. Returns the changed positions.
 * Pass the bot's cost book for bot positions; unattributed positions have none.
 */
export function markPositions(
  positions: Position[],
  markets: ReadonlyMap<string, Market>,
  book?: CostBook,
): Position[] {
  const changed: Position[] = [];
  for (const p of positions) {
    if (p.status !== "open") continue;
    const price = markets.get(p.marketId)?.prices[p.outcome];
    if (price === undefined || price === p.currentPrice) continue;
    p.currentPrice = price;
    p.unrealizedPnl = toDec(unrealizedOf(p, book));
    changed.push(p);
  }
  return changed;
}

export const positionValue = markValue;

export function isOpenOrder(o: Order): boolean {
  return o.status === "open" || o.status === "partially_filled";
}

/**
 * Cash an open BUY order still reserves: `ceil(remaining × price) + ceil(maxFee)`, where the max fee is
 * charged at `MAX_FEE_RATE` on that notional. A MARKET BUY by amount reserves its amount plus the max fee on it.
 */
export function reservedOf(o: Order): bigint {
  if (o.side !== "BUY" || !isOpenOrder(o)) return 0n;
  const value =
    o.type === "MARKET" && o.amount !== undefined
      ? fromDec(o.amount)
      : notional(fromDec(o.size) - fromDec(o.filled), fromDec(o.price), "ceil");
  return withMaxFee(value);
}

/** `value + ceil(value × MAX_FEE_RATE)`: a BUY notional plus the most it can cost in fees. */
export function withMaxFee(value: bigint): bigint {
  return value + feeOf(value, MAX_FEE_RATE);
}

export function reservedOfOrders(orders: readonly Order[]): bigint {
  let sum = 0n;
  for (const o of orders) sum += reservedOf(o);
  return sum;
}

/* ---------------------------------------------------------------- equity curve */

export interface DrawdownResult {
  usd: bigint;
  /** Fraction, micro-units. */
  pct: bigint;
}

type CurvePoint = Pick<EquityPoint, "equity" | "capital">;
interface RawPoint {
  equity: bigint;
  capital: bigint;
}

/** Max drawdown of the PnL curve: $ and fraction of peak_capital_t at the trough. Exact, no epsilon. */
export function drawdownOf(
  points: readonly CurvePoint[],
  extra?: RawPoint,
  initialPeakPnl: bigint | null = null,
  initialPeakCap = 0n,
): DrawdownResult {
  let peakPnl = initialPeakPnl;
  let peakCap = initialPeakCap;
  let usd = 0n;
  let pct = 0n;
  const visit = (equity: bigint, capital: bigint) => {
    const pnl = equity - capital;
    if (capital > peakCap) peakCap = capital;
    if (peakPnl === null || pnl > peakPnl) peakPnl = pnl;
    const dd = peakPnl - pnl;
    if (dd > usd) {
      usd = dd;
      pct = ratio(dd, peakCap);
    }
  };
  for (const p of points) visit(fromDec(p.equity), fromDec(p.capital));
  if (extra) visit(extra.equity, extra.capital);
  return { usd, pct };
}

/** pnl_t at time t from the equity curve; 0 before the first point. */
export function pnlAt(points: readonly EquityPoint[], t: number): bigint {
  const i = lastIndexAtOrBefore(points, t, (p) => ms(p.ts));
  if (i < 0) return 0n;
  const p = points[i]!;
  return fromDec(p.equity) - fromDec(p.capital);
}

export function localMidnight(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/* ---------------------------------------------------------------- bot metrics */

/**
 * Totals over a set of trades (`TradesPage.summary`), exact: `volume` = Σ amount of fills, `fees` = Σ fee,
 * `realizedPnl` = Σ realizedPnl where present, `count` = number of rows.
 */
export function tradesSummary(trades: readonly Trade[]): TradesSummary {
  let volume = 0n;
  let fees = 0n;
  let realized = 0n;
  for (const t of trades) {
    if (t.kind === "fill") volume += fromDec(t.amount);
    fees += fromDec(t.fee);
    if (t.realizedPnl !== undefined) realized += fromDec(t.realizedPnl);
  }
  return {
    count: trades.length,
    volume: toDec(volume),
    fees: toDec(fees),
    realizedPnl: toDec(realized),
  };
}

/**
 * Server-computed metrics of a bot. Exact: `equity = cash + positionsValue`, `totalPnl = equity − capital`,
 * `unrealized = positionsValue − Σ cost basis`, `realized = totalPnl − unrealized` (which equals Σ trade realizedPnl
 * because the cost book releases exactly what each closing trade realizes against).
 */
export function computeBotMetrics(data: BotData, markets: ReadonlyMap<string, Market>, now: number): BotMetrics {
  const capital = capitalOf(data.ledger);
  const peakCapital = peakCapitalOf(data.ledger);

  let cash = capital;
  let fees = 0n;
  let fills = 0;
  for (const t of data.trades) {
    cash += tradeCashFlow(t);
    fees += fromDec(t.fee);
    if (t.kind === "fill") fills++;
  }

  let positionsValue = 0n;
  let openCost = 0n;
  let openPositions = 0;
  let awaitingResolution = 0;
  let closedCount = 0;
  let wins = 0;
  let closedPnl = 0n;
  for (const p of data.positions) {
    if (p.status === "open") {
      positionsValue += markValue(p);
      openCost += costBasis(p, data.costs);
      openPositions++;
      if (markets.get(p.marketId)?.status === "closed") awaitingResolution++;
    } else {
      closedCount++;
      const r = fromDec(p.realizedPnl);
      closedPnl += r;
      if (r > 0n) wins++;
    }
  }

  let openOrders = 0;
  for (const o of data.orders) if (isOpenOrder(o)) openOrders++;
  const reserved = reservedOfOrders(data.orders);

  const equity = cash + positionsValue;
  const totalPnl = equity - capital;
  const unrealizedPnl = positionsValue - openCost;
  const realizedPnl = totalPnl - unrealizedPnl;

  const dd = drawdownOf(data.equity, { equity, capital });
  const pnlToday = totalPnl - pnlAt(data.equity, localMidnight(now));

  return {
    capital: toDec(capital),
    peakCapital: toDec(peakCapital),
    cash: toDec(cash),
    reserved: toDec(reserved),
    freeCash: toDec(cash - reserved),
    pendingRedemption: "0",
    positionsValue: toDec(positionsValue),
    equity: toDec(equity),
    realizedPnl: toDec(realizedPnl),
    unrealizedPnl: toDec(unrealizedPnl),
    totalPnl: toDec(totalPnl),
    roi: toDec(ratio(totalPnl, peakCapital)),
    maxDrawdownUsd: toDec(dd.usd),
    maxDrawdownPct: toDec(dd.pct),
    winRate: toDec(ratio(BigInt(wins), BigInt(closedCount))),
    tradesCount: fills,
    closedPositionsCount: closedCount,
    avgTradePnl: toDec(closedCount ? closedPnl / BigInt(closedCount) : 0n),
    feesPaid: toDec(fees),
    pnlToday: toDec(pnlToday),
    openPositions,
    awaitingResolution,
    openOrders,
  };
}

/** Zero metrics of a bot that has no ledger yet. */
export function emptyMetrics(): BotMetrics {
  return computeBotMetrics(emptyBotData(), new Map(), 0);
}

export function emptyBotData(): BotData {
  return { positions: [], orders: [], trades: [], ledger: [], equity: [], costs: {} };
}

/* ---------------------------------------------------------------- accounts */

/** Σ cash of the account's non-archived bots. */
export function allocatedCash(db: MockDb, accountId: string): bigint {
  let sum = 0n;
  for (const b of db.bots) if (b.accountId === accountId && !b.archived) sum += fromDec(b.metrics.cash);
  return sum;
}

/** `realCashEffective − allocated` (fills settle instantly in the mock, so effective = real cash). */
export function unallocatedCash(db: MockDb, account: Account): bigint {
  return fromDec(account.realCashEffective) - allocatedCash(db, account.id);
}

export function accountPositionsValue(db: MockDb, accountId: string): bigint {
  let sum = 0n;
  for (const b of db.bots) {
    if (b.accountId !== accountId) continue;
    for (const p of db.botData[b.id]?.positions ?? []) sum += markValue(p);
  }
  for (const p of db.unattributed) if (p.accountId === accountId) sum += markValue(p);
  return sum;
}

/** Recomputes the server-computed cash fields of an account from its real cash. */
export function applyAccountCash(db: MockDb, account: Account, realCash: bigint): void {
  account.realCash = toDec(realCash);
  account.realCashEffective = account.realCash;
  account.unallocated = toDec(realCash - allocatedCash(db, account.id));
}

/** Status by priority error > approvals_required > balance_mismatch > connected. */
export function deriveAccountStatus(db: MockDb, account: Account): { status: AccountStatus; statusMessage?: string } {
  const err = db.sim.accountErrors[account.id];
  if (err) return { status: "error", statusMessage: err };
  // A paper account has no approvals; its cash is virtual.
  if (account.kind === "live" && !account.approvalsOk) {
    return {
      status: "approvals_required",
      statusMessage: "Trading approvals are not set up for this wallet",
    };
  }
  const gap = allocatedCash(db, account.id) - fromDec(account.realCash);
  if (gap > 0n) {
    return {
      status: "balance_mismatch",
      statusMessage: `${account.kind === "paper" ? "Virtual" : "Real"} cash is ${fmtUsd(gap, "ceil")} below the cash allocated to bots`,
    };
  }
  return { status: "connected" };
}
