import { divRound, type Price, type Shares } from "@astra/shared";
import { LingeringInterest } from "../../venues/feeds/interest.js";
import { decOf } from "../../venues/json.js";
import {
  MarketWs,
  type L2Book,
  type LastTradePriceEvent,
  type MarketResolvedEvent,
  type MarketWsHandlers,
  type MarketWsOptions,
  type PriceChangeEvent,
  type TickSizeChangeEvent,
} from "../../venues/polymarket/market-ws.js";
import { TICK_SIZES, type OrderBookSnapshot, type Side, type TickSize } from "../../venues/types.js";
import { nextMark } from "../accounting/mark.js";
import { systemClock, type Clock } from "../core/clock.js";
import type { MarketRuntime } from "../model.js";
import type { BookListener, MarketDataHub } from "../ports.js";
import type { BookLevelView, BookView, LastTradeView } from "../strategy-sdk/types.js";

/**
 * Market data hub: one `MarketWs` (sharded by `WS_MAX_ASSETS_PER_CONN`) for every token any bot or position needs,
 * reference-counted with a linger before the unsubscribe, a live `BookView` per token over the local L2 book, the
 * mark price and the staleness of each token (the risk gate refuses orders on a stale book).
 *
 * Hot path: WS frame → `MarketWs` (JSON.parse, manual guards, incremental best prices) → listener
 * callbacks, synchronously, without `await`. The `BookView` and last-trade objects are allocated once per token
 * and reused: a listener must read what it needs inside the callback.
 *
 * Staleness is `MarketWs`'s per-token flag: stale from subscribe, on a shard disconnect (which also covers the
 * keepalive rule — `ResilientWs` terminates the socket after 2 × 10 s without `PONG`) and while a resync is
 * pending, fresh again once a snapshot (`book` event or REST resync) is installed.
 */

/** BookView tick before the market or a `book` event told otherwise. */
const DEFAULT_TICK = 10_000n;

const TICK_MICROS = new Map<TickSize, bigint>(TICK_SIZES.map((t) => [t, decOf(t)] as const));

export interface MarketDataHubOptions extends Omit<MarketWsOptions, keyof MarketWsHandlers | "resync"> {
  /** `GET /book` (ClobClient): `fetchBook` and the resync hook of the WS books. */
  clob: { book(tokenId: string): Promise<OrderBookSnapshot> };
  clock?: Clock;
  /** Linger after the last `release` before the WS unsubscribe (default 60 s). */
  lingerMs?: number;
  /** Catalog lookup (`MarketCatalog.byToken`): tick size / min order size of the `BookView`. */
  marketOf?: (tokenId: string) => MarketRuntime | undefined;
  /** Runs before the listeners on `tick_size_change`, e.g. to update `MarketRuntime.tick` in the catalog. */
  onTickSize?: (tokenId: string, marketId: string, tick: TickSize) => void;
  /** Runs before the listeners on `market_resolved`, e.g. to mark the catalog market resolved. */
  onMarketResolved?: (marketId: string, winningTokenId: string | null, ts: number) => void;
  /** Tests: replaces the `MarketWs` constructor. */
  createWs?: (opts: MarketWsOptions) => MarketWs;
}

/** Reused last-trade record of a token. */
class TradeRecord implements LastTradeView {
  price = 0n as Price;
  size = 0n as Shares;
  side: Side = "BUY";
  ts = 0;
}

const NO_LEVELS: readonly BookLevelView[] = Object.freeze([]);

/** Per-token state; it is also the token's `BookView` (reads go straight to the live L2 book). */
class TokenState implements BookView {
  marketId = "";
  /** The live `MarketWs` book, `null` before the first snapshot. */
  l2: L2Book | null = null;
  updatedAt = 0;
  trade: TradeRecord | null = null;
  /** From `book` events and `tick_size_change`, micros. */
  wsTick: bigint | null = null;
  wsMinSize: bigint | null = null;
  market: MarketRuntime | undefined = undefined;
  /** Dedup stamp of the `price_change` event being fanned out. */
  seen = 0;

  constructor(
    readonly tokenId: string,
    private readonly marketOf: ((tokenId: string) => MarketRuntime | undefined) | undefined,
  ) {}

  get bestBid(): Price | null {
    return (this.l2?.bestBid() ?? null) as Price | null;
  }

  get bestAsk(): Price | null {
    return (this.l2?.bestAsk() ?? null) as Price | null;
  }

  get mid(): Price | null {
    const b = this.l2?.bestBid() ?? null;
    const a = this.l2?.bestAsk() ?? null;
    return b === null || a === null ? null : (divRound(b + a, 2n, "halfEven") as Price);
  }

  get spread(): Price | null {
    const b = this.l2?.bestBid() ?? null;
    const a = this.l2?.bestAsk() ?? null;
    return b === null || a === null ? null : ((a - b) as Price);
  }

  get lastTrade(): LastTradeView | null {
    return this.trade;
  }

  /** The WS value (latest `book` / `tick_size_change`) first: it is the live one. */
  get tickSize(): Price {
    return (this.wsTick ?? this.runtime()?.tickSize ?? DEFAULT_TICK) as Price;
  }

  /** The catalog value (`mos` of `/clob-markets`, in shares) first: `book` events carry it only in snapshots. */
  get minOrderSize(): Shares {
    return (this.runtime()?.minOrderSize ?? this.wsMinSize ?? 0n) as Shares;
  }

  /** Top `n` levels without sorting the whole side. */
  levels(side: Side, n: number): readonly BookLevelView[] {
    const book = this.l2;
    if (!book || n <= 0) return NO_LEVELS;
    const desc = side === "BUY";
    const out: BookLevelView[] = [];
    for (const [p, s] of desc ? book.bids : book.asks) {
      if (out.length === n) {
        const worst = out[n - 1]!.price;
        if (desc ? p <= worst : p >= worst) continue;
        out.pop();
      }
      let i = out.length;
      while (i > 0 && (desc ? out[i - 1]!.price < p : out[i - 1]!.price > p)) i--;
      out.splice(i, 0, { price: p as Price, size: s as Shares });
    }
    return out;
  }

  private runtime(): MarketRuntime | undefined {
    if (this.market === undefined && this.marketOf) this.market = this.marketOf(this.tokenId);
    return this.market;
  }
}

export class PolymarketDataHub implements MarketDataHub {
  private readonly ws: MarketWs;
  private readonly clock: Clock;
  private readonly listeners: BookListener[] = [];
  private readonly tokens = new Map<string, TokenState>();
  /** Survives the unsubscribe: a token without a usable price keeps its previous mark across a re-subscribe too. */
  private readonly marks = new Map<string, bigint>();
  private readonly interest: LingeringInterest<null>;
  /** Tokens added during the current `retain` call (subscribed in one batch). */
  private readonly adding: string[] = [];
  /** Lingered-out tokens, unsubscribed together on the next macrotask. */
  private readonly pendingUnsub = new Set<string>();
  private flushScheduled = false;
  /** Markets already reported resolved (the event may arrive once per shard). */
  private readonly resolved = new Set<string>();
  private readonly changed: TokenState[] = [];
  private stamp = 0;
  private started = false;
  private stopped = false;

  constructor(private readonly opts: MarketDataHubOptions) {
    this.clock = opts.clock ?? systemClock;
    this.interest = new LingeringInterest<null>({
      lingerMs: opts.lingerMs,
      onAdd: (id) => this.onAdd(id),
      onRemove: (id) => this.onRemove(id),
    });
    const wsOpts: MarketWsOptions = {
      ...opts,
      resync: (id) => opts.clob.book(id),
      onBook: (snap) => this.onBookSnapshot(snap),
      onPriceChange: (ev) => this.onPriceChange(ev),
      onLastTradePrice: (ev) => this.onLastTrade(ev),
      onTickSizeChange: (ev) => this.onTickSizeChange(ev),
      onMarketResolved: (ev) => this.onResolved(ev),
      onStale: (ids, stale) => this.onStaleIds(ids, stale),
    };
    this.ws = opts.createWs ? opts.createWs(wsOpts) : new MarketWs(wsOpts);
  }

  addListener(l: BookListener): void {
    this.listeners.push(l);
  }

  retain(tokenIds: readonly string[]): void {
    if (this.stopped) return;
    for (const id of tokenIds) this.interest.acquire(id, null);
    if (!this.adding.length) return;
    const ids = this.adding.splice(0);
    if (this.started) this.ws.subscribe(ids);
  }

  release(tokenIds: readonly string[]): void {
    for (const id of tokenIds) this.interest.release(id);
  }

  book(tokenId: string): BookView | undefined {
    const st = this.tokens.get(tokenId);
    return st?.l2 ? st : undefined;
  }

  mark(tokenId: string): bigint | null {
    return this.marks.get(tokenId) ?? null;
  }

  isStale(tokenId: string): boolean {
    return this.ws.isStale(tokenId);
  }

  fetchBook(tokenId: string): Promise<OrderBookSnapshot> {
    return this.opts.clob.book(tokenId);
  }

  /** Subscribes everything retained so far; later `retain`s subscribe at once. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    if (this.tokens.size) this.ws.subscribe(this.tokens.keys());
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.interest.clear();
    this.pendingUnsub.clear();
    await this.ws.close();
  }

  /** Reference count of a token (used by tests). */
  refs(tokenId: string): number {
    return this.interest.refs(tokenId);
  }

  /** Tokens subscribed on the WS right now (used by tests). */
  subscribed(): string[] {
    return this.ws.subscribed();
  }

  /* ------------------------------------------------------------ interest */

  private onAdd(id: string): void {
    // Re-retained inside the unsubscribe batch window: still subscribed, the state is kept.
    if (this.pendingUnsub.delete(id)) return;
    if (!this.tokens.has(id)) this.tokens.set(id, new TokenState(id, this.opts.marketOf));
    this.adding.push(id);
  }

  private onRemove(id: string): void {
    this.pendingUnsub.add(id);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setImmediate(() => this.flushUnsubscribes());
  }

  private flushUnsubscribes(): void {
    this.flushScheduled = false;
    if (this.stopped || !this.pendingUnsub.size) return;
    const ids = [...this.pendingUnsub];
    this.pendingUnsub.clear();
    for (const id of ids) this.tokens.delete(id);
    this.ws.unsubscribe(ids);
  }

  /* ------------------------------------------------------------ WS events */

  private onBookSnapshot(snap: OrderBookSnapshot): void {
    const st = this.tokens.get(snap.assetId);
    if (!st) return;
    st.l2 = this.ws.bookOf(snap.assetId);
    st.marketId = snap.market;
    st.updatedAt = snap.timestamp;
    if (snap.tickSize) st.wsTick = TICK_MICROS.get(snap.tickSize) ?? st.wsTick;
    if (snap.minOrderSize !== null) st.wsMinSize = snap.minOrderSize;
    const markChanged = this.updateMark(st, false);
    this.emitBook(st);
    if (markChanged) this.emitMark(st);
  }

  private onPriceChange(ev: PriceChangeEvent): void {
    const stamp = ++this.stamp;
    const changed = this.changed;
    const ts = ev.timestamp ?? this.clock.now();
    for (const c of ev.changes) {
      const st = this.tokens.get(c.assetId);
      if (!st || st.seen === stamp) continue;
      st.seen = stamp;
      if (!st.l2) st.l2 = this.ws.bookOf(c.assetId);
      // No snapshot yet: `MarketWs` dropped the delta.
      if (!st.l2) continue;
      if (!st.marketId) st.marketId = ev.market;
      if (ts > st.updatedAt) st.updatedAt = ts;
      changed.push(st);
    }
    for (let i = 0; i < changed.length; i++) {
      const st = changed[i]!;
      const markChanged = this.updateMark(st, false);
      this.emitBook(st);
      if (markChanged) this.emitMark(st);
    }
    changed.length = 0;
  }

  private onLastTrade(ev: LastTradePriceEvent): void {
    const st = this.tokens.get(ev.assetId);
    if (!st) return;
    if (!st.marketId) st.marketId = ev.market;
    const t = (st.trade ??= new TradeRecord());
    t.price = ev.price as Price;
    t.size = (ev.size ?? 0n) as Shares;
    t.side = ev.side;
    t.ts = ev.timestamp ?? this.clock.now();
    const markChanged = this.updateMark(st, true);
    for (let i = 0; i < this.listeners.length; i++) {
      try {
        this.listeners[i]!.onTrade(st.tokenId, st.marketId, t.price, t.size, t.side, t.ts);
      } catch (err) {
        this.listenerFailed("onTrade", err);
      }
    }
    if (markChanged) this.emitMark(st);
  }

  private onTickSizeChange(ev: TickSizeChangeEvent): void {
    const tick = ev.newTickSize;
    if (!tick) {
      this.opts.logger?.warn({ assetId: ev.assetId, tick: ev.rawNewTickSize }, "unknown tick size ignored");
      return;
    }
    const st = this.tokens.get(ev.assetId);
    if (!st) return;
    if (!st.marketId) st.marketId = ev.market;
    st.wsTick = TICK_MICROS.get(tick) ?? st.wsTick;
    try {
      this.opts.onTickSize?.(st.tokenId, st.marketId, tick);
    } catch (err) {
      this.listenerFailed("onTickSize hook", err);
    }
    for (let i = 0; i < this.listeners.length; i++) {
      try {
        this.listeners[i]!.onTickSize(st.tokenId, st.marketId, tick);
      } catch (err) {
        this.listenerFailed("onTickSize", err);
      }
    }
  }

  private onResolved(ev: MarketResolvedEvent): void {
    if (this.resolved.has(ev.market)) return;
    if (this.resolved.size >= 10_000) this.resolved.clear();
    this.resolved.add(ev.market);
    const ts = ev.timestamp ?? this.clock.now();
    try {
      this.opts.onMarketResolved?.(ev.market, ev.winningAssetId, ts);
    } catch (err) {
      this.listenerFailed("onMarketResolved hook", err);
    }
    for (let i = 0; i < this.listeners.length; i++) {
      try {
        this.listeners[i]!.onMarketResolved(ev.market, ev.winningAssetId, ts);
      } catch (err) {
        this.listenerFailed("onMarketResolved", err);
      }
    }
  }

  private onStaleIds(ids: string[], stale: boolean): void {
    for (const id of ids) {
      if (!this.tokens.has(id)) continue;
      for (let i = 0; i < this.listeners.length; i++) {
        try {
          this.listeners[i]!.onStale(id, stale);
        } catch (err) {
          this.listenerFailed("onStale", err);
        }
      }
    }
  }

  /* ------------------------------------------------------------ mark */

  /**
   * `nextMark` over the local book. A book that is not in sync (reconnect or resync pending) or that is crossed (a
   * level removal still to come, or lost) says nothing about the price: it keeps the previous mark, and only a
   * trade moves the mark, to the trade price.
   */
  private updateMark(st: TokenState, onTrade: boolean): boolean {
    const prev = this.marks.get(st.tokenId) ?? null;
    const lastTrade = st.trade?.price ?? null;
    let next = onTrade ? (lastTrade ?? prev) : prev;
    if (st.l2 && this.ws.isSynced(st.tokenId)) {
      const bid = st.l2.bestBid();
      const ask = st.l2.bestAsk();
      const crossed = bid !== null && ask !== null && bid > ask;
      if (!crossed) next = nextMark(bid, ask, lastTrade, prev);
    }
    if (next === null || next === prev) return false;
    this.marks.set(st.tokenId, next);
    return true;
  }

  /* ------------------------------------------------------------ fan-out */

  private emitBook(st: TokenState): void {
    for (let i = 0; i < this.listeners.length; i++) {
      try {
        this.listeners[i]!.onBook(st.tokenId, st.marketId, st);
      } catch (err) {
        this.listenerFailed("onBook", err);
      }
    }
  }

  private emitMark(st: TokenState): void {
    const mark = this.marks.get(st.tokenId)!;
    for (let i = 0; i < this.listeners.length; i++) {
      const l = this.listeners[i]!;
      if (!l.onMark) continue;
      try {
        l.onMark(st.tokenId, st.marketId, mark);
      } catch (err) {
        this.listenerFailed("onMark", err);
      }
    }
  }

  private listenerFailed(where: string, err: unknown): void {
    this.opts.logger?.error({ where, err: (err as Error)?.message ?? String(err) }, "market data listener failed");
  }
}
