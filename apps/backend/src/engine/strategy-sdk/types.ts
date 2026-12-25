/**
 * Strategy SDK: the only engine module a strategy may import (enforced by ESLint). Everything here is synchronous:
 * callbacks run on the engine thread, `place()` returns at once and the outcome arrives as an event.
 *
 * Money is bigint micro-units (`ONE = 1_000_000n` = $1 / 1 share / probability 1). External reference prices
 * (feeds) are bigint with 8 decimals (`REF_ONE`). Times are epoch milliseconds from the engine clock.
 */
import type { LogLevel, Price, RefPrice, Shares, StrategyManifest, Usd } from "@astra/shared";

export type { LogLevel, Price, RefPrice, Shares, StrategyManifest, Usd } from "@astra/shared";

export type Side = "BUY" | "SELL";
export type OrderKind = "LIMIT" | "MARKET";
export type TimeInForce = "GTC" | "GTD" | "FOK" | "FAK";

/* ---------------------------------------------------------------- definition */

export interface StrategyDefinition<P = Record<string, unknown>> {
  manifest: StrategyManifest;
  /**
   * One instance per start: also after a pause and after a platform restart. Nothing of the old instance survives, so
   * `onStart` rebuilds its state from `ctx.openOrders()` and `ctx.positions()`.
   */
  create(ctx: StrategyContext<P>): StrategyInstance;
}

export interface StrategyInstance {
  onStart?(): void;
  /** Book change of a token of the bot's markets (top of book + level access through `ev.book`). */
  onBook?(ev: BookEvent): void;
  /** `last_trade_price` of a token of the bot's markets. */
  onTrade?(ev: MarketTradeEvent): void;
  /** PolyBolt / Binance update of a feed the bot subscribed to (manifest `feeds`). */
  onFeed?(ev: FeedEvent): void;
  onOrderUpdate?(ev: OrderUpdate): void;
  onFill?(ev: FillEvent): void;
  /** A new market of a series (rollover) or a market became available. */
  onMarketOpen?(m: MarketInfo): void;
  /** Trading closed (endDate). */
  onMarketClosed?(m: MarketInfo): void;
  onMarketResolved?(m: MarketInfo): void;
  onDataStale?(ev: DataStaleEvent): void;
  onTimer?(id: string): void;
  /** Before pause / stop; the platform cancels the bot's orders itself. */
  onStop?(): void;
}

/* ---------------------------------------------------------------- context */

export interface StrategyContext<P = Record<string, unknown>> {
  readonly botId: string;
  /**
   * Parsed params (`parseStrategyParams`): `usd` / `price` / `number` → bigint micros, `percent` → ratio bigint
   * micros (`"0.3"` % → `3_000n`), `integer` / `duration` → number (duration in seconds), `boolean`, `enum` → string.
   */
  readonly params: P;
  /** Epoch ms of the engine clock (deterministic in replay). */
  now(): number;
  /** Seeded PRNG of this bot in [0, 1). Never for money. */
  random(): number;
  /** Current markets of the bot (for a series — the open market of the current window). */
  markets(): readonly MarketInfo[];
  book(tokenId: string): BookView | undefined;
  /** `source` is `"<source>/<channel>"`, e.g. `"polybolt/price.crypto"`, `"binance/bookTicker"`. */
  feed(source: string, symbol: string): FeedView | undefined;
  position(tokenId: string): PositionView | undefined;
  positions(): readonly PositionView[];
  openOrders(tokenId?: string): readonly OrderView[];
  /** Free cash = cash − reserves. */
  cash(): Usd;
  /** → clientOrderId, synchronously. A risk-gate rejection arrives as `onOrderUpdate(rejected)`. */
  place(intent: OrderIntent): string;
  cancel(clientOrderId: string): void;
  /** Only this bot's orders, by id. */
  cancelAll(tokenId?: string): void;
  /**
   * Pre-sign: signs the order ahead of time; `submit(handle)` sends it after the risk gate.
   * A handle lives at most 10 minutes (then `submit` signs again). Returns the handle id.
   */
  prepare(intent: OrderIntent): string;
  /** → clientOrderId, like `place`. An unknown / expired handle → `onOrderUpdate(rejected)`. */
  submit(handle: string): string;
  setTimer(id: string, delayMs: number): void;
  clearTimer(id: string): void;
  log(level: LogLevel, category: "STRATEGY" | "MARKET", message: string, context?: Record<string, unknown>): void;
}

export interface OrderIntent {
  tokenId: string;
  side: Side;
  type: OrderKind;
  /** LIMIT: GTC / GTD; MARKET: FOK / FAK. */
  tif: TimeInForce;
  /** LIMIT: the limit; MARKET: the worst acceptable price (required). Snapped to tick: BUY down, SELL up. */
  price: Price;
  /** LIMIT and MARKET SELL. */
  size?: Shares;
  /** MARKET BUY, before fee. */
  amount?: Usd;
  /** GTC / GTD only. */
  postOnly?: boolean;
  /** GTD, epoch ms. */
  expiresAt?: number;
}

/* ---------------------------------------------------------------- views */

export interface BookLevelView {
  readonly price: Price;
  readonly size: Shares;
}

export interface LastTradeView {
  readonly price: Price;
  readonly size: Shares;
  readonly side: Side;
  readonly ts: number;
}

/** Live view of a local order book; reading it is O(1) except `levels`. Do not keep references across events. */
export interface BookView {
  readonly tokenId: string;
  readonly bestBid: Price | null;
  readonly bestAsk: Price | null;
  /** (bid + ask) / 2 rounded half-even to micros; `null` when a side is empty. */
  readonly mid: Price | null;
  /** ask − bid; `null` when a side is empty. */
  readonly spread: Price | null;
  readonly lastTrade: LastTradeView | null;
  /** Epoch ms of the last change of the book. */
  readonly updatedAt: number;
  readonly tickSize: Price;
  readonly minOrderSize: Shares;
  /** Best first: bids descending (`BUY`), asks ascending (`SELL`); at most `n` levels. */
  levels(side: Side, n: number): readonly BookLevelView[];
}

export interface FeedView {
  /** `"<source>/<channel>"`. */
  readonly source: string;
  readonly symbol: string;
  readonly value: RefPrice;
  /** Source timestamp, epoch ms. */
  readonly ts: number;
  readonly receivedAt: number;
  readonly stale: boolean;
}

export interface MarketOutcomeInfo {
  readonly outcome: string;
  readonly tokenId: string;
}

export interface MarketInfo {
  /** conditionId. */
  readonly marketId: string;
  readonly title: string;
  readonly seriesId: string | null;
  readonly outcomes: readonly MarketOutcomeInfo[];
  readonly tickSize: Price;
  readonly minOrderSize: Shares;
  readonly negRisk: boolean;
  /** Epoch ms. */
  readonly startDate: number | null;
  readonly endDate: number;
  readonly status: "open" | "closed" | "resolved" | "canceled";
  readonly acceptingOrders: boolean;
  readonly winningOutcome: string | null;
}

export interface PositionView {
  readonly tokenId: string;
  readonly marketId: string;
  readonly outcome: string;
  readonly shares: Shares;
  /** Shares not locked by open SELL orders. */
  readonly freeShares: Shares;
  /** Includes buy fees. */
  readonly costBasis: Usd;
  /** costBasis / shares, half-even. */
  readonly avgPrice: Price;
  readonly realizedPnl: Usd;
}

/** API-level status: the internal pending / unknown states show as `open`. */
export type OrderViewStatus = "open" | "partially_filled";

export interface OrderView {
  readonly clientOrderId: string;
  readonly tokenId: string;
  readonly side: Side;
  readonly type: OrderKind;
  readonly tif: TimeInForce;
  readonly price: Price;
  /** Shares (for MARKET BUY: 0 until fills; see `amount`). */
  readonly size: Shares;
  readonly amount: Usd | null;
  readonly filled: Shares;
  readonly postOnly: boolean;
  readonly status: OrderViewStatus;
  readonly createdAt: number;
}

/* ---------------------------------------------------------------- events */

/** Reused object: valid only during the callback. */
export interface BookEvent {
  readonly tokenId: string;
  readonly marketId: string;
  readonly book: BookView;
}

export interface MarketTradeEvent {
  readonly tokenId: string;
  readonly marketId: string;
  readonly price: Price;
  readonly size: Shares;
  readonly side: Side;
  readonly ts: number;
}

export interface FeedEvent {
  readonly source: string;
  readonly symbol: string;
  readonly value: RefPrice;
  readonly ts: number;
  readonly receivedAt: number;
}

export type OrderUpdateStatus = "accepted" | "rejected" | "partially_filled" | "filled" | "cancelled";

export interface OrderUpdate {
  readonly clientOrderId: string;
  readonly tokenId: string;
  readonly side: Side;
  readonly status: OrderUpdateStatus;
  /** For `rejected` (risk gate or venue text) and `cancelled` (e.g. FOK/FAK kill). */
  readonly reason?: string;
  readonly filled: Shares;
  /** LIMIT: size − filled; MARKET: 0. */
  readonly remaining: Shares;
}

export interface FillEvent {
  readonly clientOrderId: string;
  readonly tokenId: string;
  readonly marketId: string;
  readonly side: Side;
  readonly price: Price;
  readonly shares: Shares;
  /** USD notional of the fill (BUY cost / SELL proceeds, before fee). */
  readonly amount: Usd;
  readonly fee: Usd;
  readonly role: "maker" | "taker";
  readonly ts: number;
}

export interface DataStaleEvent {
  /** `"market"` or a feed source (`"polybolt/price.crypto"`, …). */
  readonly source: string;
  /** tokenId or feed symbol. */
  readonly key: string;
  readonly stale: boolean;
}
