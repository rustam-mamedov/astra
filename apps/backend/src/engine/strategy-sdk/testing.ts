/**
 * Deterministic fake `StrategyContext` for strategy unit tests. Tests only: production code
 * never imports this module (ESLint).
 *
 * - The clock starts at `now` and moves only through `advance(ms)`, which fires due timers in time order.
 * - Books, feeds, markets, positions and open orders are scripted; `place` / `cancel` / timers / logs are captured.
 * - A mini risk gate rejects what the platform would reject (below min size, MARKET BUY < $1, SELL over free
 *   shares, BUY over free cash, closed market); the rejection arrives as `onOrderUpdate(rejected)` like in the engine.
 * - Events the strategy causes itself (`cancelled` after `cancel`, a gate rejection) are delivered after the
 *   current callback returns, never re-entrantly.
 * - `fill` updates position and cash first, then emits `onFill` and `onOrderUpdate` (fees are zero).
 */
import {
  ONE,
  defaultParams,
  divRound,
  mulDiv,
  notional,
  parseDec,
  price,
  shares,
  usd,
  type LogLevel,
  type Price,
  type Shares,
  type Usd,
} from "@astra/shared";
import { parseStrategyParams } from "./params.js";
import type {
  BookView,
  DataStaleEvent,
  FeedView,
  FillEvent,
  MarketInfo,
  OrderIntent,
  OrderUpdate,
  OrderUpdateStatus,
  OrderView,
  PositionView,
  Side,
  StrategyContext,
  StrategyDefinition,
  StrategyInstance,
} from "./types.js";

/** 2026-01-01T00:00:00Z. */
export const HARNESS_EPOCH = Date.UTC(2026, 0, 1);

/** `"0.55"` → micros; bigints pass through. Test sugar only. */
export type Num = bigint | string;
const n = (v: Num): bigint => (typeof v === "bigint" ? v : parseDec(v));

/* ---------------------------------------------------------------- fixtures */

export interface MarketSpec {
  marketId: string;
  title?: string;
  seriesId?: string | null;
  /** Outcome names; token ids are `<marketId>:<outcome>` unless `tokenIds` is given. */
  outcomes?: readonly string[];
  tokenIds?: readonly string[];
  tickSize?: Num;
  minOrderSize?: Num;
  startDate?: number | null;
  endDate: number;
  status?: MarketInfo["status"];
  acceptingOrders?: boolean;
}

export function makeMarket(spec: MarketSpec): MarketInfo {
  const outcomes = spec.outcomes ?? ["Yes", "No"];
  return {
    marketId: spec.marketId,
    title: spec.title ?? spec.marketId,
    seriesId: spec.seriesId ?? null,
    outcomes: outcomes.map((outcome, i) => ({
      outcome,
      tokenId: spec.tokenIds?.[i] ?? `${spec.marketId}:${outcome}`,
    })),
    tickSize: price(n(spec.tickSize ?? "0.01")),
    minOrderSize: shares(n(spec.minOrderSize ?? "5")),
    negRisk: false,
    startDate: spec.startDate ?? null,
    endDate: spec.endDate,
    status: spec.status ?? "open",
    acceptingOrders: spec.acceptingOrders ?? true,
    winningOutcome: null,
  };
}

export interface BookSpec {
  bid?: Num | null;
  ask?: Num | null;
  /** Size of the best level on each side (default 1000 shares). */
  bidSize?: Num;
  askSize?: Num;
  /** Extra levels below the best one, best first. */
  bids?: readonly [Num, Num][];
  asks?: readonly [Num, Num][];
  /** Defaults to the market's tick / min size. */
  tickSize?: Num;
  minOrderSize?: Num;
}

/* ---------------------------------------------------------------- captured records */

export interface PlacedOrder {
  clientOrderId: string;
  intent: OrderIntent;
  at: number;
  /** Set when the mini gate rejected it. */
  rejectedWith?: string;
}

export interface LogRecord {
  level: LogLevel;
  category: "STRATEGY" | "MARKET";
  message: string;
  context?: Record<string, unknown>;
  at: number;
}

interface OrderState {
  clientOrderId: string;
  intent: OrderIntent;
  marketId: string;
  outcome: string;
  size: bigint;
  filled: bigint;
  /** USD spent (BUY) / received (SELL) so far. */
  spent: bigint;
  createdAt: number;
  cancelRequested: boolean;
}

interface PositionState {
  tokenId: string;
  marketId: string;
  outcome: string;
  shares: bigint;
  costBasis: bigint;
  realizedPnl: bigint;
}

interface BookState {
  bids: [bigint, bigint][];
  asks: [bigint, bigint][];
  tickSize: bigint;
  minOrderSize: bigint;
  updatedAt: number;
  lastTrade: BookView["lastTrade"];
}

/** mulberry32. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface HarnessOptions {
  /** Raw params (API form, e.g. `{ orderSizeUsd: "5" }`) merged over the manifest defaults and parsed. */
  params?: Record<string, unknown>;
  markets?: readonly MarketInfo[];
  /** Free cash, USD (default `"1000"`). */
  cash?: Num;
  now?: number;
  seed?: number;
  botId?: string;
}

/* ---------------------------------------------------------------- harness */

export class StrategyHarness<P = Record<string, unknown>> {
  readonly ctx: StrategyContext<P>;
  readonly instance: StrategyInstance;
  readonly params: P;

  /** Every `place` / `submit` in order, including gate rejections. */
  readonly placed: PlacedOrder[] = [];
  /** Every `cancel` (and each order of `cancelAll`) in order. */
  readonly cancels: string[] = [];
  readonly logs: LogRecord[] = [];
  /** Every `setTimer` call. */
  readonly timerCalls: { id: string; delayMs: number; at: number }[] = [];

  private time: number;
  private cashFree: bigint;
  private seq = 0;
  private timerSeq = 0;
  private readonly marketMap = new Map<string, MarketInfo>();
  private readonly books = new Map<string, BookState>();
  private readonly feeds = new Map<string, FeedView>();
  private readonly positionMap = new Map<string, PositionState>();
  private readonly orders = new Map<string, OrderState>();
  /** Orders that ended by a fill or a kill, for `lateFill`. */
  private readonly ended = new Map<string, OrderState>();
  private readonly timers = new Map<string, { due: number; seq: number }>();
  private readonly handles = new Map<string, OrderIntent>();
  private readonly queue: (() => void)[] = [];
  private depth = 0;

  constructor(definition: StrategyDefinition<P>, opts: HarnessOptions = {}) {
    this.time = opts.now ?? HARNESS_EPOCH;
    this.cashFree = n(opts.cash ?? "1000");
    for (const m of opts.markets ?? []) this.marketMap.set(m.marketId, m);
    this.params = parseStrategyParams<P>(definition.manifest, {
      ...defaultParams(definition.manifest.params),
      ...opts.params,
    });
    const random = prng(opts.seed ?? 1);
    this.ctx = {
      botId: opts.botId ?? "bot-test",
      params: this.params,
      now: () => this.time,
      random,
      markets: () => [...this.marketMap.values()].filter((m) => m.status === "open"),
      book: (tokenId) => this.bookView(tokenId),
      feed: (source, symbol) => this.feeds.get(`${source}|${symbol}`),
      position: (tokenId) => this.positionView(tokenId),
      positions: () =>
        [...this.positionMap.keys()].map((t) => this.positionView(t)).filter((p): p is PositionView => p !== undefined),
      openOrders: (tokenId) =>
        [...this.orders.values()].filter((o) => tokenId === undefined || o.intent.tokenId === tokenId).map(orderView),
      cash: () => usd(this.cashFree - this.reservedCash()),
      place: (intent) => this.doPlace(intent),
      cancel: (id) => this.doCancel(id),
      cancelAll: (tokenId) => {
        for (const o of [...this.orders.values()])
          if (tokenId === undefined || o.intent.tokenId === tokenId) this.doCancel(o.clientOrderId);
      },
      prepare: (intent) => {
        const id = `h${++this.seq}`;
        this.handles.set(id, intent);
        return id;
      },
      submit: (handle) => {
        const intent = this.handles.get(handle);
        if (intent) {
          this.handles.delete(handle);
          return this.doPlace(intent);
        }
        const id = `o${++this.seq}`;
        this.placed.push({
          clientOrderId: id,
          intent: {} as OrderIntent,
          at: this.time,
          rejectedWith: "unknown handle",
        });
        this.queue.push(() =>
          this.instance.onOrderUpdate?.(update(id, "", "BUY", "rejected", 0n, 0n, "unknown handle")),
        );
        return id;
      },
      setTimer: (id, delayMs) => {
        this.timerCalls.push({ id, delayMs, at: this.time });
        this.timers.set(id, { due: this.time + Math.max(0, delayMs), seq: ++this.timerSeq });
      },
      clearTimer: (id) => {
        this.timers.delete(id);
      },
      log: (level, category, message, context) => {
        this.logs.push({ level, category, message, context, at: this.time });
      },
    };
    this.instance = definition.create(this.ctx);
  }

  /* ------------------------------------------------------------ driving */

  now(): number {
    return this.time;
  }

  start(): this {
    return this.run(() => this.instance.onStart?.());
  }

  stop(): this {
    return this.run(() => this.instance.onStop?.());
  }

  /** Moves the clock by `ms`, firing every timer that falls due, in (due, set order). */
  advance(ms: number): this {
    const target = this.time + ms;
    for (;;) {
      let next: [string, { due: number; seq: number }] | undefined;
      for (const e of this.timers) {
        if (e[1].due > target) continue;
        if (!next || e[1].due < next[1].due || (e[1].due === next[1].due && e[1].seq < next[1].seq)) next = e;
      }
      if (!next) break;
      const [id, t] = next;
      this.timers.delete(id);
      this.time = Math.max(this.time, t.due);
      this.run(() => this.instance.onTimer?.(id));
    }
    this.time = target;
    return this;
  }

  /** Pending timers, id → due epoch ms. */
  pendingTimers(): Map<string, number> {
    return new Map([...this.timers].map(([id, t]) => [id, t.due]));
  }

  /* ------------------------------------------------------------ market data */

  /** Sets a book and emits `onBook` (unless `emit: false`). */
  setBook(tokenId: string, spec: BookSpec, emit = true): this {
    const m = this.marketOf(tokenId);
    const side = (best: Num | null | undefined, size: Num | undefined, more: readonly [Num, Num][] | undefined) => {
      const out: [bigint, bigint][] = [];
      if (best !== null && best !== undefined) out.push([n(best), n(size ?? "1000")]);
      for (const [p, s] of more ?? []) out.push([n(p), n(s)]);
      return out;
    };
    const prev = this.books.get(tokenId);
    this.books.set(tokenId, {
      bids: side(spec.bid, spec.bidSize, spec.bids),
      asks: side(spec.ask, spec.askSize, spec.asks),
      tickSize: spec.tickSize !== undefined ? n(spec.tickSize) : (m?.tickSize ?? 10_000n),
      minOrderSize: spec.minOrderSize !== undefined ? n(spec.minOrderSize) : (m?.minOrderSize ?? 5n * ONE),
      updatedAt: this.time,
      lastTrade: prev?.lastTrade ?? null,
    });
    if (!emit) return this;
    return this.run(() => {
      const book = this.bookView(tokenId);
      if (book) this.instance.onBook?.({ tokenId, marketId: m?.marketId ?? "", book });
    });
  }

  /** Sets a feed value (`value` in RefPrice, 8 decimals) and emits `onFeed` (unless `emit: false`). */
  setFeed(source: string, symbol: string, value: bigint, opts: { ts?: number; emit?: boolean } = {}): this {
    const ts = opts.ts ?? this.time;
    const view = { source, symbol, value, ts, receivedAt: this.time, stale: false } as FeedView;
    this.feeds.set(`${source}|${symbol}`, view);
    if (opts.emit === false) return this;
    return this.run(() => this.instance.onFeed?.({ source, symbol, value: view.value, ts, receivedAt: this.time }));
  }

  /** Emits `onDataStale`; for a feed also flips `FeedView.stale`. */
  stale(source: string, key: string, stale = true): this {
    const f = this.feeds.get(`${source}|${key}`);
    if (f) this.feeds.set(`${source}|${key}`, { ...f, stale });
    const ev: DataStaleEvent = { source, key, stale };
    return this.run(() => this.instance.onDataStale?.(ev));
  }

  openMarket(m: MarketInfo): this {
    this.marketMap.set(m.marketId, m);
    return this.run(() => this.instance.onMarketOpen?.(m));
  }

  closeMarket(marketId: string): this {
    const m = this.requireMarket(marketId);
    const closed: MarketInfo = { ...m, status: "closed", acceptingOrders: false };
    this.marketMap.set(marketId, closed);
    return this.run(() => this.instance.onMarketClosed?.(closed));
  }

  resolveMarket(marketId: string, winningOutcome: string): this {
    const m = this.requireMarket(marketId);
    const resolved: MarketInfo = { ...m, status: "resolved", acceptingOrders: false, winningOutcome };
    this.marketMap.set(marketId, resolved);
    return this.run(() => this.instance.onMarketResolved?.(resolved));
  }

  /* ------------------------------------------------------------ account state */

  /** Scripts a held position (e.g. before `start()` for recovery tests). */
  setPosition(tokenId: string, qty: Num, avgPrice: Num): this {
    const m = this.marketOf(tokenId);
    const s = n(qty);
    this.positionMap.set(tokenId, {
      tokenId,
      marketId: m?.marketId ?? "",
      outcome: m?.outcomes.find((o) => o.tokenId === tokenId)?.outcome ?? "",
      shares: s,
      costBasis: notional(s, n(avgPrice), "halfEven"),
      realizedPnl: 0n,
    });
    return this;
  }

  /** Scripts an open order that exists before the strategy runs (restart recovery). Returns its id. */
  addOpenOrder(intent: OrderIntent): string {
    const id = `o${++this.seq}`;
    this.orders.set(id, this.orderState(id, intent));
    return id;
  }

  setCash(v: Num): this {
    this.cashFree = n(v);
    return this;
  }

  /* ------------------------------------------------------------ venue events */

  accept(clientOrderId: string): this {
    const o = this.requireOrder(clientOrderId);
    return this.run(() => this.emitUpdate(o, "accepted"));
  }

  /** Venue / gate rejection of an open order (it disappears). */
  reject(clientOrderId: string, reason = "rejected"): this {
    const o = this.requireOrder(clientOrderId);
    this.orders.delete(clientOrderId);
    return this.run(() => this.emitUpdate(o, "rejected", reason));
  }

  /** Cancel not requested by the strategy (FOK/FAK kill, venue cancel). */
  kill(clientOrderId: string, reason = "FAK remainder killed"): this {
    const o = this.requireOrder(clientOrderId);
    this.orders.delete(clientOrderId);
    this.ended.set(clientOrderId, o);
    return this.run(() => this.emitUpdate(o, "cancelled", reason));
  }

  /**
   * Fills `qty` shares at `px` (default: the order's price). A LIMIT order ends `filled` when fully filled; a
   * MARKET order always ends with this fill (`filled`).
   */
  fill(clientOrderId: string, qty: Num, px?: Num, role: "maker" | "taker" = "taker"): this {
    const o = this.requireOrder(clientOrderId);
    const fill = this.book(o, n(qty), px, role);
    const done = o.intent.type === "MARKET" || o.filled >= o.size;
    if (done) {
      this.orders.delete(clientOrderId);
      this.ended.set(clientOrderId, o);
    }
    return this.run(() => {
      this.instance.onFill?.(fill);
      this.emitUpdate(o, done ? "filled" : "partially_filled");
    });
  }

  /**
   * A fill of an order that already ended (`filled` / killed): only `onFill`, like the engine's trade that is booked
   * after the order's final update (`FINAL_FALLBACK_MS`).
   */
  lateFill(clientOrderId: string, qty: Num, px?: Num, role: "maker" | "taker" = "taker"): this {
    const o = this.ended.get(clientOrderId);
    if (!o) throw new Error(`StrategyHarness: order ${clientOrderId} has not ended`);
    const fill = this.book(o, n(qty), px, role);
    return this.run(() => this.instance.onFill?.(fill));
  }

  /** Books a fill on the position and the cash; → its `onFill` event. */
  private book(o: OrderState, s: bigint, px: Num | undefined, role: "maker" | "taker"): FillEvent {
    const p = px !== undefined ? n(px) : o.intent.price;
    const amt = notional(s, p, "halfEven");
    o.filled += s;
    o.spent += amt;
    const pos = this.positionMap.get(o.intent.tokenId) ?? {
      tokenId: o.intent.tokenId,
      marketId: o.marketId,
      outcome: o.outcome,
      shares: 0n,
      costBasis: 0n,
      realizedPnl: 0n,
    };
    if (o.intent.side === "BUY") {
      pos.shares += s;
      pos.costBasis += amt;
      this.cashFree -= amt;
    } else {
      const cost = pos.shares === 0n ? 0n : mulDiv(pos.costBasis, s, pos.shares, "halfEven");
      pos.shares -= s;
      pos.costBasis -= cost;
      pos.realizedPnl += amt - cost;
      this.cashFree += amt;
    }
    this.positionMap.set(pos.tokenId, pos);
    return {
      clientOrderId: o.clientOrderId,
      tokenId: o.intent.tokenId,
      marketId: o.marketId,
      side: o.intent.side,
      price: price(p),
      shares: shares(s),
      amount: usd(amt),
      fee: usd(0n),
      role,
      ts: this.time,
    };
  }

  /* ------------------------------------------------------------ inspection */

  /** Open orders (not yet filled / cancelled / rejected). */
  openOrders(tokenId?: string): readonly OrderView[] {
    return this.ctx.openOrders(tokenId);
  }

  /** Placed orders that passed the mini gate. */
  accepted(): PlacedOrder[] {
    return this.placed.filter((p) => p.rejectedWith === undefined);
  }

  lastPlaced(): PlacedOrder | undefined {
    return this.placed.at(-1);
  }

  /* ------------------------------------------------------------ internals */

  /** Runs a callback into the strategy, then delivers the events it caused (FIFO, not re-entrant). */
  private run(fn: () => void): this {
    this.depth++;
    try {
      fn();
    } finally {
      this.depth--;
    }
    if (this.depth === 0) {
      let guard = 0;
      while (this.queue.length > 0) {
        if (++guard > 10_000) throw new Error("StrategyHarness: event loop does not settle (tight retry loop?)");
        const next = this.queue.shift()!;
        this.depth++;
        try {
          next();
        } finally {
          this.depth--;
        }
      }
    }
    return this;
  }

  private emitUpdate(o: OrderState, status: OrderUpdateStatus, reason?: string): void {
    const remaining = o.intent.type === "LIMIT" ? o.size - o.filled : 0n;
    this.instance.onOrderUpdate?.(
      update(
        o.clientOrderId,
        o.intent.tokenId,
        o.intent.side,
        status,
        o.filled,
        remaining < 0n ? 0n : remaining,
        reason,
      ),
    );
  }

  private doPlace(intent: OrderIntent): string {
    const id = `o${++this.seq}`;
    const reason = this.gate(intent);
    this.placed.push({ clientOrderId: id, intent, at: this.time, rejectedWith: reason });
    if (reason !== undefined) {
      this.queue.push(() =>
        this.instance.onOrderUpdate?.(update(id, intent.tokenId, intent.side, "rejected", 0n, 0n, reason)),
      );
      if (this.depth === 0) this.run(() => undefined);
      return id;
    }
    this.orders.set(id, this.orderState(id, intent));
    return id;
  }

  private doCancel(id: string): void {
    this.cancels.push(id);
    const o = this.orders.get(id);
    if (!o || o.cancelRequested) return;
    o.cancelRequested = true;
    this.queue.push(() => {
      if (!this.orders.has(id)) return; // filled meanwhile
      this.orders.delete(id);
      this.emitUpdate(o, "cancelled");
    });
    if (this.depth === 0) this.run(() => undefined);
  }

  /** The subset of the risk gate / venue rules strategies must respect. */
  private gate(i: OrderIntent): string | undefined {
    const m = this.marketOf(i.tokenId);
    if (!m) return "unknown token";
    if (m.status !== "open" || !m.acceptingOrders) return "market closed";
    const book = this.books.get(i.tokenId);
    const minSize = book?.minOrderSize ?? m.minOrderSize;
    if (i.price <= 0n || i.price >= ONE) return "price out of range";
    if (i.type === "LIMIT" && (i.tif === "FOK" || i.tif === "FAK")) return "LIMIT needs GTC / GTD";
    if (i.type === "MARKET" && (i.tif === "GTC" || i.tif === "GTD")) return "MARKET needs FOK / FAK";
    if (i.postOnly && i.type !== "LIMIT") return "post-only is GTC / GTD only";
    if (i.type === "MARKET" && i.side === "BUY") {
      if (i.amount === undefined || i.amount < ONE) return "MARKET BUY below $1";
      if (i.amount % 10_000n !== 0n) return "MARKET BUY amount must be whole cents";
      if (i.amount > this.cashFree - this.reservedCash()) return "insufficient cash";
      return undefined;
    }
    const size = i.size ?? 0n;
    if (size <= 0n) return "size required";
    if (i.type === "LIMIT" && size < minSize) return `size below min ${minSize}`;
    if (size % 10_000n !== 0n) return "size must have at most 2 decimals";
    if (i.side === "SELL") {
      const free = this.positionView(i.tokenId)?.freeShares ?? 0n;
      if (size > free) return "insufficient shares";
    } else if (notional(size, i.price, "ceil") > this.cashFree - this.reservedCash()) {
      return "insufficient cash";
    }
    if (i.postOnly && book) {
      const crosses =
        i.side === "BUY"
          ? book.asks[0] !== undefined && i.price >= book.asks[0][0]
          : book.bids[0] !== undefined && i.price <= book.bids[0][0];
      if (crosses) return "invalid post-only order: order crosses book";
    }
    return undefined;
  }

  private reservedCash(): bigint {
    let r = 0n;
    for (const o of this.orders.values()) {
      if (o.intent.side !== "BUY") continue;
      r +=
        o.intent.type === "MARKET"
          ? (o.intent.amount ?? 0n) - o.spent
          : notional(o.size - o.filled, o.intent.price, "ceil");
    }
    return r;
  }

  private orderState(id: string, intent: OrderIntent): OrderState {
    const m = this.marketOf(intent.tokenId);
    return {
      clientOrderId: id,
      intent,
      marketId: m?.marketId ?? "",
      outcome: m?.outcomes.find((o) => o.tokenId === intent.tokenId)?.outcome ?? "",
      size: intent.size ?? 0n,
      filled: 0n,
      spent: 0n,
      createdAt: this.time,
      cancelRequested: false,
    };
  }

  private positionView(tokenId: string): PositionView | undefined {
    const p = this.positionMap.get(tokenId);
    if (!p || p.shares === 0n) return undefined;
    let locked = 0n;
    for (const o of this.orders.values()) {
      if (o.intent.tokenId === tokenId && o.intent.side === "SELL") locked += o.size - o.filled;
    }
    return {
      tokenId,
      marketId: p.marketId,
      outcome: p.outcome,
      shares: shares(p.shares),
      freeShares: shares(p.shares - locked),
      costBasis: usd(p.costBasis),
      avgPrice: price(mulDiv(p.costBasis, ONE, p.shares, "halfEven")),
      realizedPnl: usd(p.realizedPnl),
    };
  }

  private bookView(tokenId: string): BookView | undefined {
    const b = this.books.get(tokenId);
    if (!b) return undefined;
    const bid = b.bids[0]?.[0] ?? null;
    const ask = b.asks[0]?.[0] ?? null;
    const both = bid !== null && ask !== null;
    return {
      tokenId,
      bestBid: bid === null ? null : price(bid),
      bestAsk: ask === null ? null : price(ask),
      mid: both ? price(divRound(bid + ask, 2n, "halfEven")) : null,
      spread: both ? price(ask - bid) : null,
      lastTrade: b.lastTrade,
      updatedAt: b.updatedAt,
      tickSize: price(b.tickSize),
      minOrderSize: shares(b.minOrderSize),
      levels: (side: Side, count: number) =>
        (side === "BUY" ? b.bids : b.asks).slice(0, count).map(([p, s]) => ({ price: price(p), size: shares(s) })),
    };
  }

  private marketOf(tokenId: string): MarketInfo | undefined {
    for (const m of this.marketMap.values()) if (m.outcomes.some((o) => o.tokenId === tokenId)) return m;
    return undefined;
  }

  private requireMarket(marketId: string): MarketInfo {
    const m = this.marketMap.get(marketId);
    if (!m) throw new Error(`StrategyHarness: unknown market ${marketId}`);
    return m;
  }

  private requireOrder(id: string): OrderState {
    const o = this.orders.get(id);
    if (!o) throw new Error(`StrategyHarness: order ${id} is not open`);
    return o;
  }
}

function orderView(o: OrderState): OrderView {
  return {
    clientOrderId: o.clientOrderId,
    tokenId: o.intent.tokenId,
    side: o.intent.side,
    type: o.intent.type,
    tif: o.intent.tif,
    price: o.intent.price,
    size: shares(o.intent.type === "MARKET" && o.intent.side === "BUY" ? o.filled : o.size),
    amount: o.intent.amount ?? null,
    filled: shares(o.filled),
    postOnly: o.intent.postOnly ?? false,
    status: o.filled > 0n ? "partially_filled" : "open",
    createdAt: o.createdAt,
  };
}

function update(
  clientOrderId: string,
  tokenId: string,
  side: Side,
  status: OrderUpdateStatus,
  filled: bigint,
  remaining: bigint,
  reason?: string,
): OrderUpdate {
  return {
    clientOrderId,
    tokenId,
    side,
    status,
    filled: shares(filled),
    remaining: shares(remaining),
    ...(reason !== undefined ? { reason } : {}),
  };
}

/** Test sugar for branded values. */
export const px = (v: Num): Price => price(n(v));
export const sh = (v: Num): Shares => shares(n(v));
export const usdOf = (v: Num): Usd => usd(n(v));
