import { MarketWs, type MarketWsOptions } from "../polymarket/market-ws.js";
import type { MarketDataFactory } from "../sim/exchange/market-data.js";
import type { OrderBookSnapshot } from "../types.js";

/**
 * The paper worker's own market-data socket: the sim exchange's `MarketWs` feed plus what
 * the paper venue needs on top — the lag of every timestamped frame (for `L̂`), the stale state per asset (the
 * marketable-order guard) and a REST resync of out-of-sync books.
 */

export interface PaperMarketDataOptions {
  url: string;
  maxAssetsPerConn?: number;
  /** Venue ms of an event and the local receipt time, ms. */
  onLag?: (venueTs: number, receivedAt: number) => void;
  /** `GET /book` (the REST budget applies). */
  resync?: (assetId: string) => Promise<OrderBookSnapshot | null>;
  ws?: Partial<
    Omit<
      MarketWsOptions,
      "url" | "onBook" | "onPriceChange" | "onLastTradePrice" | "onMarketResolved" | "onTickSizeChange"
    >
  >;
}

export interface PaperMarketData {
  factory: MarketDataFactory;
  /** No usable book for the asset (not subscribed, reconnecting, out of sync). */
  isStale(assetId: string): boolean;
}

export function paperMarketData(o: PaperMarketDataOptions): PaperMarketData {
  let ws: MarketWs | null = null;
  const lag = (ts: number | null) => {
    if (ts !== null && ts > 0) o.onLag?.(ts, Date.now());
  };
  const factory: MarketDataFactory = (sink) => {
    const w = new MarketWs({
      ...o.ws,
      url: o.url,
      maxAssetsPerConn: o.maxAssetsPerConn,
      resync: o.resync ? (id) => o.resync!(id).catch(() => null) : undefined,
      onBook: (s) => {
        lag(s.timestamp);
        sink.onBook(s);
      },
      onPriceChange: (e) => {
        lag(e.timestamp);
        sink.onPriceChange(e);
      },
      onLastTradePrice: (e) => {
        lag(e.timestamp);
        sink.onLastTradePrice(e);
      },
      onMarketResolved: (e) => sink.onMarketResolved(e),
      onTickSizeChange: (e) => sink.onTickSizeChange(e),
    });
    ws = w;
    return {
      subscribe: (ids) => w.subscribe(ids),
      unsubscribe: (ids) => w.unsubscribe(ids),
      book: (id) => w.snapshot(id),
      close: () => w.close(),
    };
  };
  return {
    factory,
    isStale: (id) => !ws || !ws.isSubscribed(id) || ws.isStale(id),
  };
}
