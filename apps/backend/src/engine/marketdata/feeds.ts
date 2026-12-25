import { divRound } from "@astra/shared";
import {
  BinanceFeed,
  type BinanceAggTrade,
  type BinanceBookTicker,
  type BinanceFeedOptions,
  type BinanceStreamKind,
} from "../../venues/feeds/binance.js";
import {
  PolyboltClient,
  type PolyboltFilter,
  type PolyboltOptions,
  type PolyboltPrice,
} from "../../venues/feeds/polybolt.js";
import type { WsLogger } from "../../venues/ws/resilient-ws.js";
import { systemClock, type Clock } from "../core/clock.js";
import type { FeedHub, FeedListener, FeedValue } from "../ports.js";

/**
 * Reference feeds for strategies: PolyBolt (`price.crypto`, `price.crypto.twap`) and Binance
 * (`bookTicker`, `aggTrade`) behind one ref-counted interest keyed by `"<source>/<channel>"` + symbol. The first
 * `retain` subscribes upstream, the last `release` unsubscribes it (the clients linger 60 s before the venue
 * unsubscribe). Values are bigint with 8 decimals (`REF_ONE`): PolyBolt `full_accuracy_value` and Binance prices
 * are parsed half-even at 8 dp by the clients; floats never touch them.
 *
 * Staleness is the clients' `STALE_FEED_MS` tracker (no update for longer than `staleMs`, or never), forwarded
 * per source / symbol. One `FeedValue` object per key is reused for every update.
 *
 * Symbols: PolyBolt ones are lower case (`btcusd`), Binance ones upper case (`BTCUSDT`); either spelling is
 * accepted and normalised.
 */

const FEED_SOURCES = [
  "polybolt/price.crypto",
  "polybolt/price.crypto.twap",
  "binance/bookTicker",
  "binance/aggTrade",
] as const;
export type FeedSource = (typeof FEED_SOURCES)[number];

/** The subset of `PolyboltClient` used here (tests inject fakes). */
export interface PolyboltLike {
  subscribe(channel: string, filter: PolyboltFilter): string;
  unsubscribe(channel: string, filter: PolyboltFilter): void;
  close(): Promise<void>;
}

/** The subset of `BinanceFeed` used here. */
export interface BinanceLike {
  subscribe(symbol: string, kind?: BinanceStreamKind): void;
  unsubscribe(symbol: string, kind?: BinanceStreamKind): void;
  close(): Promise<void>;
}

type PolyboltHandlers = "onPrice" | "onStale";
type BinanceHandlers = "onBookTicker" | "onAggTrade" | "onStale";

export interface FeedHubOptions {
  /** Without it the `polybolt/*` sources are not available. */
  polybolt?: Omit<PolyboltOptions, PolyboltHandlers | "staleMs">;
  /** Without it the `binance/*` sources are not available. */
  binance?: Omit<BinanceFeedOptions, BinanceHandlers | "staleMs">;
  /** `STALE_FEED_MS` for both clients; default 3000. */
  staleMs?: number;
  /** Window of `price.crypto.twap` (default 60 s, the only one the strategies use). */
  twapWindowSeconds?: number;
  clock?: Clock;
  logger?: WsLogger;
  createPolybolt?: (opts: PolyboltOptions) => PolyboltLike;
  createBinance?: (opts: BinanceFeedOptions) => BinanceLike;
}

interface Entry {
  source: FeedSource;
  symbol: string;
  refs: number;
  /** Subscribed upstream (the first retain after start, or start itself). */
  live: boolean;
  /** PolyBolt subscription key. */
  upstreamKey: string | null;
  value: FeedValue | undefined;
  stale: boolean;
}

const isSource = (s: string): s is FeedSource => (FEED_SOURCES as readonly string[]).includes(s);

/** `polybolt/*` lower case, `binance/*` upper case. */
export function feedSymbol(source: string, symbol: string): string {
  return source.startsWith("binance/") ? symbol.toUpperCase() : symbol.toLowerCase();
}

const keyOf = (source: string, symbol: string) => `${source}|${feedSymbol(source, symbol)}`;

export class ReferenceFeedHub implements FeedHub {
  private readonly clock: Clock;
  private readonly listeners: FeedListener[] = [];
  private readonly entries = new Map<string, Entry>();
  /** PolyBolt subscription key → entry. */
  private readonly byPolyboltKey = new Map<string, Entry>();
  private readonly polybolt: PolyboltLike | null;
  private readonly binance: BinanceLike | null;
  private readonly twapWindow: number;
  private started = false;
  private stopped = false;

  constructor(private readonly opts: FeedHubOptions) {
    this.clock = opts.clock ?? systemClock;
    this.twapWindow = opts.twapWindowSeconds ?? 60;
    const staleMs = opts.staleMs ?? 3_000;
    this.polybolt = opts.polybolt
      ? (opts.createPolybolt ?? ((o) => new PolyboltClient(o)))({
          ...opts.polybolt,
          staleMs,
          onPrice: (p) => this.onPolybolt(p),
          onStale: (keys, stale) => this.onPolyboltStale(keys, stale),
        })
      : null;
    this.binance = opts.binance
      ? (opts.createBinance ?? ((o) => new BinanceFeed(o)))({
          ...opts.binance,
          staleMs,
          onBookTicker: (t) => this.onBookTicker(t),
          onAggTrade: (t) => this.onAggTrade(t),
          onStale: (symbols, stale) => this.onBinanceStale(symbols, stale),
        })
      : null;
  }

  addListener(l: FeedListener): void {
    this.listeners.push(l);
  }

  /** @throws Error for an unknown source. */
  retain(source: string, symbol: string): void {
    if (this.stopped) return;
    if (!isSource(source)) throw new Error(`Unknown feed source ${source}`);
    const key = keyOf(source, symbol);
    let e = this.entries.get(key);
    if (!e) {
      e = {
        source,
        symbol: feedSymbol(source, symbol),
        refs: 0,
        live: false,
        upstreamKey: null,
        value: undefined,
        stale: true,
      };
      this.entries.set(key, e);
    }
    if (e.refs++ === 0 && this.started) this.subscribe(e);
  }

  release(source: string, symbol: string): void {
    const e = this.entries.get(keyOf(source, symbol));
    if (!e || e.refs === 0) return;
    if (--e.refs > 0) return;
    // The client lingers before the venue unsubscribe; the last value stays readable meanwhile.
    this.unsubscribe(e);
  }

  get(source: string, symbol: string): FeedValue | undefined {
    return this.entries.get(keyOf(source, symbol))?.value;
  }

  isStale(source: string, symbol: string): boolean {
    return this.entries.get(keyOf(source, symbol))?.stale ?? true;
  }

  /** Reference count of a feed (used by tests). */
  refs(source: string, symbol: string): number {
    return this.entries.get(keyOf(source, symbol))?.refs ?? 0;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    for (const e of this.entries.values()) if (e.refs > 0) this.subscribe(e);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await Promise.all([this.polybolt?.close(), this.binance?.close()]);
  }

  /* ------------------------------------------------------------ upstream */

  private subscribe(e: Entry): void {
    if (e.live) return;
    try {
      if (e.source.startsWith("polybolt/")) {
        if (!this.polybolt) throw new Error("PolyBolt is not configured");
        const channel = e.source.slice("polybolt/".length);
        const key = this.polybolt.subscribe(channel, this.polyboltFilter(e));
        e.upstreamKey = key;
        this.byPolyboltKey.set(key, e);
      } else {
        if (!this.binance) throw new Error("Binance is not configured");
        this.binance.subscribe(e.symbol, binanceKind(e.source));
      }
      e.live = true;
    } catch (err) {
      // Never delivered → stays stale; strategies see `onDataStale`.
      this.opts.logger?.error(
        { source: e.source, symbol: e.symbol, err: (err as Error).message },
        "feed subscribe failed",
      );
    }
  }

  private unsubscribe(e: Entry): void {
    if (!e.live) return;
    e.live = false;
    if (e.source.startsWith("polybolt/"))
      this.polybolt?.unsubscribe(e.source.slice("polybolt/".length), this.polyboltFilter(e));
    else this.binance?.unsubscribe(e.symbol, binanceKind(e.source));
  }

  private polyboltFilter(e: Entry): PolyboltFilter {
    return e.source === "polybolt/price.crypto.twap"
      ? { symbol: e.symbol, window_seconds: this.twapWindow }
      : { symbol: e.symbol };
  }

  /* ------------------------------------------------------------ events */

  private onPolybolt(p: PolyboltPrice): void {
    const e = this.byPolyboltKey.get(p.key);
    if (e) this.update(e, p.value, p.timestamp, this.clock.now());
  }

  private onBookTicker(t: BinanceBookTicker): void {
    const e = this.entries.get(`binance/bookTicker|${t.symbol}`);
    // Mid of the top of book, half-even at 8 dp; an empty side (0) falls back to the other one.
    const v =
      t.bidPrice > 0n && t.askPrice > 0n
        ? divRound(t.bidPrice + t.askPrice, 2n, "halfEven")
        : t.bidPrice > 0n
          ? t.bidPrice
          : t.askPrice;
    if (e && v > 0n) this.update(e, v, t.receivedAt, t.receivedAt);
  }

  private onAggTrade(t: BinanceAggTrade): void {
    const e = this.entries.get(`binance/aggTrade|${t.symbol}`);
    if (e) this.update(e, t.price, t.tradeTime, t.receivedAt);
  }

  private update(e: Entry, value: bigint, ts: number, receivedAt: number): void {
    const v = (e.value ??= { source: e.source, symbol: e.symbol, value, ts, receivedAt, stale: false });
    v.value = value;
    v.ts = ts;
    v.receivedAt = receivedAt;
    // A value implies fresh data; the client reports the transition itself (before the value).
    if (e.stale) this.setStale(e, false);
    if (e.refs === 0) return;
    for (let i = 0; i < this.listeners.length; i++) {
      try {
        this.listeners[i]!.onFeed(v);
      } catch (err) {
        this.listenerFailed("onFeed", err);
      }
    }
  }

  private onPolyboltStale(keys: string[], stale: boolean): void {
    for (const k of keys) {
      const e = this.byPolyboltKey.get(k);
      if (e) this.setStale(e, stale);
    }
  }

  private onBinanceStale(symbols: string[], stale: boolean): void {
    for (const s of symbols) {
      const sym = s.toUpperCase();
      for (const source of ["binance/bookTicker", "binance/aggTrade"] as const) {
        const e = this.entries.get(`${source}|${sym}`);
        if (e?.live) this.setStale(e, stale);
      }
    }
  }

  private setStale(e: Entry, stale: boolean): void {
    if (e.stale === stale) return;
    e.stale = stale;
    if (e.value) e.value.stale = stale;
    if (e.refs === 0) return;
    for (let i = 0; i < this.listeners.length; i++) {
      try {
        this.listeners[i]!.onStale(e.source, e.symbol, stale);
      } catch (err) {
        this.listenerFailed("onStale", err);
      }
    }
  }

  private listenerFailed(where: string, err: unknown): void {
    this.opts.logger?.error({ where, err: (err as Error)?.message ?? String(err) }, "feed listener failed");
  }
}

const binanceKind = (source: FeedSource): BinanceStreamKind =>
  source === "binance/aggTrade" ? "aggTrade" : "bookTicker";
