import {
  L2Book,
  parseBookSnapshot,
  parseLastTradePrice,
  parseMarketResolved,
  parsePriceChanges,
  parseTickSizeChange,
  type MarketResolvedEvent,
  type MarketWs,
  type MarketWsOptions,
  type PriceChangeEvent,
} from "../venues/polymarket/market-ws.js";
import type { MarketDataFactory, MarketDataSink, SimMarketData } from "../venues/sim/exchange/market-data.js";
import type { Hex, OrderBookSnapshot } from "../venues/types.js";

/**
 * Market channel of a backtest: the recorded `market` frames parsed once by the
 * production parsers into one L2 book per asset, then fanned out to the two consumers the live stack has — the
 * engine's `PolymarketDataHub` (through `ReplayMarketWs`, in place of `MarketWs`) and the sim exchange's
 * `SimMarketData`. The exchange gets every frame first: in paper trading the venue sees the book no later than
 * the engine does.
 *
 * No sockets and no timers: `dispatch` runs synchronously inside the driver's virtual time. A subscribe delivers
 * the current book on the next microtask, as the venue sends `book` right after a subscribe.
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

interface AssetState {
  book: L2Book;
  market: Hex;
  hash: string | null;
  timestamp: number;
  tickSize: OrderBookSnapshot["tickSize"];
  minOrderSize: bigint | null;
}

interface Consumer {
  onBook(snap: OrderBookSnapshot): void;
  onPriceChange(ev: PriceChangeEvent): void;
  onLastTradePrice(ev: ReturnType<typeof parseLastTradePrice>): void;
  onTickSizeChange(ev: ReturnType<typeof parseTickSizeChange>): void;
  onMarketResolved(ev: MarketResolvedEvent): void;
}

export class MarketTape {
  private readonly assets = new Map<string, AssetState>();
  /** Resolutions seen on the tape (condition id → event), for the catalog's `resolutions` fallback. */
  readonly resolved = new Map<string, MarketResolvedEvent>();
  private readonly consumers: Consumer[] = [];
  frames = 0;

  constructor(private readonly now: () => number) {}

  add(c: Consumer): void {
    this.consumers.push(c);
  }

  hasBook(assetId: string): boolean {
    return this.assets.has(assetId);
  }

  l2(assetId: string): L2Book | null {
    return this.assets.get(assetId)?.book ?? null;
  }

  snapshot(assetId: string): OrderBookSnapshot | null {
    const s = this.assets.get(assetId);
    if (!s) return null;
    return {
      assetId,
      market: s.market,
      bids: s.book.levels("BUY"),
      asks: s.book.levels("SELL"),
      hash: s.hash,
      timestamp: s.timestamp,
      tickSize: s.tickSize,
      minOrderSize: s.minOrderSize,
    };
  }

  /** One recorded frame (an object or an array of them, as the venue batches). */
  dispatch(msg: unknown): void {
    if (Array.isArray(msg)) {
      for (const m of msg) this.dispatch(m);
      return;
    }
    if (!isObj(msg)) return;
    this.frames++;
    switch (msg.event_type) {
      case "book": {
        const snap = parseBookSnapshot({ ...msg, timestamp: msg.timestamp ?? this.now() });
        let s = this.assets.get(snap.assetId);
        if (!s) {
          s = { book: new L2Book(), market: snap.market, hash: null, timestamp: 0, tickSize: null, minOrderSize: null };
          this.assets.set(snap.assetId, s);
        }
        s.book.replace(snap.bids, snap.asks);
        s.market = snap.market;
        s.hash = snap.hash;
        s.timestamp = snap.timestamp;
        if (snap.tickSize) s.tickSize = snap.tickSize;
        if (snap.minOrderSize !== null) s.minOrderSize = snap.minOrderSize;
        for (const c of this.consumers) c.onBook(snap);
        return;
      }
      case "price_change": {
        const changes = parsePriceChanges(msg).filter((ch) => this.assets.has(ch.assetId));
        if (!changes.length) return;
        const ts =
          typeof msg.timestamp === "string" || typeof msg.timestamp === "number" ? Number(msg.timestamp) : null;
        for (const ch of changes) {
          const s = this.assets.get(ch.assetId)!;
          s.book.set(ch.side, ch.price, ch.size);
          if (ch.hash) s.hash = ch.hash;
          if (ts !== null && ts > s.timestamp) s.timestamp = ts;
        }
        const ev: PriceChangeEvent = { market: String(msg.market) as Hex, timestamp: ts, changes };
        for (const c of this.consumers) c.onPriceChange(ev);
        return;
      }
      case "last_trade_price": {
        const ev = parseLastTradePrice(msg);
        for (const c of this.consumers) c.onLastTradePrice(ev);
        return;
      }
      case "tick_size_change": {
        const ev = parseTickSizeChange(msg);
        const s = this.assets.get(ev.assetId);
        if (s && ev.newTickSize) s.tickSize = ev.newTickSize;
        for (const c of this.consumers) c.onTickSizeChange(ev);
        return;
      }
      case "market_resolved": {
        const ev = parseMarketResolved(msg);
        this.resolved.set(ev.market.toLowerCase(), ev);
        for (const c of this.consumers) c.onMarketResolved(ev);
        return;
      }
    }
  }
}

/* ---------------------------------------------------------------- the engine side */

/**
 * `MarketWs` of the engine's hub over the tape: the surface `PolymarketDataHub` uses. The hub reads the tape's
 * L2 book objects (stable per asset). An asset is stale until its first book.
 */
export class ReplayMarketWs {
  private readonly subs = new Set<string>();
  private readonly fresh = new Set<string>();

  constructor(
    private readonly tape: MarketTape,
    private readonly o: MarketWsOptions,
  ) {
    tape.add({
      onBook: (snap) => {
        if (!this.subs.has(snap.assetId)) return;
        this.o.onBook?.(snap);
        this.markFresh(snap.assetId);
      },
      onPriceChange: (ev) => {
        const changes = ev.changes.filter((c) => this.subs.has(c.assetId) && this.fresh.has(c.assetId));
        if (changes.length) this.o.onPriceChange?.(changes.length === ev.changes.length ? ev : { ...ev, changes });
      },
      onLastTradePrice: (ev) => {
        if (this.subs.has(ev.assetId)) this.o.onLastTradePrice?.(ev);
      },
      onTickSizeChange: (ev) => {
        if (this.subs.has(ev.assetId)) this.o.onTickSizeChange?.(ev);
      },
      onMarketResolved: (ev) => {
        if (ev.assetIds.some((id) => this.subs.has(id))) this.o.onMarketResolved?.(ev);
      },
    });
  }

  /** The hub's `createWs`. */
  static factory(tape: MarketTape): (o: MarketWsOptions) => MarketWs {
    return (o) => new ReplayMarketWs(tape, o) as unknown as MarketWs;
  }

  subscribe(assetIds: Iterable<string>): void {
    const added: string[] = [];
    for (const id of assetIds) {
      if (this.subs.has(id)) continue;
      this.subs.add(id);
      added.push(id);
    }
    if (!added.length) return;
    queueMicrotask(() => {
      for (const id of added) {
        if (!this.subs.has(id) || this.fresh.has(id)) continue;
        const snap = this.tape.snapshot(id);
        if (!snap) continue;
        this.o.onBook?.(snap);
        this.markFresh(id);
      }
    });
  }

  unsubscribe(assetIds: Iterable<string>): void {
    for (const id of assetIds) {
      this.subs.delete(id);
      this.fresh.delete(id);
    }
  }

  private markFresh(id: string): void {
    if (this.fresh.has(id)) return;
    this.fresh.add(id);
    this.o.onStale?.([id], false);
  }

  subscribed(): string[] {
    return [...this.subs];
  }

  isSubscribed(assetId: string): boolean {
    return this.subs.has(assetId);
  }

  isStale(assetId: string): boolean {
    return !this.fresh.has(assetId);
  }

  isSynced(assetId: string): boolean {
    return this.fresh.has(assetId);
  }

  bookOf(assetId: string): L2Book | null {
    return this.fresh.has(assetId) ? this.tape.l2(assetId) : null;
  }

  snapshot(assetId: string): OrderBookSnapshot | null {
    return this.fresh.has(assetId) ? this.tape.snapshot(assetId) : null;
  }

  applySnapshot(): boolean {
    return false;
  }

  async close(): Promise<void> {
    this.subs.clear();
    this.fresh.clear();
  }
}

/* ---------------------------------------------------------------- the exchange side */

/** `SimMarketData` of the sim exchange over the tape (the exchange subscribes tokens with activity). */
export function tapeMarketData(tape: MarketTape): MarketDataFactory {
  return (sink: MarketDataSink): SimMarketData => {
    const subs = new Set<string>();
    tape.add({
      onBook: (snap) => {
        if (subs.has(snap.assetId)) sink.onBook(snap);
      },
      onPriceChange: (ev) => {
        const changes = ev.changes.filter((c) => subs.has(c.assetId));
        if (changes.length) sink.onPriceChange(changes.length === ev.changes.length ? ev : { ...ev, changes });
      },
      onLastTradePrice: (ev) => {
        if (subs.has(ev.assetId)) sink.onLastTradePrice(ev);
      },
      onTickSizeChange: (ev) => {
        if (subs.has(ev.assetId)) sink.onTickSizeChange(ev);
      },
      onMarketResolved: (ev) => {
        if (ev.assetIds.some((id) => subs.has(id))) sink.onMarketResolved(ev);
      },
    });
    return {
      subscribe: (ids) => {
        for (const id of ids) {
          if (subs.has(id)) continue;
          subs.add(id);
          const snap = tape.snapshot(id);
          if (snap) queueMicrotask(() => subs.has(id) && sink.onBook(snap));
        }
      },
      unsubscribe: (ids) => {
        for (const id of ids) subs.delete(id);
      },
      book: (id) => (subs.has(id) ? tape.snapshot(id) : null),
      close: async () => subs.clear(),
    };
  };
}
