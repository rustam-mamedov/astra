/**
 * Engine state → persisted rows (`PersistRecord.row`, drizzle property names, epoch ms) and → shared entities
 * for UI events. The api builds the same entities from the DB rows (`api/read/mappers.ts`): both sides must agree,
 * `dto.test.ts` checks them against each other.
 */
import {
  ONE,
  divRound,
  notional,
  ratio,
  toDec,
  type Bot,
  type BotLog,
  type BotLogEvent,
  type BotMetrics,
  type BudgetLedgerEntry,
  type EquityPoint,
  type LedgerType,
  type LogCategory,
  type LogLevel,
  type Order,
  type Position,
  type Trade,
} from "@astra/shared";
import { isoMs } from "../../common/time.js";
import type { BotLiveMetrics, BotState, EngineOrder, PositionState } from "../model.js";

/* ---------------------------------------------------------------- orders */

/** Status as stored: `pending_cancel` is never persisted (the row keeps the status before the cancel). */
export function storedOrderStatus(o: Pick<EngineOrder, "status" | "statusBeforeCancel">): string {
  return o.status === "pending_cancel" ? (o.statusBeforeCancel ?? "open") : o.status;
}

/** API status: the internal in-flight states show as `open`. */
export function apiOrderStatus(o: Pick<EngineOrder, "status" | "statusBeforeCancel">): Order["status"] {
  const s = storedOrderStatus(o);
  return s === "partially_filled" || s === "filled" || s === "cancelled" || s === "rejected" ? s : "open";
}

export function orderRow(o: EngineOrder, now: number): Record<string, unknown> {
  return {
    id: o.id,
    clientSeq: BigInt(o.clientSeq),
    botId: o.botId,
    accountId: o.accountId,
    marketId: o.marketId,
    tokenId: o.tokenId,
    outcome: o.outcome,
    side: o.side,
    type: o.type,
    timeInForce: o.tif,
    postOnly: o.postOnly,
    priceMicros: o.price,
    sizeMicros: o.size,
    filledMicros: o.filled,
    amountMicros: o.amount,
    status: storedOrderStatus(o),
    rejectReason: o.rejectReason,
    exchangeOrderId: o.exchangeOrderId,
    salt: o.salt === null ? null : BigInt(o.salt),
    signedTimestampMs: o.signedTs === null ? null : BigInt(o.signedTs),
    expiration: o.expiration === 0 ? null : BigInt(o.expiration),
    createdAt: o.createdAt,
    submittedAt: o.submittedAt,
    ackedAt: o.ackedAt,
    updatedAt: now,
    closedAt: o.closedAt,
    tDecisionNs: o.tDecisionNs,
    tSentNs: o.tSentNs,
    tAckNs: o.tAckNs,
  };
}

export function orderDto(o: EngineOrder): Order {
  const d: Order = {
    id: o.id,
    botId: o.botId,
    marketId: o.marketId,
    outcome: o.outcome,
    side: o.side,
    type: o.type,
    timeInForce: o.tif,
    price: toDec(o.price),
    size: toDec(o.size),
    filled: toDec(o.filled),
    status: apiOrderStatus(o),
    createdAt: isoMs(o.createdAt),
  };
  if (o.amount !== null) d.amount = toDec(o.amount);
  if (o.rejectReason) d.rejectReason = o.rejectReason;
  return d;
}

/* ---------------------------------------------------------------- positions */

export function positionRow(p: PositionState, now: number): Record<string, unknown> {
  return {
    id: p.id,
    botId: p.botId,
    accountId: p.accountId,
    marketId: p.marketId,
    tokenId: p.tokenId,
    outcome: p.outcome,
    sharesMicros: p.shares,
    costBasisMicros: p.costBasis,
    realizedPnlMicros: p.realizedPnl,
    status: p.status,
    payoutMicros: p.payout,
    redeemStatus: p.redeemStatus,
    openedAt: p.openedAt,
    closedAt: p.closedAt,
    redemptionId: p.redemptionId ?? null,
    redeemedAt: p.redeemedAt ?? null,
    updatedAt: now,
  };
}

/** Average entry price, half-even (0 without shares). */
export const avgPriceOf = (p: Pick<PositionState, "shares" | "costBasis">): bigint =>
  p.shares > 0n ? divRound(p.costBasis * ONE, p.shares, "halfEven") : 0n;

/** Same valuation as `mappers.toPosition`: value = shares × mark (floor); no mark → the average price. */
export function positionDto(p: PositionState, mark: bigint | null): Position {
  const avg = avgPriceOf(p);
  const price = mark ?? avg;
  const open = p.status === "open";
  const d: Position = {
    id: p.id,
    accountId: p.accountId,
    botId: p.botId,
    marketId: p.marketId,
    outcome: p.outcome,
    shares: toDec(p.shares),
    avgPrice: toDec(avg),
    costBasis: toDec(p.costBasis),
    currentPrice: toDec(price),
    status: p.status,
    realizedPnl: toDec(p.realizedPnl),
    unrealizedPnl: toDec(open ? notional(p.shares, price, "floor") - p.costBasis : 0n),
    openedAt: isoMs(p.openedAt),
  };
  if (p.closedAt !== null) d.closedAt = isoMs(p.closedAt);
  return d;
}

/* ---------------------------------------------------------------- trades */

/** A booked fill / settlement as the engine records it (the `trades` row minus bookkeeping columns). */
export interface TradeRecord {
  id: string;
  botId: string;
  accountId: string;
  orderId: string | null;
  marketId: string;
  tokenId: string;
  outcome: string;
  exchangeTradeId: string | null;
  exchangeOrderId: string | null;
  positionId: string | null;
  kind: "fill" | "resolution" | "redeem";
  side: "BUY" | "SELL" | null;
  liquidityRole: "maker" | "taker" | null;
  price: bigint;
  shares: bigint;
  amount: bigint;
  fee: bigint;
  realizedPnl: bigint | null;
  settlementStatus: "matched" | "mined" | "confirmed" | "failed" | null;
  txHash: string | null;
  ts: number;
  /** `redeem` trades: the redemption batch. */
  redemptionId?: string | null;
}

export function tradeRow(t: TradeRecord): Record<string, unknown> {
  return {
    id: t.id,
    botId: t.botId,
    accountId: t.accountId,
    orderId: t.orderId,
    marketId: t.marketId,
    tokenId: t.tokenId,
    outcome: t.outcome,
    exchangeTradeId: t.exchangeTradeId,
    exchangeOrderId: t.exchangeOrderId,
    positionId: t.positionId,
    kind: t.kind,
    side: t.side,
    liquidityRole: t.liquidityRole,
    priceMicros: t.price,
    sharesMicros: t.shares,
    amountMicros: t.amount,
    feeMicros: t.fee,
    realizedPnlMicros: t.realizedPnl,
    settlementStatus: t.settlementStatus,
    txHash: t.txHash,
    redemptionId: t.redemptionId ?? null,
    ts: t.ts,
  };
}

export function tradeDto(t: TradeRecord): Trade {
  const d: Trade = {
    id: t.id,
    botId: t.botId,
    marketId: t.marketId,
    outcome: t.outcome,
    kind: t.kind,
    price: toDec(t.price),
    shares: toDec(t.shares),
    amount: toDec(t.amount),
    fee: toDec(t.fee),
    ts: isoMs(t.ts),
  };
  if (t.orderId) d.orderId = t.orderId;
  if (t.side) d.side = t.side;
  if (t.realizedPnl !== null) d.realizedPnl = toDec(t.realizedPnl);
  return d;
}

/* ---------------------------------------------------------------- ledger / equity / logs */

export interface LedgerRecord {
  id: string;
  botId: string;
  type: LedgerType;
  amount: bigint;
  capitalAfter: bigint;
  ts: number;
  commandId: string;
}

export const ledgerRow = (l: LedgerRecord): Record<string, unknown> => ({
  id: l.id,
  botId: l.botId,
  type: l.type,
  amountMicros: l.amount,
  capitalAfterMicros: l.capitalAfter,
  ts: l.ts,
  commandId: l.commandId,
});

export const ledgerDto = (l: LedgerRecord): BudgetLedgerEntry => ({
  id: l.id,
  botId: l.botId,
  type: l.type,
  amount: toDec(l.amount),
  capitalAfter: toDec(l.capitalAfter),
  ts: isoMs(l.ts),
});

export type EquityResolution = "5s" | "1m" | "15m";

export const equityRow = (
  botId: string,
  ts: number,
  equity: bigint,
  capital: bigint,
  resolution: EquityResolution,
) => ({
  botId,
  ts,
  equityMicros: equity,
  capitalMicros: capital,
  resolution,
});

export const equityDto = (botId: string, ts: number, equity: bigint, capital: bigint): EquityPoint => ({
  botId,
  ts: isoMs(ts),
  equity: toDec(equity),
  capital: toDec(capital),
});

export interface LogRecord {
  id: string;
  botId: string;
  ts: number;
  level: LogLevel;
  category: LogCategory;
  message: string;
  context: Record<string, unknown> | null;
  event: BotLogEvent | null;
}

export const logRow = (l: LogRecord): Record<string, unknown> => ({
  id: l.id,
  botId: l.botId,
  ts: l.ts,
  level: l.level,
  category: l.category,
  message: l.message,
  context: l.context,
  event: l.event,
});

export function logDto(l: LogRecord): BotLog {
  const d: BotLog = {
    id: l.id,
    botId: l.botId,
    ts: isoMs(l.ts),
    level: l.level,
    category: l.category,
    message: l.message,
  };
  if (l.context) d.context = l.context;
  if (l.event) d.event = l.event;
  return d;
}

/* ---------------------------------------------------------------- bots */

/** Counters of the bot that are not accounting aggregates. */
export interface BotCounts {
  openPositions: number;
  awaitingResolution: number;
  openOrders: number;
  /** `total_pnl` at the last local midnight (the base of `pnl_today`); `null` → 0. */
  pnlDayBase: bigint | null;
}

/** `BotMetrics` from the in-memory aggregates and the live valuation (same formulas as `mappers.computeMetrics`). */
export function metricsDto(s: BotState, live: BotLiveMetrics, c: BotCounts): BotMetrics {
  const a = s.acct;
  const closed = BigInt(a.closedPositionsCount);
  return {
    capital: toDec(a.capital),
    peakCapital: toDec(a.peakCapital),
    cash: toDec(a.cash),
    reserved: toDec(s.reservedCash),
    freeCash: toDec(a.cash - s.reservedCash),
    pendingRedemption: toDec(a.pendingRedemption),
    positionsValue: toDec(live.positionsValue),
    equity: toDec(live.equity),
    realizedPnl: toDec(a.realizedPnl),
    unrealizedPnl: toDec(live.unrealizedPnl),
    totalPnl: toDec(live.totalPnl),
    roi: toDec(ratio(live.totalPnl, a.peakCapital)),
    maxDrawdownUsd: toDec(a.maxDdUsd),
    maxDrawdownPct: toDec(a.maxDdRatio),
    winRate: toDec(ratio(BigInt(a.winsCount), closed)),
    tradesCount: a.tradesCount,
    closedPositionsCount: a.closedPositionsCount,
    avgTradePnl: toDec(closed === 0n ? 0n : divRound(a.sumClosedPnl, closed, "halfEven")),
    feesPaid: toDec(a.feesPaid),
    pnlToday: toDec(live.totalPnl - (c.pnlDayBase ?? 0n)),
    openPositions: c.openPositions,
    awaitingResolution: c.awaitingResolution,
    openOrders: c.openOrders,
  };
}

export function botDto(s: BotState, metrics: BotMetrics, now: number): Bot {
  const runningMs = s.runningSince !== null ? Math.max(0, now - s.runningSince) : 0;
  const b: Bot = {
    id: s.id,
    name: s.name,
    accountId: s.accountId,
    strategyId: s.strategyId,
    strategyVersion: s.strategyVersion,
    mode: s.mode ?? "live",
    marketIds: s.marketSelection,
    params: s.params,
    risk: s.risk,
    status: s.status,
    archived: s.archived,
    metrics,
    createdAt: isoMs(s.createdAt),
    runtimeSec: Math.floor((s.runtimeMs + runningMs) / 1000),
  };
  if (s.promotedFrom) b.promotedFrom = { id: s.promotedFrom.id, name: s.promotedFrom.name };
  if (s.statusReason) b.statusReason = s.statusReason;
  if (s.errorMessage) b.errorMessage = s.errorMessage;
  if (s.startedAt !== null) b.startedAt = isoMs(s.startedAt);
  if (s.lastActiveAt !== null) b.lastActiveAt = isoMs(s.lastActiveAt);
  return b;
}

/** The `bots` columns the engine owns (status + accounting), for `bot.update`. */
export function botSet(s: BotState, now: number): Record<string, unknown> {
  const a = s.acct;
  return {
    name: s.name,
    status: s.status,
    statusReason: s.statusReason,
    errorMessage: s.errorMessage,
    archived: s.archived,
    params: s.params,
    risk: s.risk,
    marketSelection: s.marketSelection,
    cashMicros: a.cash,
    capitalMicros: a.capital,
    peakCapitalMicros: a.peakCapital,
    realizedPnlMicros: a.realizedPnl,
    pendingRedemptionMicros: a.pendingRedemption,
    feesPaidMicros: a.feesPaid,
    tradesCount: BigInt(a.tradesCount),
    closedPositionsCount: BigInt(a.closedPositionsCount),
    winsCount: BigInt(a.winsCount),
    sumClosedPnlMicros: a.sumClosedPnl,
    maxDdUsdMicros: a.maxDdUsd,
    maxDdRatioMicros: a.maxDdRatio,
    pnlPeakMicros: a.pnlPeak,
    startedAt: s.startedAt,
    lastActiveAt: s.lastActiveAt,
    runtimeMs: BigInt(s.runtimeMs),
    runningSince: s.runningSince,
    updatedAt: now,
  };
}
