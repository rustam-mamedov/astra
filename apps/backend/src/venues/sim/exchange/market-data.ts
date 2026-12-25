import {
  L2Book,
  MarketWs,
  type LastTradePriceEvent,
  type MarketResolvedEvent,
  type MarketWsOptions,
  type PriceChangeEvent,
  type TickSizeChangeEvent,
} from "../../polymarket/market-ws.js";
import type { BookLevel, Hex, OrderBookSnapshot, Side, TickSize } from "../../types.js";

/**
 * Market data of the sim exchange: the real order book the matching walks and the real trades
 * that fill resting orders. It is an injected subscription — `marketWsData` wraps the same `MarketWs` the
 * engine uses (live Polymarket or the replay server); tests and the bench pass `ManualMarketData`.
 * The exchange subscribes only to tokens that saw activity (an order, a `/book` request).
 */

export interface MarketDataSink {
  onBook(snap: OrderBookSnapshot): void;
  onPriceChange(ev: PriceChangeEvent): void;
  onLastTradePrice(ev: LastTradePriceEvent): void;
  onMarketResolved(ev: MarketResolvedEvent): void;
  onTickSizeChange(ev: TickSizeChangeEvent): void;
}

export interface SimMarketData {
  subscribe(assetIds: readonly string[]): void;
  /** Stops the assets' data (paper releases idle markets); optional. */
  unsubscribe?(assetIds: readonly string[]): void;
  /** Current external book, best first; `null` before the first snapshot. */
  book(assetId: string): OrderBookSnapshot | null;
  close(): Promise<void>;
}

export type MarketDataFactory = (sink: MarketDataSink) => SimMarketData;

type WsOptions = Omit<
  MarketWsOptions,
  "onBook" | "onPriceChange" | "onLastTradePrice" | "onMarketResolved" | "onTickSizeChange"
>;

/** Market data over a `MarketWs` (live venue or replay server URL). */
export function marketWsData(opts: WsOptions): MarketDataFactory {
  return (sink) => {
    const ws = new MarketWs({
      ...opts,
      onBook: (s) => sink.onBook(s),
      onPriceChange: (e) => sink.onPriceChange(e),
      onLastTradePrice: (e) => sink.onLastTradePrice(e),
      onMarketResolved: (e) => sink.onMarketResolved(e),
      onTickSizeChange: (e) => sink.onTickSizeChange(e),
    });
    return {
      subscribe: (ids) => ws.subscribe(ids),
      unsubscribe: (ids) => ws.unsubscribe(ids),
      book: (id) => ws.snapshot(id),
      close: () => ws.close(),
    };
  };
}

/**
 * Market data driven by hand (tests, bench): `setBook` = a `book` snapshot, `setLevel` / `setLevels` = a
 * `price_change`, `trade` = a `last_trade_price`, `setTickSize` = `tick_size_change`, `resolve` = `market_resolved`.
 * Events are delivered synchronously and stamped with `now()` (injectable for fake-clock tests).
 */
export class ManualMarketData implements SimMarketData {
  private sink: MarketDataSink | null = null;
  private readonly books = new Map<string, { market: Hex; book: L2Book; timestamp: number }>();
  readonly subscribed = new Set<string>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Pass as `startSimExchange({ marketData: manual.factory })`. */
  readonly factory: MarketDataFactory = (sink) => {
    this.sink = sink;
    return this;
  };

  subscribe(assetIds: readonly string[]): void {
    for (const id of assetIds) this.subscribed.add(id);
  }

  unsubscribe(assetIds: readonly string[]): void {
    for (const id of assetIds) this.subscribed.delete(id);
  }

  book(assetId: string): OrderBookSnapshot | null {
    const b = this.books.get(assetId);
    if (!b) return null;
    return {
      assetId,
      market: b.market,
      bids: b.book.levels("BUY"),
      asks: b.book.levels("SELL"),
      hash: null,
      timestamp: b.timestamp,
      tickSize: null,
      minOrderSize: null,
    };
  }

  setBook(market: Hex, assetId: string, bids: readonly BookLevel[], asks: readonly BookLevel[]): void {
    const b = { market, book: new L2Book(), timestamp: this.now() };
    b.book.replace(bids, asks);
    this.books.set(assetId, b);
    this.sink?.onBook(this.book(assetId)!);
  }

  /** `side` BUY = bid level. Size 0 removes the level. */
  setLevel(assetId: string, side: Side, price: bigint, size: bigint): void {
    this.setLevels([{ assetId, side, price, size }]);
  }

  /** One `price_change` with several changes (e.g. a level and its complement mirror, like the venue sends). */
  setLevels(changes: readonly { assetId: string; side: Side; price: bigint; size: bigint }[]): void {
    const now = this.now();
    let market: Hex | null = null;
    const out: PriceChangeEvent["changes"] = [];
    for (const c of changes) {
      const b = this.books.get(c.assetId);
      if (!b) throw new Error(`no book for ${c.assetId}`);
      market ??= b.market;
      b.book.set(c.side, c.price, c.size);
      b.timestamp = now;
      out.push({
        assetId: c.assetId,
        price: c.price,
        size: c.size,
        side: c.side,
        hash: null,
        bestBid: b.book.bestBid() ?? 0n,
        bestAsk: b.book.bestAsk() ?? 0n,
      });
    }
    if (market) this.sink?.onPriceChange({ market, timestamp: now, changes: out });
  }

  /** A venue trade: `side` is the taker side; `timestamp` defaults to now (an older one = a late print). */
  trade(
    assetId: string,
    side: Side,
    price: bigint,
    size: bigint,
    o: { hash?: Hex | null; timestamp?: number } = {},
  ): void {
    const market = this.books.get(assetId)?.market ?? ("0x" as Hex);
    this.sink?.onLastTradePrice({
      market,
      assetId,
      price,
      size,
      side,
      feeRateBps: 0,
      timestamp: o.timestamp ?? this.now(),
      transactionHash: o.hash ?? null,
    });
  }

  setTickSize(assetId: string, tick: TickSize): void {
    const market = this.books.get(assetId)?.market ?? ("0x" as Hex);
    this.sink?.onTickSizeChange({
      market,
      assetId,
      oldTickSize: null,
      newTickSize: tick,
      rawNewTickSize: tick,
      timestamp: this.now(),
    });
  }

  resolve(market: Hex, assetIds: string[], winningAssetId: string | null, winningOutcome: string | null): void {
    this.sink?.onMarketResolved({ id: null, market, assetIds, winningAssetId, winningOutcome, timestamp: this.now() });
  }

  async close(): Promise<void> {
    this.sink = null;
  }
}
