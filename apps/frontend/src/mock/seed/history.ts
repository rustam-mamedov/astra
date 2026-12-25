import type {
  BotLog,
  BotLogEvent,
  BudgetLedgerEntry,
  EquityPoint,
  LedgerType,
  LogCategory,
  LogLevel,
  Market,
  Order,
  Position,
  StatusReason,
  Trade,
} from "@astra/shared";
import { abs, fromDec, mulDiv, notional, ONE, plural, roundSize, toDec } from "@astra/shared";
import { avgPriceOf, emptyBotData, feeOf, tradeCashFlow, unrealizedOf } from "../metrics";
import type { Rng } from "../rng";
import type { BotData } from "../types";
import {
  clamp,
  fmtCents,
  fmtShares,
  fmtSignedUsd,
  fmtUsd,
  iso,
  MIN,
  QUARTER,
  SEC,
  shortHash,
  simFloat,
  snapProb,
} from "../util";

/* ---------------------------------------------------------------- ids */

export class IdGen {
  private readonly rng: Rng;
  private n = 0;

  constructor(rng: Rng) {
    this.rng = rng;
  }

  id(prefix: string): string {
    return `${prefix}_${this.rng.hex(12)}`;
  }

  orderId(): string {
    return `0x${this.rng.hex(64)}`;
  }

  seq(prefix: string): string {
    this.n += 1;
    return `${prefix}_${this.n.toString(36).padStart(6, "0")}`;
  }
}

export interface SeedCtx {
  rng: Rng;
  now: number;
  ids: IdGen;
  markets: Map<string, Market>;
}

/* ---------------------------------------------------------------- trips (round trips of one position) */

/*
 * All prices, shares, amounts and fee rates below are bigint micro-units. Amounts follow the live
 * engine's rounding: BUY cost rounds up, SELL / payout proceeds round down, fees round up.
 */

export type Exit =
  | { kind: "sell"; ts: number; price: bigint; orderType: "LIMIT" | "MARKET"; note?: string }
  | { kind: "resolve"; ts: number; payout: bigint; winner: string };

export interface Buy {
  ts: number;
  price: bigint;
  shares: bigint;
}

export type Flavour = "momentum" | "mm" | "favorite";

export interface Trip {
  marketId: string;
  flavour: Flavour;
  /** Fee rate as a fraction in micro-units (6_000n = 0.6%). */
  feeRate: bigint;
  buys: Buy[];
  /** Outcome bought in the winning / losing variant. */
  outcomeWin: string;
  outcomeLose: string;
  win: boolean;
  exitWin?: Exit;
  exitLose?: Exit;
  /** Momentum: resting take-profit price placed right after entry. */
  takeProfit?: bigint;
  /** Text of the entry signal log for the bought outcome. */
  signalFor?: (outcome: string) => string;
  /** Market end (ms) — to cancel resting orders when the market closes. */
  marketEnd?: number;
}

/** Share step (0.01 share) in micro-units. */
const SHARE_STEP = 10_000n;
/** Calibration tolerance of the fine-tune phase: half a cent. */
const HALF_CENT = 5_000n;

const sign = (v: bigint): number => (v > 0n ? 1 : v < 0n ? -1 : 0);

export const tripOutcome = (t: Trip): string => (t.win ? t.outcomeWin : t.outcomeLose);
export const tripExit = (t: Trip): Exit | undefined => (t.win ? t.exitWin : t.exitLose);
export const tripShares = (t: Trip): bigint => t.buys.reduce((s, b) => s + b.shares, 0n);

function buyCost(t: Trip): bigint {
  let c = 0n;
  for (const b of t.buys) {
    const amt = notional(b.shares, b.price, "ceil");
    c += amt + feeOf(amt, t.feeRate);
  }
  return c;
}

/** Realized PnL of a closed trip exactly as the materialized trades will produce it. */
export function tripPnl(t: Trip, exit = tripExit(t)): bigint {
  if (!exit) return 0n;
  const shares = tripShares(t);
  if (exit.kind === "sell") {
    const amt = notional(shares, exit.price, "floor");
    return amt - feeOf(amt, t.feeRate) - buyCost(t);
  }
  return notional(shares, exit.payout, "floor") - buyCost(t);
}

/** Unrealized PnL of an open trip at `mark`. */
export function tripUnrealized(t: Trip, mark: bigint): bigint {
  return notional(tripShares(t), mark, "floor") - buyCost(t);
}

/**
 * Nudges closed trips so their total realized PnL lands on `target`: first flips win/lose variants,
 * then solves the share count of one trip for the remaining cents.
 */
export function calibrate(trips: Trip[], target: bigint, rng: Rng): void {
  const closed = trips.filter((t) => t.exitWin && t.exitLose);
  const total = () => closed.reduce((s, t) => s + tripPnl(t), 0n);
  for (let iter = 0; iter < 4000; iter++) {
    const diff = target - total();
    if (abs(diff) < 3n * ONE) break;
    const cands = closed.filter((t) => {
      const delta = tripPnl(t, t.win ? t.exitLose : t.exitWin) - tripPnl(t);
      return sign(delta) === sign(diff) && abs(delta) <= abs(diff) + 4n * ONE;
    });
    if (!cands.length) break;
    const t = rng.pick(cands);
    t.win = !t.win;
  }
  // Greedy phase: flips that bring the total closer to the target.
  for (let iter = 0; iter < 400; iter++) {
    const diff = target - total();
    if (abs(diff) < ONE / 2n) break;
    let best: Trip | undefined;
    let bestErr = abs(diff);
    for (const t of closed) {
      const delta = tripPnl(t, t.win ? t.exitLose : t.exitWin) - tripPnl(t);
      const err = abs(diff - delta);
      if (err < bestErr) {
        bestErr = err;
        best = t;
      }
    }
    if (!best) break;
    best.win = !best.win;
  }
  // Fine-tune: re-size the most recent suitable single-buy closed trip.
  const tunable = closed
    .filter((t) => t.buys.length === 1)
    .slice(-12)
    .reverse();
  for (const t of tunable) {
    const diff = target - total();
    if (abs(diff) < HALF_CENT) return;
    const base = tripShares(t);
    if (base <= 0n) continue;
    const perShare = mulDiv(tripPnl(t), ONE, base, "trunc");
    if (abs(perShare) < SHARE_STEP) continue;
    const guess = base + mulDiv(diff, ONE, perShare, "trunc");
    const lo = 2n * ONE > (base * 4n) / 10n ? 2n * ONE : (base * 4n) / 10n;
    if (guess < lo || guess > base * 3n) continue;
    const want = tripPnl(t) + diff;
    let best = base;
    let bestErr: bigint | null = null;
    for (let sh = roundSize(guess - 200_000n, 2, "floor"); sh <= guess + 200_000n; sh += SHARE_STEP) {
      t.buys[0]!.shares = sh;
      const err = abs(tripPnl(t) - want);
      if (bestErr === null || err < bestErr) {
        bestErr = err;
        best = sh;
      }
    }
    t.buys[0]!.shares = best;
  }
}

/* ---------------------------------------------------------------- per-bot history builder */

export interface BotMeta {
  id: string;
  name: string;
  accountId: string;
  strategyId: string;
  strategyVersion: string;
}

interface StatusMark {
  ts: number;
  running: boolean;
}

export class BotHistory {
  readonly meta: BotMeta;
  readonly data: BotData = emptyBotData();
  readonly logs: BotLog[] = [];
  private readonly ctx: SeedCtx;
  private readonly marks: StatusMark[] = [];
  private capital = 0n;
  /** Materialized trips with their positions (for the equity curve). */
  private readonly held: { trip: Trip; position: Position; exitTs: number | null; exitMark: bigint }[] = [];

  constructor(ctx: SeedCtx, meta: BotMeta) {
    this.ctx = ctx;
    this.meta = meta;
  }

  /* ------------------------------------------------------------ logs */

  log(
    ts: number,
    level: LogLevel,
    category: LogCategory,
    message: string,
    context?: Record<string, unknown>,
    event?: BotLogEvent,
  ): void {
    const l: BotLog = { id: "", botId: this.meta.id, ts: iso(ts), level, category, message, context };
    if (event) l.event = event;
    this.logs.push(l);
  }

  /* ------------------------------------------------------------ ledger & status timeline */

  ledger(ts: number, type: LedgerType, amount: bigint): BudgetLedgerEntry {
    this.capital += type === "withdraw" ? -amount : amount;
    const entry: BudgetLedgerEntry = {
      id: this.ctx.ids.id("led"),
      botId: this.meta.id,
      type,
      amount: toDec(amount),
      capitalAfter: toDec(this.capital),
      ts: iso(ts),
    };
    this.data.ledger.push(entry);
    const ctx = { ledgerId: entry.id, amount: entry.amount, capitalAfter: entry.capitalAfter };
    if (type === "initial") this.log(ts, "INFO", "BALANCE", `Initial budget ${fmtUsd(amount)} allocated`, ctx);
    else if (type === "top_up")
      this.log(
        ts,
        "INFO",
        "BALANCE",
        `Budget topped up +${fmtUsd(amount)} (capital ${fmtUsd(this.capital)})`,
        ctx,
        "top_up",
      );
    else
      this.log(
        ts,
        "INFO",
        "BALANCE",
        `Withdrew ${fmtUsd(amount)} to account (capital ${fmtUsd(this.capital)})`,
        ctx,
        "withdraw",
      );
    return entry;
  }

  start(ts: number, restart = false): void {
    this.marks.push({ ts, running: true });
    this.log(
      ts,
      "INFO",
      "SYSTEM",
      restart ? "Bot started" : `Bot started (strategy ${this.meta.strategyId} v${this.meta.strategyVersion})`,
      { strategyId: this.meta.strategyId, version: this.meta.strategyVersion },
      "started",
    );
  }

  pause(ts: number, reason: StatusReason = "manual"): void {
    this.marks.push({ ts, running: false });
    this.log(ts, "INFO", "SYSTEM", `Bot paused (${reason})`, { reason }, "paused");
  }

  resume(ts: number): void {
    this.marks.push({ ts, running: true });
    this.log(ts, "INFO", "SYSTEM", "Bot resumed", {}, "resumed");
  }

  stop(ts: number, reason: StatusReason): void {
    this.marks.push({ ts, running: false });
    this.log(ts, "INFO", "SYSTEM", `Bot stopped (${reason})`, { reason }, "stopped");
  }

  halt(ts: number): void {
    this.marks.push({ ts, running: false });
  }

  platformRestart(ts: number, orders: number, positions: number): void {
    this.log(ts - 40 * SEC, "WARN", "SYSTEM", "Connection to platform lost — waiting for restart", {});
    this.log(
      ts,
      "INFO",
      "SYSTEM",
      `Resumed after platform restart (reconciled ${plural(orders, "open order")}, ${plural(positions, "position")})`,
      { openOrders: orders, positions },
      "restart_resumed",
    );
  }

  config(ts: number, message: string, changes: Record<string, unknown>): void {
    this.log(ts, "INFO", "CONFIG", message, changes, "config");
  }

  /** Running intervals [from, to) up to `now`. */
  runningIntervals(): [number, number][] {
    const out: [number, number][] = [];
    let since: number | null = null;
    for (const m of [...this.marks].sort((a, b) => a.ts - b.ts)) {
      if (m.running && since === null) since = m.ts;
      else if (!m.running && since !== null) {
        out.push([since, m.ts]);
        since = null;
      }
    }
    if (since !== null) out.push([since, this.ctx.now]);
    return out;
  }

  isRunningAt(t: number): boolean {
    return this.runningIntervals().some(([a, b]) => t >= a && t < b);
  }

  runtime(): { base: number; since: number | null } {
    const intervals = this.runningIntervals();
    const sorted = [...this.marks].sort((a, b) => a.ts - b.ts);
    const runningNow = sorted.length > 0 && sorted[sorted.length - 1]!.running;
    let base = 0;
    intervals.forEach(([a, b], i) => {
      if (!(runningNow && i === intervals.length - 1)) base += (b - a) / 1000;
    });
    return { base: Math.round(base), since: runningNow ? intervals[intervals.length - 1]![0] : null };
  }

  /* ------------------------------------------------------------ orders & trades */

  private order(
    ts: number,
    trip: Trip,
    side: "BUY" | "SELL",
    type: "LIMIT" | "MARKET",
    price: bigint,
    size: bigint,
  ): Order {
    const o: Order = {
      id: this.ctx.ids.orderId(),
      botId: this.meta.id,
      marketId: trip.marketId,
      outcome: tripOutcome(trip),
      side,
      type,
      timeInForce: type === "MARKET" ? "FAK" : "GTC",
      price: toDec(price),
      size: toDec(size),
      filled: "0",
      status: "open",
      createdAt: iso(ts),
    };
    if (type === "MARKET" && side === "BUY") o.amount = toDec(notional(size, price, "ceil"));
    this.data.orders.push(o);
    this.log(
      ts,
      "INFO",
      "ORDER",
      `Placed ${type} ${side} ${fmtShares(size)} shares ${o.outcome} @ ${fmtCents(price)} (order ${shortHash(o.id)})`,
      { orderId: o.id, marketId: o.marketId, side, price: o.price, size: o.size },
    );
    return o;
  }

  private fill(ts: number, trip: Trip, o: Order, price: bigint, shares: bigint, realizedPnl?: bigint): Trade {
    const amount = notional(shares, price, o.side === "BUY" ? "ceil" : "floor");
    const fee = feeOf(amount, trip.feeRate);
    const t: Trade = {
      id: this.ctx.ids.id("trd"),
      botId: this.meta.id,
      orderId: o.id,
      marketId: trip.marketId,
      outcome: o.outcome,
      kind: "fill",
      side: o.side,
      price: toDec(price),
      shares: toDec(shares),
      amount: toDec(amount),
      fee: toDec(fee),
      ts: iso(ts),
    };
    if (realizedPnl !== undefined) t.realizedPnl = toDec(realizedPnl);
    const filled = fromDec(o.filled) + shares;
    o.filled = toDec(filled);
    o.status = filled >= fromDec(o.size) ? "filled" : "partially_filled";
    this.data.trades.push(t);
    const tail = o.side === "SELL" && realizedPnl !== undefined ? ` (realized ${fmtSignedUsd(realizedPnl)})` : "";
    this.log(
      ts,
      "INFO",
      "TRADE",
      `${o.side === "BUY" ? "Filled" : "Sold"} ${fmtShares(shares)} shares ${o.outcome} @ ${fmtCents(price)}, fee ${fmtUsd(fee)}${tail}`,
      {
        orderId: o.id,
        tradeId: t.id,
        marketId: t.marketId,
        side: o.side,
        price: t.price,
        shares: t.shares,
        amount: t.amount,
        fee: t.fee,
      },
    );
    return t;
  }

  private cancel(ts: number, o: Order, why: string): void {
    o.status = "cancelled";
    this.log(ts, "INFO", "ORDER", `Cancelled order ${shortHash(o.id)} (${why})`, { orderId: o.id, reason: why });
  }

  /** Turns a trip into orders, fills, a position and logs. */
  materialize(trip: Trip, currentMark?: bigint): Position {
    const market = this.ctx.markets.get(trip.marketId);
    const outcome = tripOutcome(trip);
    const firstTs = trip.buys[0]!.ts;
    if (trip.signalFor) {
      this.log(firstTs - 4 * SEC, "INFO", "STRATEGY", trip.signalFor(outcome), { marketId: trip.marketId, outcome });
    }

    const pos: Position = {
      id: this.ctx.ids.id("pos"),
      accountId: this.meta.accountId,
      botId: this.meta.id,
      marketId: trip.marketId,
      outcome,
      shares: "0",
      avgPrice: "0",
      currentPrice: "0",
      status: "open",
      realizedPnl: "0",
      unrealizedPnl: "0",
      openedAt: iso(firstTs),
    };
    let cost = 0n;
    let posShares = 0n;
    for (const b of trip.buys) {
      const placedAt = b.ts - (trip.flavour === "mm" ? this.ctx.rng.int(20, 600) : this.ctx.rng.int(1, 4)) * SEC;
      const o = this.order(placedAt, trip, "BUY", "LIMIT", b.price, b.shares);
      const t = this.fill(b.ts, trip, o, b.price, b.shares);
      cost += fromDec(t.amount) + fromDec(t.fee);
      posShares += b.shares;
    }
    pos.shares = toDec(posShares);
    pos.avgPrice = toDec(avgPriceOf(cost, posShares));

    const exit = tripExit(trip);
    let tpOrder: Order | undefined;
    if (trip.takeProfit !== undefined) {
      tpOrder = this.order(
        trip.buys[trip.buys.length - 1]!.ts + this.ctx.rng.int(2, 6) * SEC,
        trip,
        "SELL",
        "LIMIT",
        trip.takeProfit,
        posShares,
      );
    }

    if (exit?.kind === "sell") {
      const o =
        tpOrder && exit.price === trip.takeProfit
          ? tpOrder
          : this.order(exit.ts - this.ctx.rng.int(1, 3) * SEC, trip, "SELL", exit.orderType, exit.price, posShares);
      if (tpOrder && o !== tpOrder) this.cancel(exit.ts - 5 * SEC, tpOrder, "replaced");
      if (exit.note) this.log(exit.ts - 6 * SEC, "WARN", "STRATEGY", exit.note, { marketId: trip.marketId });
      const amount = notional(posShares, exit.price, "floor");
      const realized = amount - feeOf(amount, trip.feeRate) - cost;
      this.fill(exit.ts, trip, o, exit.price, posShares, realized);
      pos.status = "closed";
      pos.realizedPnl = toDec(realized);
      pos.closedAt = iso(exit.ts);
      pos.currentPrice = toDec(exit.price);
      this.held.push({ trip, position: pos, exitTs: exit.ts, exitMark: exit.price });
    } else if (exit?.kind === "resolve") {
      if (tpOrder) this.cancel(trip.marketEnd ?? exit.ts - MIN, tpOrder, "market closed");
      const title = market?.title ?? trip.marketId;
      if (trip.flavour === "momentum" && trip.marketEnd) {
        this.log(trip.marketEnd, "INFO", "MARKET", `Market closed — awaiting resolution: ${title}`, {
          marketId: trip.marketId,
        });
      }
      const amount = notional(posShares, exit.payout, "floor");
      const realized = amount - cost;
      const res: Trade = {
        id: this.ctx.ids.id("trd"),
        botId: this.meta.id,
        marketId: trip.marketId,
        outcome,
        kind: "resolution",
        price: toDec(exit.payout),
        shares: pos.shares,
        amount: toDec(amount),
        fee: "0",
        realizedPnl: toDec(realized),
        ts: iso(exit.ts),
      };
      this.data.trades.push(res);
      if (exit.payout > 0n) {
        const redeemTs = exit.ts + this.ctx.rng.int(4, 40) * SEC;
        this.data.trades.push({
          id: this.ctx.ids.id("trd"),
          botId: this.meta.id,
          marketId: trip.marketId,
          outcome,
          kind: "redeem",
          price: toDec(exit.payout),
          shares: pos.shares,
          amount: toDec(amount),
          fee: "0",
          ts: iso(redeemTs),
        });
        this.log(
          redeemTs,
          "INFO",
          "BALANCE",
          `Market resolved: ${exit.winner} won. Redeemed ${fmtShares(pos.shares)} shares → +${fmtUsd(amount)}`,
          {
            marketId: trip.marketId,
            winner: exit.winner,
            shares: pos.shares,
            amount: toDec(amount),
            realizedPnl: toDec(realized),
          },
        );
      } else {
        this.log(
          exit.ts,
          "INFO",
          "BALANCE",
          `Market resolved: ${exit.winner} won. ${fmtShares(pos.shares)} shares ${outcome} expired worthless (${fmtSignedUsd(realized)})`,
          { marketId: trip.marketId, winner: exit.winner, shares: pos.shares, realizedPnl: toDec(realized) },
        );
      }
      pos.status = "resolved";
      pos.realizedPnl = toDec(realized);
      pos.closedAt = iso(exit.ts);
      pos.currentPrice = toDec(exit.payout);
      this.held.push({ trip, position: pos, exitTs: exit.ts, exitMark: exit.payout });
    } else {
      const mark = currentMark ?? trip.buys[0]!.price;
      pos.currentPrice = toDec(mark);
      this.data.costs[pos.id] = toDec(cost);
      pos.unrealizedPnl = toDec(unrealizedOf(pos, this.data.costs));
      this.held.push({ trip, position: pos, exitTs: null, exitMark: mark });
    }
    this.data.positions.push(pos);
    return pos;
  }

  /** A resting order that has not filled yet (stays open). */
  restingOrder(ts: number, trip: Trip, side: "BUY" | "SELL", price: bigint, size: bigint): Order {
    return this.order(ts, trip, side, "LIMIT", price, size);
  }

  /** An order the platform rejected before it reached the book. */
  rejectedOrder(
    ts: number,
    marketId: string,
    outcome: string,
    side: "BUY" | "SELL",
    price: bigint,
    size: bigint,
    reason: string,
  ): Order {
    const o: Order = {
      id: this.ctx.ids.orderId(),
      botId: this.meta.id,
      marketId,
      outcome,
      side,
      type: "LIMIT",
      timeInForce: "GTC",
      price: toDec(price),
      size: toDec(size),
      filled: "0",
      status: "rejected",
      rejectReason: reason,
      createdAt: iso(ts),
    };
    this.data.orders.push(o);
    this.log(ts, "WARN", "RISK", `Order rejected: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`, {
      orderId: o.id,
      marketId,
      side,
      price: o.price,
      size: o.size,
    });
    return o;
  }

  /** An order that was placed and cancelled without filling. */
  cancelledOrder(
    ts: number,
    trip: Trip,
    side: "BUY" | "SELL",
    price: bigint,
    size: bigint,
    why: string,
    after: number,
  ): Order {
    const o = this.order(ts, trip, side, "LIMIT", price, size);
    this.cancel(ts + after, o, why);
    return o;
  }

  /** Cash at time t (capital + trade cash flows). */
  cashAt(t: number): bigint {
    let cash = 0n;
    for (const e of this.data.ledger) if (Date.parse(e.ts) <= t) cash = fromDec(e.capitalAfter);
    for (const tr of this.data.trades) if (Date.parse(tr.ts) <= t) cash += tradeCashFlow(tr);
    return cash;
  }

  /* ------------------------------------------------------------ equity curve */

  /** Historical mark of a held position: a noisy float path between entry and exit, snapped to the tick grid. */
  private markAt(h: (typeof this.held)[number], t: number, seedNoise: number): bigint {
    const start = h.trip.buys[0]!.ts;
    const end = h.exitTs ?? this.ctx.now;
    const from = simFloat(h.trip.buys[0]!.price);
    const to = simFloat(h.exitMark);
    const frac = end > start ? clamp((t - start) / (end - start), 0, 1) : 1;
    if (h.exitTs === null && t >= this.ctx.now - 1) return h.exitMark;
    const noise = Math.sin(t / 97_000 + seedNoise) * 0.012 * (1 - frac) * (frac > 0 ? 1 : 0);
    return snapProb(clamp(from + (to - from) * frac + noise, 0.01, 0.99));
  }

  /** Equity points: every 15 min from creation until now−1h, then every 5 s. */
  buildEquity(createdAt: number, until = this.ctx.now, liveFrom = this.ctx.now - 60 * MIN): void {
    const trades = [...this.data.trades].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    const ledger = this.data.ledger;
    const times: number[] = [];
    let t = Math.ceil(createdAt / QUARTER) * QUARTER;
    for (; t < Math.min(liveFrom, until); t += QUARTER) times.push(t);
    if (until > liveFrom) {
      for (let s = Math.ceil(liveFrom / (5 * SEC)) * 5 * SEC; s < until; s += 5 * SEC) times.push(s);
    }
    times.push(until);

    let ti = 0;
    let li = 0;
    let flows = 0n;
    let capital = 0n;
    const noiseSeeds = this.held.map((_, i) => i * 1.7);
    const gaps: { from: number; to: number; value: bigint }[] = [];
    for (const tr of this.data.trades) {
      if (tr.kind !== "redeem") continue;
      const res = this.data.trades.find((x) => x.kind === "resolution" && x.marketId === tr.marketId);
      if (res) gaps.push({ from: Date.parse(res.ts), to: Date.parse(tr.ts), value: fromDec(tr.amount) });
    }
    for (const at of times) {
      while (li < ledger.length && Date.parse(ledger[li]!.ts) <= at) capital = fromDec(ledger[li++]!.capitalAfter);
      while (ti < trades.length && Date.parse(trades[ti]!.ts) <= at) flows += tradeCashFlow(trades[ti++]!);
      let pv = 0n;
      this.held.forEach((h, i) => {
        const start = h.trip.buys[0]!.ts;
        if (at < start) return;
        if (h.exitTs !== null && at >= h.exitTs) return;
        // Resolution trades are booked at exitTs, redeem cash slightly later: keep value until then.
        let shares = 0n;
        for (const b of h.trip.buys) if (b.ts <= at) shares += b.shares;
        pv += notional(shares, this.markAt(h, at, noiseSeeds[i]!), "floor");
      });
      // Redeem cash lands a few seconds after the resolution row; bridge the gap with the payout value.
      for (const g of gaps) if (at >= g.from && at < g.to) pv += g.value;
      const equity = capital + flows + pv;
      this.data.equity.push({
        botId: this.meta.id,
        ts: iso(at),
        equity: toDec(equity),
        capital: toDec(capital),
      } satisfies EquityPoint);
    }
  }
}
