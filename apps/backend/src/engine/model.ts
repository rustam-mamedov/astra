/**
 * In-memory trading state of the engine. Plain mutable records owned by the engine thread; the
 * pure functions of `accounting/` and `risk/` read and mutate them in place. Money / sizes / prices are bigint
 * micros; times are epoch ms; latency stamps are monotonic ns.
 */
import type { AccountKind, BotMode, BotRisk, BotStatus, StatusReason } from "@astra/shared";
import type { FeeSchedule, OrderType, Side, TickSize } from "../venues/types.js";

export type { FeeSchedule, OrderType, Side, TickSize } from "../venues/types.js";

/* ---------------------------------------------------------------- markets */

export type MarketStatus = "open" | "closed" | "resolved" | "canceled";

export interface MarketToken {
  outcome: string;
  tokenId: string;
}

export type TakerDelayMode = "sync" | "async";

/** A market the engine knows (catalog row + live venue fields). */
export interface MarketRuntime {
  /** conditionId. */
  id: string;
  seriesId: string | null;
  /** Gamma's market slug (in memory: absent for a market restored from its row until the next Gamma refresh). */
  slug?: string;
  /** The series slug (Gamma's, or the catalog's series cache); in memory like `slug`. */
  seriesSlug?: string | null;
  eventSlug: string | null;
  title: string;
  category: string;
  /** Gamma order: index 0 = Yes / Up. */
  tokens: MarketToken[];
  negRisk: boolean;
  tick: TickSize;
  /** `tick` in micros. */
  tickSize: bigint;
  /** In shares, micros. */
  minOrderSize: bigint;
  feesEnabled: boolean;
  feeSchedule: FeeSchedule | null;
  /** `sync` = itode (ms = `D_itode`), `async` = sports `sd` (ms = its delay); absent / null = none. */
  takerDelayMode?: TakerDelayMode | null;
  takerDelayMs: number;
  startDate: number | null;
  endDate: number;
  status: MarketStatus;
  acceptingOrders: boolean;
  winningOutcome: string | null;
}

/* ---------------------------------------------------------------- orders */

/**
 * `pending_submit` / `pending_cancel` / `unknown` / `reconciling` show as `open` in the API and keep the bot's
 * reserve. `pending_cancel` is never persisted (the row keeps its last venue status).
 */
export type EngineOrderStatus =
  | "pending_submit"
  | "open"
  | "partially_filled"
  | "pending_cancel"
  | "unknown"
  | "reconciling"
  | "filled"
  | "cancelled"
  | "rejected";

export const FINAL_ORDER_STATUSES: ReadonlySet<EngineOrderStatus> = new Set(["filled", "cancelled", "rejected"]);

export type OrderKind = "LIMIT" | "MARKET";

export interface EngineOrder {
  /** clientOrderId (uuidv7) = `orders.id`. */
  id: string;
  /** Per-bot sequence, `orders.client_seq`. */
  clientSeq: number;
  botId: string;
  accountId: string;
  marketId: string;
  tokenId: string;
  outcome: string;
  side: Side;
  type: OrderKind;
  tif: OrderType;
  postOnly: boolean;
  /** LIMIT: limit price; MARKET: worst acceptable price. On the tick grid. */
  price: bigint;
  /** Shares: LIMIT and MARKET SELL; MARKET BUY: 0 (sized by `amount`). */
  size: bigint;
  /** MARKET BUY amount before fee; `null` otherwise. */
  amount: bigint | null;
  negRisk: boolean;
  tick: TickSize;
  /** A closing SELL of the platform: close position, stop & close, kill switch. */
  closing: boolean;
  /** GTD: unix seconds (`ceil(expiresAt / 1000) + 60`: the venue expires an order a minute early); 0 = none. */
  expiration: number;

  status: EngineOrderStatus;
  /** Status to restore when a cancel is refused (`pending_cancel` → previous). */
  statusBeforeCancel: EngineOrderStatus | null;
  rejectReason: string | null;
  exchangeOrderId: string | null;
  salt: number | null;
  signedTs: number | null;

  /** Shares booked into accounting (Σ booked fills). */
  filled: bigint;
  /** USD of booked fills (Σ amount), for the MARKET VWAP. */
  filledAmount: bigint;
  /** Σ fees of booked fills. */
  filledFees: bigint;
  /** Shares the venue reported matched (HTTP `takingAmount`/`makingAmount`, WS `size_matched`); ≥ `filled` when unbooked. */
  venueMatched: bigint;
  /** Venue said `delayed`: cancels are queued until it leaves the delay. */
  delayed: boolean;
  /** A cancel waits for the ack of this order or for the delay to end. */
  cancelQueued: boolean;

  /** Cash currently reserved by this order (BUY), included in the bot's `reservedCash`. */
  reservedCash: bigint;
  /** Shares currently reserved by this order (SELL), included in the bot's `reservedShares`. */
  reservedShares: bigint;

  createdAt: number;
  submittedAt: number | null;
  ackedAt: number | null;
  closedAt: number | null;
  tDecisionNs: bigint;
  tSentNs: bigint | null;
  tAckNs: bigint | null;
}

/* ---------------------------------------------------------------- positions */

export type PositionStatus = "open" | "closed" | "resolved";
export type RedeemStatus = "none" | "pending" | "submitted" | "redeemed" | "failed";

export interface PositionState {
  id: string;
  botId: string;
  accountId: string;
  marketId: string;
  tokenId: string;
  outcome: string;
  shares: bigint;
  /** Includes buy fees. */
  costBasis: bigint;
  /** Lifetime realized PnL of the position (partial sells + resolution). */
  realizedPnl: bigint;
  status: PositionStatus;
  payout: bigint | null;
  redeemStatus: RedeemStatus;
  openedAt: number;
  closedAt: number | null;
  /** The redemption batch the position was submitted in. */
  redemptionId?: string | null;
  redeemedAt?: number | null;
}

/* ---------------------------------------------------------------- bots */

/** Money aggregates of a bot = the accounting columns of `bots`. */
export interface BotAccounting {
  cash: bigint;
  capital: bigint;
  peakCapital: bigint;
  realizedPnl: bigint;
  pendingRedemption: bigint;
  feesPaid: bigint;
  tradesCount: number;
  closedPositionsCount: number;
  winsCount: number;
  sumClosedPnl: bigint;
  /** Max drawdown in USD and as a ratio of the pnl peak base, incremental. */
  maxDdUsd: bigint;
  maxDdRatio: bigint;
  pnlPeak: bigint;
}

export const emptyAccounting = (): BotAccounting => ({
  cash: 0n,
  capital: 0n,
  peakCapital: 0n,
  realizedPnl: 0n,
  pendingRedemption: 0n,
  feesPaid: 0n,
  tradesCount: 0,
  closedPositionsCount: 0,
  winsCount: 0,
  sumClosedPnl: 0n,
  maxDdUsd: 0n,
  maxDdRatio: 0n,
  pnlPeak: 0n,
});

/** Live metrics derived from the aggregates + marks. */
export interface BotLiveMetrics {
  positionsValue: bigint;
  /** Σ cost basis of open positions. */
  openCostBasis: bigint;
  unrealizedPnl: bigint;
  equity: bigint;
  totalPnl: bigint;
  /** ratio micros: totalPnl / peakCapital; 0 when peakCapital is 0. */
  roi: bigint;
}

export interface BotState {
  id: string;
  name: string;
  accountId: string;
  strategyId: string;
  strategyVersion: string;
  status: BotStatus;
  statusReason: StatusReason | null;
  errorMessage: string | null;
  archived: boolean;
  /** Raw params as stored (`Dec` strings / numbers / booleans / enum strings). */
  params: Record<string, unknown>;
  risk: BotRisk;
  /** Market ids (conditionIds) or series ids chosen by the user. */
  marketSelection: string[];
  /** Blocks strategy intents; set synchronously on pause / stop / error / stop-loss / kill switch. */
  halted: boolean;
  acct: BotAccounting;
  /** Open positions by tokenId. */
  positions: Map<string, PositionState>;
  /** Non-final orders by clientOrderId. */
  orders: Map<string, EngineOrder>;
  /** Σ `reservedCash` of the orders. */
  reservedCash: bigint;
  /** Σ `reservedShares` of SELL orders by tokenId. */
  reservedShares: Map<string, bigint>;
  /** Top-ups applied in memory but not yet committed. */
  pendingCommand: bigint;
  nextClientSeq: number;
  createdAt: number;
  startedAt: number | null;
  lastActiveAt: number | null;
  runtimeMs: number;
  runningSince: number | null;
  /** The kind of the bot's account, fixed at creation (absent = `live`). */
  mode?: BotMode;
  /** "Promote to live": the paper bot this one was cloned from. */
  promotedFrom?: { id: string; name: string } | null;
}

/* ---------------------------------------------------------------- accounts */

export type AccountStatus = "connected" | "error" | "balance_mismatch" | "approvals_required";

/** What the trading core needs to know about an account (fed by `AccountService`). */
export interface AccountRuntime {
  id: string;
  status: AccountStatus;
  /** Account error text (geoblock, close-only, auth); `null` when none. */
  error: string | null;
  closedOnly: boolean;
  /** `real_cash_effective`: venue cash corrected by unsettled fills. */
  realCashEffective: bigint;
  apiKey: string;
  /** The account's wallet, lower-case (`""` until opened). */
  wallet: string;
  /** A `paper` account trades on the paper venue (the host geoblock does not apply). */
  kind: AccountKind;
  /** The paper venue restarts — new orders get a transient reject, cancels wait. */
  suspended: boolean;
}
