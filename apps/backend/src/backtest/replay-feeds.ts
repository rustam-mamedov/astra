import { REF_SCALE } from "@astra/shared";
import type { BinanceLike, PolyboltLike } from "../engine/marketdata/feeds.js";
import type { BinanceFeedOptions } from "../venues/feeds/binance.js";
import {
  subscriptionKey,
  type PolyboltFilter,
  type PolyboltOptions,
  type PolyboltPoint,
} from "../venues/feeds/polybolt.js";
import { StalenessTracker } from "../venues/feeds/staleness.js";
import { decOfRound } from "../venues/json.js";

/**
 * Reference feeds of a backtest: the recorded `polybolt` / `binance` frames handed to
 * the production `ReferenceFeedHub` through its `createPolybolt` / `createBinance` seams. The fakes parse the frames
 * the way the clients do (`full_accuracy_value` / Binance decimals at 8 dp, half-even; the same dedupe of
 * Binance update ids) and keep the clients' `STALE_FEED_MS` tracker on the virtual clock — the driver calls
 * `check()` once per virtual second (the clients check every `staleMs / 3`).
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const dec8 = (v: unknown) => decOfRound(v, REF_SCALE, "halfEven");

function pointOf(p: Obj): PolyboltPoint {
  const timestamp = typeof p.timestamp === "number" ? p.timestamp : Number(p.timestamp);
  if (!Number.isFinite(timestamp)) throw new TypeError("bad point timestamp");
  return { timestamp, value: dec8(p.full_accuracy_value ?? p.value) };
}

export class ReplayPolybolt implements PolyboltLike {
  private readonly subs = new Map<string, { channel: string; filter: PolyboltFilter }>();
  private readonly staleness: StalenessTracker;
  private seq = 0;

  constructor(
    private readonly o: PolyboltOptions,
    now: () => number,
  ) {
    this.staleness = new StalenessTracker({
      staleMs: o.staleMs,
      now,
      onChange: (keys, stale) => o.onStale?.(keys, stale),
    });
  }

  subscribe(channel: string, filter: PolyboltFilter): string {
    const key = subscriptionKey(channel, filter);
    this.subs.set(key, { channel, filter });
    this.staleness.track(key);
    return key;
  }

  unsubscribe(channel: string, filter: PolyboltFilter): void {
    const key = subscriptionKey(channel, filter);
    this.subs.delete(key);
    this.staleness.delete(key);
  }

  check(): void {
    this.staleness.check();
  }

  /** A recorded `{v, channel, seq, ts, snapshot?, payload}` frame. */
  dispatch(m: unknown): void {
    if (!isObj(m) || typeof m.channel !== "string" || !isObj(m.payload)) return;
    const payload = m.payload;
    if (typeof payload.symbol !== "string") return;
    const channel = m.channel;
    const symbol = payload.symbol.toLowerCase();
    const windowSeconds = payload.window_seconds === undefined ? null : Number(payload.window_seconds);
    const key = this.keyFor(channel, symbol, windowSeconds);
    if (!key) return;
    const snapshot = m.snapshot === true;
    const history = snapshot ? (Array.isArray(payload.data) ? payload.data.filter(isObj).map(pointOf) : []) : [];
    const point = snapshot ? history[history.length - 1] : pointOf(payload);
    if (!point) return;
    this.staleness.touch(key);
    this.o.onPrice?.({
      ...point,
      key,
      channel,
      symbol,
      windowSeconds,
      receivedAt: typeof payload.received_at === "number" ? payload.received_at : null,
      carriedForward: typeof payload.is_carried_forward === "boolean" ? payload.is_carried_forward : null,
      snapshot,
      history,
      seq: typeof m.seq === "number" ? m.seq : ++this.seq,
      ts: typeof m.ts === "number" ? m.ts : point.timestamp,
    });
  }

  private keyFor(channel: string, symbol: string, windowSeconds: number | null): string | null {
    for (const [key, sub] of this.subs) {
      if (sub.channel !== channel || sub.filter.symbol !== symbol) continue;
      const w = sub.filter.window_seconds;
      if (w !== undefined && windowSeconds !== null && Number(w) !== windowSeconds) continue;
      return key;
    }
    return null;
  }

  async close(): Promise<void> {
    this.subs.clear();
  }
}

export class ReplayBinance implements BinanceLike {
  private readonly streams = new Set<string>();
  private readonly lastU = new Map<string, bigint>();
  private readonly lastA = new Map<string, bigint>();
  private readonly staleness: StalenessTracker;

  constructor(
    private readonly o: BinanceFeedOptions,
    private readonly now: () => number,
  ) {
    this.staleness = new StalenessTracker({
      staleMs: o.staleMs,
      now,
      onChange: (keys, stale) => o.onStale?.(keys, stale),
    });
  }

  subscribe(symbol: string, kind: "bookTicker" | "aggTrade" = "bookTicker"): void {
    const sym = symbol.toLowerCase();
    this.streams.add(`${sym}@${kind}`);
    this.staleness.track(sym);
  }

  unsubscribe(symbol: string, kind: "bookTicker" | "aggTrade" = "bookTicker"): void {
    const sym = symbol.toLowerCase();
    this.streams.delete(`${sym}@${kind}`);
    if (!this.streams.has(`${sym}@bookTicker`) && !this.streams.has(`${sym}@aggTrade`)) this.staleness.delete(sym);
  }

  check(): void {
    this.staleness.check();
  }

  /** A recorded combined-stream frame `{stream, data}` (or a bare payload). */
  dispatch(v: unknown): void {
    if (!isObj(v)) return;
    const d = isObj(v.data) ? v.data : v;
    const stream = typeof v.stream === "string" ? v.stream : "";
    const symbol = String(d.s);
    const sym = symbol.toLowerCase();
    const receivedAt = this.now();
    if (stream.endsWith("@bookTicker") || (d.u !== undefined && d.b !== undefined && d.e === undefined)) {
      if (!this.streams.has(`${sym}@bookTicker`)) return;
      const updateId = BigInt(d.u as number | string);
      const last = this.lastU.get(sym);
      if (last !== undefined && updateId <= last) return;
      this.lastU.set(sym, updateId);
      this.staleness.touch(sym, receivedAt);
      this.o.onBookTicker?.({
        symbol,
        updateId,
        bidPrice: dec8(d.b),
        bidQty: dec8(d.B),
        askPrice: dec8(d.a),
        askQty: dec8(d.A),
        receivedAt,
      });
    } else if (d.e === "aggTrade") {
      if (!this.streams.has(`${sym}@aggTrade`)) return;
      const aggId = BigInt(d.a as number | string);
      const last = this.lastA.get(sym);
      if (last !== undefined && aggId <= last) return;
      this.lastA.set(sym, aggId);
      this.staleness.touch(sym, receivedAt);
      this.o.onAggTrade?.({
        symbol,
        aggId,
        price: dec8(d.p),
        qty: dec8(d.q),
        tradeTime: Number(d.T),
        eventTime: Number(d.E),
        buyerIsMaker: d.m === true,
        receivedAt,
      });
    }
  }

  async close(): Promise<void> {
    this.streams.clear();
  }
}
