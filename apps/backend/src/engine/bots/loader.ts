/**
 * Start-up load of the trading state: every bot with its accounting aggregates, the orders
 * that are not final and the open positions. Reserves are recomputed by the caller (`risk/reserves`) once the
 * markets are known; the journal replay and the reconciliation may still correct the orders.
 */
import type { BotMode, BotRisk, BotStatus, StatusReason } from "@astra/shared";
import { and, eq, gte, inArray, max, notInArray, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { accounts, bots, orders, positions, redemptions, trades } from "../../db/schema.js";
import { readJournal, type JournalEntry } from "../execution/journal.js";
import type { BotState, EngineOrder, EngineOrderStatus, OrderKind, PositionState, RedeemStatus } from "../model.js";
import type { OrderType, Side, TickSize } from "../../venues/types.js";
import type { TradeRecord } from "./dto.js";
import type { SubmittedRedemption } from "./lifecycle.js";
import type { StoredFill } from "./reconciler.js";

type BotRow = typeof bots.$inferSelect;
type OrderRow = typeof orders.$inferSelect;
type PositionRow = typeof positions.$inferSelect;
type TradeRow = typeof trades.$inferSelect;

const FINAL = ["filled", "cancelled", "rejected"];
const ms = (d: Date | null): number | null => (d ? d.getTime() : null);

export function botStateOf(r: BotRow): BotState {
  return {
    id: r.id,
    name: r.name,
    accountId: r.accountId,
    strategyId: r.strategyId,
    strategyVersion: r.strategyVersion,
    status: r.status as BotStatus,
    statusReason: (r.statusReason as StatusReason | null) ?? null,
    errorMessage: r.errorMessage,
    archived: r.archived,
    params: r.params,
    risk: r.risk as BotRisk,
    marketSelection: r.marketSelection,
    // Anything but `running` keeps strategy intents blocked until a start / resume.
    halted: r.status !== "running",
    acct: {
      cash: r.cashMicros,
      capital: r.capitalMicros,
      peakCapital: r.peakCapitalMicros,
      realizedPnl: r.realizedPnlMicros,
      pendingRedemption: r.pendingRedemptionMicros,
      feesPaid: r.feesPaidMicros,
      tradesCount: Number(r.tradesCount),
      closedPositionsCount: Number(r.closedPositionsCount),
      winsCount: Number(r.winsCount),
      sumClosedPnl: r.sumClosedPnlMicros,
      maxDdUsd: r.maxDdUsdMicros,
      maxDdRatio: r.maxDdRatioMicros,
      pnlPeak: r.pnlPeakMicros,
    },
    positions: new Map(),
    orders: new Map(),
    reservedCash: 0n,
    reservedShares: new Map(),
    pendingCommand: 0n,
    nextClientSeq: 1,
    createdAt: r.createdAt.getTime(),
    startedAt: ms(r.startedAt),
    lastActiveAt: ms(r.lastActiveAt),
    runtimeMs: Number(r.runtimeMs),
    runningSince: ms(r.runningSince),
    mode: r.mode as BotMode,
  };
}

/** `negRisk` / `tick` come from the market (the caller fills them in once the catalog has it). */
export function engineOrderOf(r: OrderRow, market: { negRisk: boolean; tick: TickSize } | undefined): EngineOrder {
  return {
    id: r.id,
    clientSeq: Number(r.clientSeq),
    botId: r.botId,
    accountId: r.accountId,
    marketId: r.marketId,
    tokenId: r.tokenId,
    outcome: r.outcome,
    side: r.side as Side,
    type: r.type as OrderKind,
    tif: r.timeInForce as OrderType,
    postOnly: r.postOnly,
    price: r.priceMicros,
    size: r.sizeMicros,
    amount: r.amountMicros,
    negRisk: market?.negRisk ?? false,
    tick: market?.tick ?? "0.01",
    // Not stored: after a restart a stopping bot cancels its loaded orders and places its closing SELLs again.
    closing: false,
    expiration: r.expiration === null ? 0 : Number(r.expiration),
    status: r.status as EngineOrderStatus,
    statusBeforeCancel: null,
    rejectReason: r.rejectReason,
    exchangeOrderId: r.exchangeOrderId,
    salt: r.salt === null ? null : Number(r.salt),
    signedTs: r.signedTimestampMs === null ? null : Number(r.signedTimestampMs),
    filled: r.filledMicros,
    // The booked value is not stored per order: the VWAP of the fills is `trades`' business.
    filledAmount: 0n,
    filledFees: 0n,
    venueMatched: r.filledMicros,
    delayed: false,
    cancelQueued: false,
    reservedCash: 0n,
    reservedShares: 0n,
    createdAt: r.createdAt.getTime(),
    submittedAt: ms(r.submittedAt),
    ackedAt: ms(r.ackedAt),
    closedAt: ms(r.closedAt),
    tDecisionNs: r.tDecisionNs ?? 0n,
    tSentNs: r.tSentNs,
    tAckNs: r.tAckNs,
  };
}

export function positionStateOf(r: PositionRow): PositionState {
  return {
    id: r.id,
    botId: r.botId,
    accountId: r.accountId,
    marketId: r.marketId,
    tokenId: r.tokenId,
    outcome: r.outcome,
    shares: r.sharesMicros,
    costBasis: r.costBasisMicros,
    realizedPnl: r.realizedPnlMicros,
    status: r.status as PositionState["status"],
    payout: r.payoutMicros,
    redeemStatus: r.redeemStatus as RedeemStatus,
    openedAt: r.openedAt.getTime(),
    closedAt: ms(r.closedAt),
    redemptionId: r.redemptionId,
    redeemedAt: ms(r.redeemedAt),
  };
}

export interface LoadedState {
  bots: BotState[];
  /** Non-final orders (the caller attaches them to their bots once markets are known). */
  orders: OrderRow[];
}

/** Every bot (live and paper), its open positions and its non-final orders. */
export async function loadTradingState(db: Db): Promise<LoadedState> {
  const [botRows, orderRows, positionRows] = await Promise.all([
    db.select().from(bots),
    db.select().from(orders).where(notInArray(orders.status, FINAL)),
    db.select().from(positions).where(eq(positions.status, "open")),
  ]);
  const byId = new Map(botRows.map((r) => [r.id, botStateOf(r)]));
  for (const r of botRows) {
    const from = r.promotedFrom ? byId.get(r.promotedFrom) : undefined;
    if (from) byId.get(r.id)!.promotedFrom = { id: from.id, name: from.name };
  }
  for (const p of positionRows) byId.get(p.botId)?.positions.set(p.tokenId, positionStateOf(p));
  const seq = await maxClientSeq(db, [...byId.keys()]);
  for (const [id, n] of seq) {
    const b = byId.get(id);
    if (b) b.nextClientSeq = n + 1;
  }
  return { bots: [...byId.values()], orders: orderRows };
}

export interface LoadedRedemptions {
  /** Resolved positions not yet redeemed (`pending` / `submitted` / `failed`). */
  positions: PositionState[];
  /** Batches still `submitted`. */
  redemptions: SubmittedRedemption[];
}

/** The redeem side of the restart: what `MarketLifecycle.recover` resumes (paper redeems go through the paper venue). */
export async function loadRedemptions(db: Db): Promise<LoadedRedemptions> {
  const [positionRows, redemptionRows] = await Promise.all([
    db
      .select()
      .from(positions)
      .where(
        and(eq(positions.status, "resolved"), inArray(positions.redeemStatus, ["pending", "submitted", "failed"])),
      ),
    db.select().from(redemptions).where(eq(redemptions.state, "submitted")),
  ]);
  return {
    positions: positionRows.map(positionStateOf),
    redemptions: redemptionRows.map((r) => ({
      id: r.id,
      accountId: r.accountId,
      relayerTxId: r.relayerTxId,
      attempts: r.attempts,
      createdAt: r.createdAt.getTime(),
    })),
  };
}

async function maxClientSeq(db: Db, botIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (botIds.length === 0) return out;
  const rows = await db
    .select({ botId: orders.botId, n: sql<string>`max(${orders.clientSeq})` })
    .from(orders)
    .where(inArray(orders.botId, botIds))
    .groupBy(orders.botId);
  for (const r of rows) out.set(r.botId, Number(r.n));
  return out;
}

export function tradeRecordOf(r: TradeRow & { botId: string }): TradeRecord {
  return {
    id: r.id,
    botId: r.botId,
    accountId: r.accountId,
    orderId: r.orderId,
    marketId: r.marketId,
    tokenId: r.tokenId,
    outcome: r.outcome,
    exchangeTradeId: r.exchangeTradeId,
    exchangeOrderId: r.exchangeOrderId,
    positionId: r.positionId,
    kind: r.kind as TradeRecord["kind"],
    side: r.side as TradeRecord["side"],
    liquidityRole: r.liquidityRole as TradeRecord["liquidityRole"],
    price: r.priceMicros,
    shares: r.sharesMicros,
    amount: r.amountMicros,
    fee: r.feeMicros,
    realizedPnl: r.realizedPnlMicros,
    settlementStatus: r.settlementStatus as TradeRecord["settlementStatus"],
    txHash: r.txHash,
    ts: r.ts.getTime(),
    redemptionId: r.redemptionId,
  };
}

/**
 * Where the reconciliation starts to look for missed trades: the account's last persisted fill minus `lookbackMs` (its
 * creation when it has none), or `notAfter` when that is earlier. Comes with every persisted fill since then (from a
 * little earlier: the venue filters by whole seconds).
 */
export async function fillsSince(
  db: Db,
  accountId: string,
  lookbackMs: number,
  notAfter = Infinity,
): Promise<{ afterMs: number; fills: StoredFill[] }> {
  const [last] = await db
    .select({ ts: max(trades.ts) })
    .from(trades)
    .where(and(eq(trades.accountId, accountId), eq(trades.kind, "fill")));
  let afterMs: number;
  if (last?.ts) afterMs = last.ts.getTime() - lookbackMs;
  else {
    const [a] = await db.select({ c: accounts.createdAt }).from(accounts).where(eq(accounts.id, accountId));
    afterMs = a?.c.getTime() ?? 0;
  }
  afterMs = Math.min(afterMs, notAfter);
  const rows = await db
    .select()
    .from(trades)
    .where(and(eq(trades.accountId, accountId), eq(trades.kind, "fill"), gte(trades.ts, new Date(afterMs - 60_000))));
  const fills: StoredFill[] = [];
  for (const r of rows) {
    if (!r.exchangeTradeId || !r.exchangeOrderId) continue;
    fills.push({
      tradeId: r.exchangeTradeId,
      exchangeOrderId: r.exchangeOrderId,
      rec: r.botId === null ? null : tradeRecordOf({ ...r, botId: r.botId }),
    });
  }
  return { afterMs, fills };
}

export async function positionsById(db: Db, ids: string[]): Promise<PositionState[]> {
  if (ids.length === 0) return [];
  return (await db.select().from(positions).where(inArray(positions.id, ids))).map(positionStateOf);
}

/**
 * Journal replay. A loaded non-final order whose row lacks the hash (or is still `pending_submit` /
 * `unknown`) gets the signed hash, salt and timestamp and the status `reconciling`; an entry without any `orders`
 * row is an orphan (by lower-case hash) the reconciliation asks the venue about.
 */
export async function replayJournal(
  db: Db,
  root: string,
  loaded: readonly EngineOrder[],
): Promise<Map<string, JournalEntry>> {
  const byId = new Map(loaded.map((o) => [o.id, o]));
  const rest = new Map<string, JournalEntry>();
  for await (const e of readJournal(root)) {
    const o = byId.get(e.clientOrderId);
    if (!o) {
      rest.set(e.clientOrderId, e);
      continue;
    }
    if (o.exchangeOrderId && o.status !== "pending_submit" && o.status !== "unknown") continue;
    const salt = Number((e.body as { order?: { salt?: unknown } }).order?.salt);
    o.exchangeOrderId = e.orderHash.toLowerCase();
    o.salt = Number.isSafeInteger(salt) ? salt : o.salt;
    o.signedTs = e.signedTs;
    o.submittedAt ??= e.signedTs;
    o.status = "reconciling";
  }
  const orphans = new Map<string, JournalEntry>();
  const ids = [...rest.keys()];
  for (let i = 0; i < ids.length; i += 1000) {
    const chunk = ids.slice(i, i + 1000);
    const known = new Set(
      (await db.select({ id: orders.id }).from(orders).where(inArray(orders.id, chunk))).map((r) => r.id),
    );
    for (const id of chunk) {
      const e = rest.get(id);
      if (e && !known.has(id)) orphans.set(e.orderHash.toLowerCase(), e);
    }
  }
  return orphans;
}
