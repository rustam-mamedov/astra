/**
 * DB rows → shared entities: money `*_micros` (bigint) → `Dec` strings via `toDec`, timestamps →
 * ISO strings. Derived metrics use exact bigint arithmetic.
 */
import {
  ONE,
  divRound,
  notional,
  parseDec,
  ratio,
  toDec,
  tryParseDec,
  type Account,
  type ActivityItem,
  type Bot,
  type BotLog,
  type BotMetrics,
  type BotRisk,
  type BudgetLedgerEntry,
  type EquityPoint,
  type LiveAccount,
  type Market,
  type Notification,
  type Order,
  type OrderStatus,
  type Position,
  type SystemState,
  type Trade,
} from "@astra/shared";
import { iso, isoOpt } from "../../common/time.js";
import type * as s from "../../db/schema.js";
import type * as p from "../../db/schema-partitioned.js";

type AccountRow = typeof s.accounts.$inferSelect;
type PaperWalletRow = typeof s.paperWallets.$inferSelect;
type BotRow = typeof s.bots.$inferSelect;
type MarketRow = typeof s.markets.$inferSelect;
type OrderRow = typeof s.orders.$inferSelect;
type PositionRow = typeof s.positions.$inferSelect;
type TradeRow = typeof s.trades.$inferSelect;
type LedgerRow = typeof s.budgetLedger.$inferSelect;
type NotificationRow = typeof s.notifications.$inferSelect;
type SystemStateRow = typeof s.systemState.$inferSelect;
type SettingsRow = typeof s.settings.$inferSelect;
type EquityRow = typeof p.equityPoints.$inferSelect;
type LogRow = typeof p.botLogs.$inferSelect;
type ActivityRow = typeof p.activity.$inferSelect;

const opt = <T>(v: T | null | undefined): T | undefined => (v === null ? undefined : v);
const decOpt = (v: bigint | null | undefined) => (v === null || v === undefined ? undefined : toDec(v));

/** Mark price of an outcome from `markets.last_prices` (`Dec` strings); `null` when unknown. */
export function markOf(market: Pick<MarketRow, "lastPrices"> | undefined, outcome: string): bigint | null {
  const raw = market?.lastPrices?.[outcome];
  return raw === undefined ? null : tryParseDec(raw);
}

/* ---------------------------------------------------------------- accounts */

export interface AccountAggregates {
  /** Σ amount of BUY fills in `matched` / `mined` (not yet reflected on-chain). */
  unsettledBuy: bigint;
  /** Σ amount of SELL fills in `matched` / `mined`. */
  unsettledSell: bigint;
  /** Σ cash of the account's non-archived bots. */
  botsCash: bigint;
}

/** Virtual deposit totals of a paper account (`paper_wallets`). */
export type PaperTotals = Pick<PaperWalletRow, "depositedMicros" | "withdrawnMicros">;

/**
 * Money comes from the `accounts` row and the aggregates for both kinds (the engine keeps `real_cash_micros` of a
 * paper account equal to its virtual cash). A paper account never exposes its wallet, signer, credentials or
 * approvals; `paper` (its wallet totals) is absent only while the wallet row is not written yet.
 */
export function toAccount(r: AccountRow, agg: AccountAggregates, paper?: PaperTotals): Account {
  const effective = r.realCashMicros - agg.unsettledBuy + agg.unsettledSell;
  const base = {
    id: r.id,
    name: r.name,
    platform: r.platform as Account["platform"],
    status: r.status as Account["status"],
    realCash: toDec(r.realCashMicros),
    positionsValue: toDec(r.positionsValueMicros),
    realCashEffective: toDec(effective),
    unallocated: toDec(effective - agg.botsCash),
    lastSyncedAt: iso(r.lastSyncedAt),
    createdAt: iso(r.createdAt),
  };
  const a: Account =
    r.kind === "paper"
      ? {
          ...base,
          kind: "paper",
          deposited: toDec(paper?.depositedMicros ?? 0n),
          withdrawn: toDec(paper?.withdrawnMicros ?? 0n),
        }
      : {
          ...base,
          kind: "live",
          walletAddress: r.walletAddress,
          walletType: r.walletType as LiveAccount["walletType"],
          signerAddress: r.signerAddress,
          credentialsMasked: r.secretsMask,
          approvalsOk: r.approvalsOk,
        };
  if (r.statusMessage) a.statusMessage = r.statusMessage;
  if (r.deletedAt) a.deleted = true;
  return a;
}

/* ---------------------------------------------------------------- markets */

/**
 * `live`: fresh engine marks by tokenId (`astra:live:prices`), preferred over `markets.last_prices`. `itodeMs`: the
 * engine's current `itode` delay (`astra:engine:paper`), preferred over the one stored with a `sync` market.
 */
export function toMarket(r: MarketRow, live?: ReadonlyMap<string, bigint>, itodeMs?: number): Market {
  const prices: Record<string, string> = {};
  for (const [k, v] of Object.entries(r.lastPrices ?? {})) if (tryParseDec(v) !== null) prices[k] = toDec(parseDec(v));
  if (live) {
    for (const [outcome, tokenId] of Object.entries(r.tokenIds ?? {})) {
      const mark = live.get(tokenId);
      if (mark !== undefined) prices[outcome] = toDec(mark);
    }
  }
  const m: Market = {
    id: r.id,
    title: r.title,
    category: r.category,
    outcomes: r.outcomes,
    prices,
    endDate: iso(r.endDate),
    status: r.status as Market["status"],
    tickSize: toDec(r.tickSizeMicros),
    minOrderSize: toDec(r.minOrderSizeMicros),
  };
  if (r.seriesId) m.seriesId = r.seriesId;
  if (r.eventSlug) m.eventSlug = r.eventSlug;
  if (r.winningOutcome) m.winningOutcome = r.winningOutcome;
  if (r.liquidityMicros !== null) m.liquidity = toDec(r.liquidityMicros);
  if (r.volume24hMicros !== null) m.volume24h = toDec(r.volume24hMicros);
  const delay = takerDelayOfRow(r, itodeMs);
  if (delay !== undefined) m.takerDelayMs = delay;
  return m;
}

/** `Market.takerDelayMs`: `sync` (itode) → the current itode delay, `async` (sports) → the stored hold. */
export function takerDelayOfRow(
  r: Pick<MarketRow, "takerDelayMode" | "takerDelayMs">,
  itodeMs?: number,
): number | undefined {
  const ms =
    r.takerDelayMode === "sync" ? (itodeMs ?? r.takerDelayMs) : r.takerDelayMode === "async" ? r.takerDelayMs : null;
  return typeof ms === "number" && Number.isInteger(ms) && ms > 0 ? ms : undefined;
}

/* ---------------------------------------------------------------- bots */

/** Per-bot inputs of the metrics that are not columns of `bots`. */
export interface BotDerived {
  openPositions: Pick<PositionRow, "sharesMicros" | "costBasisMicros" | "outcome" | "marketId">[];
  markets: Map<string, Pick<MarketRow, "lastPrices" | "status">>;
  /** Cash reserved by open BUY orders. */
  reserved: bigint;
  openOrders: number;
  /** `total_pnl` of the last equity point ≤ local midnight; `null` → base 0 (created today / no history). */
  pnlDayBase: bigint | null;
}

/**
 * `BotMetrics` from the persisted aggregates. While the engine runs, its live snapshot
 * (`astra:live:bot:<id>`, bus/live.ts) replaces this; the formulas are the same.
 */
export function computeMetrics(b: BotRow, d: BotDerived): BotMetrics {
  let positionsValue = 0n;
  let costBasis = 0n;
  let awaitingResolution = 0;
  for (const pos of d.openPositions) {
    const market = d.markets.get(pos.marketId);
    const mark = markOf(market, pos.outcome);
    // Unknown mark → value at cost (unrealized 0) rather than inventing a price.
    positionsValue += mark === null ? pos.costBasisMicros : notional(pos.sharesMicros, mark, "floor");
    costBasis += pos.costBasisMicros;
    if (market?.status === "closed") awaitingResolution++;
  }
  const equity = b.cashMicros + positionsValue + b.pendingRedemptionMicros;
  const totalPnl = equity - b.capitalMicros;
  const closed = b.closedPositionsCount;
  return {
    capital: toDec(b.capitalMicros),
    peakCapital: toDec(b.peakCapitalMicros),
    cash: toDec(b.cashMicros),
    reserved: toDec(d.reserved),
    freeCash: toDec(b.cashMicros - d.reserved),
    pendingRedemption: toDec(b.pendingRedemptionMicros),
    positionsValue: toDec(positionsValue),
    equity: toDec(equity),
    realizedPnl: toDec(b.realizedPnlMicros),
    unrealizedPnl: toDec(positionsValue - costBasis),
    totalPnl: toDec(totalPnl),
    roi: toDec(ratio(totalPnl, b.peakCapitalMicros)),
    maxDrawdownUsd: toDec(b.maxDdUsdMicros),
    maxDrawdownPct: toDec(b.maxDdRatioMicros),
    winRate: toDec(ratio(b.winsCount, closed)),
    tradesCount: Number(b.tradesCount),
    closedPositionsCount: Number(closed),
    avgTradePnl: toDec(closed === 0n ? 0n : divRound(b.sumClosedPnlMicros, closed, "halfEven")),
    feesPaid: toDec(b.feesPaidMicros),
    pnlToday: toDec(totalPnl - (d.pnlDayBase ?? 0n)),
    openPositions: d.openPositions.length,
    awaitingResolution,
    openOrders: d.openOrders,
  };
}

/** `promotedFrom`: the paper bot `b.promoted_from` points at, with its name. */
export function toBot(b: BotRow, d: BotDerived, now: Date = new Date(), promotedFrom?: Bot["promotedFrom"]): Bot {
  const runningMs = b.runningSince ? Math.max(0, now.getTime() - b.runningSince.getTime()) : 0;
  const bot: Bot = {
    id: b.id,
    name: b.name,
    accountId: b.accountId,
    strategyId: b.strategyId,
    strategyVersion: b.strategyVersion,
    mode: b.mode as Bot["mode"],
    marketIds: b.marketSelection,
    params: b.params,
    risk: b.risk as BotRisk,
    status: b.status as Bot["status"],
    archived: b.archived,
    metrics: computeMetrics(b, d),
    createdAt: iso(b.createdAt),
    runtimeSec: Math.floor((Number(b.runtimeMs) + runningMs) / 1000),
  };
  if (b.statusReason) bot.statusReason = b.statusReason as Bot["statusReason"] & string;
  if (b.errorMessage) bot.errorMessage = b.errorMessage;
  if (b.startedAt) bot.startedAt = iso(b.startedAt);
  if (b.lastActiveAt) bot.lastActiveAt = iso(b.lastActiveAt);
  if (promotedFrom) bot.promotedFrom = promotedFrom;
  return bot;
}

/* ---------------------------------------------------------------- trading */

/** Internal order states (`pending_submit`, `unknown`, `reconciling`) are shown as `open`. */
export function publicOrderStatus(status: string): OrderStatus {
  switch (status) {
    case "partially_filled":
    case "filled":
    case "cancelled":
    case "rejected":
      return status;
    default:
      return "open";
  }
}

/** Open (working) statuses, including the internal in-flight ones. */
export const OPEN_ORDER_STATUSES = ["open", "partially_filled", "pending_submit", "unknown", "reconciling"] as const;

/** Cash reserved by an open BUY order: the unfilled notional (MARKET BUY: its USD amount). */
export function reservedOf(
  o: Pick<OrderRow, "side" | "type" | "priceMicros" | "sizeMicros" | "filledMicros" | "amountMicros">,
): bigint {
  if (o.side !== "BUY") return 0n;
  if (o.type === "MARKET" && o.amountMicros !== null) {
    return o.filledMicros > 0n ? 0n : o.amountMicros;
  }
  const rest = o.sizeMicros - o.filledMicros;
  return rest > 0n ? notional(rest, o.priceMicros, "ceil") : 0n;
}

export function toOrder(r: OrderRow): Order {
  const o: Order = {
    id: r.id,
    botId: r.botId,
    marketId: r.marketId,
    outcome: r.outcome,
    side: r.side as Order["side"],
    type: r.type as Order["type"],
    timeInForce: r.timeInForce as Order["timeInForce"],
    price: toDec(r.priceMicros),
    size: toDec(r.sizeMicros),
    filled: toDec(r.filledMicros),
    status: publicOrderStatus(r.status),
    createdAt: iso(r.createdAt),
  };
  const amount = decOpt(r.amountMicros);
  if (amount !== undefined) o.amount = amount;
  if (r.rejectReason) o.rejectReason = r.rejectReason;
  return o;
}

/** `liveMark`: the engine's fresh mark of the token (`astra:live:prices`), preferred over `markets.last_prices`. */
export function toPosition(
  r: PositionRow,
  market: Pick<MarketRow, "lastPrices"> | undefined,
  liveMark?: bigint,
): Position {
  const avg = r.sharesMicros > 0n ? divRound(r.costBasisMicros * ONE, r.sharesMicros, "halfEven") : 0n;
  const mark = liveMark ?? markOf(market, r.outcome) ?? avg;
  const open = r.status === "open";
  const value = open ? notional(r.sharesMicros, mark, "floor") : 0n;
  const pos: Position = {
    id: r.id,
    accountId: r.accountId,
    botId: r.botId,
    marketId: r.marketId,
    outcome: r.outcome,
    shares: toDec(r.sharesMicros),
    avgPrice: toDec(avg),
    costBasis: toDec(r.costBasisMicros),
    currentPrice: toDec(mark),
    status: r.status as Position["status"],
    realizedPnl: toDec(r.realizedPnlMicros),
    unrealizedPnl: toDec(open ? value - r.costBasisMicros : 0n),
    openedAt: iso(r.openedAt),
  };
  const closedAt = isoOpt(r.closedAt);
  if (closedAt) pos.closedAt = closedAt;
  return pos;
}

export function toTrade(r: TradeRow): Trade {
  const t: Trade = {
    id: r.id,
    botId: r.botId ?? "",
    marketId: r.marketId,
    outcome: r.outcome,
    kind: r.kind as Trade["kind"],
    price: toDec(r.priceMicros),
    shares: toDec(r.sharesMicros),
    amount: toDec(r.amountMicros),
    fee: toDec(r.feeMicros),
    ts: iso(r.ts),
  };
  if (r.orderId) t.orderId = r.orderId;
  if (r.side) t.side = r.side as Trade["side"] & string;
  const pnl = decOpt(r.realizedPnlMicros);
  if (pnl !== undefined) t.realizedPnl = pnl;
  return t;
}

export const toLedgerEntry = (r: LedgerRow): BudgetLedgerEntry => ({
  id: r.id,
  botId: r.botId,
  type: r.type as BudgetLedgerEntry["type"],
  amount: toDec(r.amountMicros),
  capitalAfter: toDec(r.capitalAfterMicros),
  ts: iso(r.ts),
});

export const toEquityPoint = (r: Pick<EquityRow, "botId" | "ts" | "equityMicros" | "capitalMicros">): EquityPoint => ({
  botId: r.botId,
  ts: iso(r.ts),
  equity: toDec(r.equityMicros),
  capital: toDec(r.capitalMicros),
});

export function toBotLog(r: LogRow): BotLog {
  const l: BotLog = {
    id: r.id,
    botId: r.botId,
    ts: iso(r.ts),
    level: r.level as BotLog["level"],
    category: r.category as BotLog["category"],
    message: r.message,
  };
  if (r.context) l.context = r.context;
  if (r.event) l.event = r.event as BotLog["event"] & string;
  return l;
}

/** `mode`: of the item's bot (the activity table has no mode column). */
export const toActivity = (r: ActivityRow, mode: NonNullable<ActivityItem["mode"]>): ActivityItem => ({
  id: r.id,
  ts: iso(r.ts),
  botId: r.botId,
  kind: r.kind as ActivityItem["kind"],
  message: r.message,
  mode,
});

export function toNotification(r: NotificationRow): Notification {
  const n: Notification = {
    id: r.id,
    ts: iso(r.ts),
    severity: r.severity as Notification["severity"],
    title: r.title,
    message: r.message,
    read: r.readAt !== null,
  };
  const link = opt(r.link);
  if (link) n.link = link;
  return n;
}

export function toSystemState(st: SystemStateRow | undefined, settings: SettingsRow | undefined): SystemState {
  return {
    killSwitch: st?.killSwitchActivatedAt
      ? { activatedAt: iso(st.killSwitchActivatedAt), closePositions: st.killSwitchClosePositions ?? false }
      : null,
    defaultRisk: (settings?.defaultRisk ?? {}) as BotRisk,
    timezone: settings?.timezone ?? "UTC",
  };
}
