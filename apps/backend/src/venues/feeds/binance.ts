import { REF_SCALE } from "@astra/shared";
import { decOfRound } from "../json.js";
import { DropReporter, ResilientWs, type WsLogger, type WsTuning } from "../ws/resilient-ws.js";
import { LingeringInterest } from "./interest.js";
import { StalenessTracker } from "./staleness.js";

/**
 * Binance spot reference feed (`BINANCE_WS_URL`) over the combined stream endpoint
 * `/stream?streams=btcusdt@bookTicker/...` (derived from the configured `/ws` base URL).
 *
 * - `bookTicker` → best bid/ask at REF_SCALE (8 dp); optional `aggTrade`.
 * - Streams are lazy and ref-counted with a 60 s linger; on a live connection they change through
 *   `SUBSCRIBE` / `UNSUBSCRIBE` (at most one of each per 500 ms, under the 5 msg/s limit); with no stream
 *   left the connection is closed.
 * - Binance drops connections after 24 h: every `rotateMs` (23 h) a second connection is opened and the
 *   old one closed `overlapMs` after the new one is up. Duplicates from the overlap are dropped by the
 *   update id `u` (bookTicker) / aggregate id `a` (aggTrade).
 * - `lastUpdateMs(symbol)` / `onStale` via `STALE_FEED_MS`.
 */

export const BINANCE_DEFAULT_URL = "wss://stream.binance.com:9443/ws";

export type BinanceStreamKind = "bookTicker" | "aggTrade";

export interface BinanceBookTicker {
  /** Upper case, e.g. `BTCUSDT`. */
  symbol: string;
  updateId: bigint;
  bidPrice: bigint;
  bidQty: bigint;
  askPrice: bigint;
  askQty: bigint;
  /** Local receive time, unix ms (spot bookTicker carries no event time). */
  receivedAt: number;
}

export interface BinanceAggTrade {
  symbol: string;
  aggId: bigint;
  price: bigint;
  qty: bigint;
  /** Unix ms. */
  tradeTime: number;
  eventTime: number;
  buyerIsMaker: boolean;
  receivedAt: number;
}

export interface BinanceFeedOptions extends WsTuning {
  /** `BINANCE_WS_URL` (a `/ws` or `/stream` base). */
  url?: string;
  lingerMs?: number;
  /** `STALE_FEED_MS`. */
  staleMs?: number;
  /** Proactive reconnect period (Binance cuts connections at 24 h). */
  rotateMs?: number;
  /** How long the old and the new connection run side by side. */
  overlapMs?: number;
  /** Minimum spacing of SUBSCRIBE / UNSUBSCRIBE frames per connection. */
  opSpacingMs?: number;
  onBookTicker?: (t: BinanceBookTicker) => void;
  onAggTrade?: (t: BinanceAggTrade) => void;
  /** Keys are lower-case symbols. */
  onStale?: (symbols: string[], stale: boolean) => void;
}

/** `wss://host:9443/ws` → `wss://host:9443/stream?streams=a/b` (stream names are not escaped). */
export function binanceStreamUrl(base: string, streams: readonly string[]): string {
  const u = new URL(base);
  u.search = "";
  u.hash = "";
  const path = u.pathname.replace(/\/+$/, "");
  u.pathname = /\/(ws|stream)$/.test(path) ? path.replace(/\/(ws|stream)$/, "/stream") : `${path}/stream`;
  return `${u.toString()}?streams=${streams.join("/")}`;
}

export const streamName = (symbol: string, kind: BinanceStreamKind) => `${symbol.toLowerCase()}@${kind}`;

interface Conn {
  ws: ResilientWs;
  /** Streams this connection is (or will be, via its URL) subscribed to. */
  streams: Set<string>;
  flushTimer: NodeJS.Timeout | undefined;
  lastOpAt: number;
  rotateTimer: NodeJS.Timeout | undefined;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const dec8 = (v: unknown) => decOfRound(v, REF_SCALE, "halfEven");

export class BinanceFeed {
  private readonly base: string;
  private readonly interest: LingeringInterest<null>;
  private readonly staleness: StalenessTracker;
  private readonly logger: WsLogger | undefined;
  private readonly drops: DropReporter;
  private readonly rotateMs: number;
  private readonly overlapMs: number;
  private readonly opSpacing: number;
  private active: Conn | null = null;
  private retiring: Conn | null = null;
  private retireTimer: NodeJS.Timeout | undefined;
  private slot = 0;
  private opId = 0;
  private closed = false;
  private readonly lastU = new Map<string, bigint>();
  private readonly lastA = new Map<string, bigint>();

  constructor(private readonly opts: BinanceFeedOptions = {}) {
    this.base = opts.url ?? BINANCE_DEFAULT_URL;
    this.logger = opts.logger;
    this.drops = new DropReporter("binance", opts.logger, opts.metrics);
    this.rotateMs = opts.rotateMs ?? 23 * 3_600_000;
    this.overlapMs = opts.overlapMs ?? 10_000;
    this.opSpacing = opts.opSpacingMs ?? 500;
    this.staleness = new StalenessTracker({ staleMs: opts.staleMs, onChange: opts.onStale });
    this.interest = new LingeringInterest<null>({
      lingerMs: opts.lingerMs,
      onAdd: (stream) => {
        this.staleness.track(stream.split("@")[0]!);
        this.changed();
      },
      onRemove: (stream) => {
        const sym = stream.split("@")[0]!;
        if (!this.wantedStreams().some((s) => s.startsWith(`${sym}@`))) {
          this.staleness.delete(sym);
          this.lastU.delete(sym);
          this.lastA.delete(sym);
        }
        this.changed();
      },
    });
  }

  /** Adds a reference to `symbol@kind`; connects on first use. */
  subscribe(symbol: string, kind: BinanceStreamKind = "bookTicker"): void {
    if (this.closed) throw new Error("BinanceFeed is closed");
    this.interest.acquire(streamName(symbol, kind), null);
  }

  /** Drops a reference; the upstream unsubscribe follows after the linger period. */
  unsubscribe(symbol: string, kind: BinanceStreamKind = "bookTicker"): void {
    this.interest.release(streamName(symbol, kind));
  }

  wantedStreams(): string[] {
    return this.interest.entriesList().map(([k]) => k);
  }

  /** Streams the live connection is subscribed to (diagnostics / tests). */
  activeStreams(): string[] {
    return this.active ? [...this.active.streams] : [];
  }

  get connected(): boolean {
    return this.active?.ws.isOpen ?? false;
  }

  /** Last message time (local ms) for `symbol`, `null` if none yet. */
  lastUpdateMs(symbol: string): number | null {
    const t = this.staleness.lastUpdateMs(symbol.toLowerCase());
    return t === null || t === -Infinity ? null : t;
  }

  isStale(symbol: string): boolean {
    return this.staleness.isStale(symbol.toLowerCase());
  }

  /** Starts a proactive rotation now (normally driven by `rotateMs`). */
  rotate(): void {
    const old = this.active;
    if (!old || this.closed || this.retiring) return;
    this.logger?.info({ ws: old.ws.name }, "binance proactive reconnect");
    const next = this.newConn();
    this.retiring = old;
    this.active = next;
    clearTimeout(old.rotateTimer);
    next.ws.start();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.interest.clear();
    this.staleness.stop();
    clearTimeout(this.retireTimer);
    const conns = [this.active, this.retiring].filter((c): c is Conn => c !== null);
    this.active = this.retiring = null;
    await Promise.all(conns.map((c) => this.dispose(c)));
  }

  /* ------------------------------------------------------------ connections */

  private changed(): void {
    if (this.closed) return;
    const wanted = this.wantedStreams();
    if (wanted.length === 0) {
      const conns = [this.active, this.retiring].filter((c): c is Conn => c !== null);
      this.active = this.retiring = null;
      clearTimeout(this.retireTimer);
      this.staleness.stop();
      for (const c of conns) void this.dispose(c);
      return;
    }
    if (!this.active) {
      this.active = this.newConn();
      this.active.ws.start();
      this.staleness.start();
      return;
    }
    this.scheduleFlush(this.active);
  }

  private newConn(): Conn {
    const name = `binance:${this.slot++ % 2 === 0 ? "a" : "b"}`;
    const conn: Conn = { streams: new Set(), flushTimer: undefined, lastOpAt: 0, rotateTimer: undefined } as Conn;
    conn.ws = new ResilientWs({
      name,
      url: () => {
        conn.streams = new Set(this.wantedStreams());
        return binanceStreamUrl(this.base, [...conn.streams]);
      },
      keepalive: this.opts.keepalive ?? { kind: "frames", silenceMs: 60_000 },
      backoff: this.opts.backoff,
      connectTimeoutMs: this.opts.connectTimeoutMs,
      createSocket: this.opts.createSocket,
      random: this.opts.random,
      logger: this.opts.logger,
      metrics: this.opts.metrics,
      onOpen: () => this.onConnOpen(conn),
      onClose: () => {
        clearTimeout(conn.flushTimer);
        conn.flushTimer = undefined;
        clearTimeout(conn.rotateTimer);
      },
      onJson: (v) => this.onJson(conn, v),
    });
    return conn;
  }

  private onConnOpen(conn: Conn): void {
    if (conn === this.active) {
      clearTimeout(conn.rotateTimer);
      conn.rotateTimer = setTimeout(() => this.rotate(), this.rotateMs);
      conn.rotateTimer.unref();
      const old = this.retiring;
      if (old) {
        clearTimeout(this.retireTimer);
        this.retireTimer = setTimeout(() => {
          if (this.retiring === old) this.retiring = null;
          void this.dispose(old);
        }, this.overlapMs);
        this.retireTimer.unref();
      }
    }
    // Streams wanted since the URL was built.
    this.scheduleFlush(conn);
  }

  private async dispose(conn: Conn): Promise<void> {
    clearTimeout(conn.flushTimer);
    clearTimeout(conn.rotateTimer);
    await conn.ws.close();
  }

  /** Brings the connection's streams in line with the wanted set; one SUBSCRIBE and one UNSUBSCRIBE at most. */
  private scheduleFlush(conn: Conn): void {
    if (conn.flushTimer || !conn.ws.isOpen) return;
    const wait = Math.max(0, conn.lastOpAt + this.opSpacing - Date.now());
    conn.flushTimer = setTimeout(() => {
      conn.flushTimer = undefined;
      if (!conn.ws.isOpen || conn !== this.active) return;
      const wanted = new Set(this.wantedStreams());
      const add = [...wanted].filter((s) => !conn.streams.has(s));
      const drop = [...conn.streams].filter((s) => !wanted.has(s));
      if (add.length === 0 && drop.length === 0) return;
      if (drop.length) conn.ws.send(JSON.stringify({ method: "UNSUBSCRIBE", params: drop, id: ++this.opId }));
      if (add.length) conn.ws.send(JSON.stringify({ method: "SUBSCRIBE", params: add, id: ++this.opId }));
      for (const s of drop) conn.streams.delete(s);
      for (const s of add) conn.streams.add(s);
      conn.lastOpAt = Date.now();
    }, wait);
  }

  /* ------------------------------------------------------------ inbound */

  private onJson(conn: Conn, v: unknown): void {
    if (!isObj(v)) return;
    if ("result" in v || "error" in v) {
      if (isObj(v.error))
        this.logger?.warn({ ws: conn.ws.name, id: v.id, code: v.error.code, msg: v.error.msg }, "binance op rejected");
      return;
    }
    const data = isObj(v.data) ? v.data : v;
    const stream = typeof v.stream === "string" ? v.stream : "";
    try {
      if (stream.endsWith("@bookTicker") || (data.u !== undefined && data.b !== undefined && data.e === undefined))
        this.onBookTicker(data);
      else if (data.e === "aggTrade") this.onAggTrade(conn, data);
    } catch (err) {
      this.drops.drop({ conn: conn.ws.name, stream, err: (err as Error).message }, "binance message dropped");
    }
  }

  private onBookTicker(d: Obj): void {
    const symbol = String(d.s);
    const sym = symbol.toLowerCase();
    if (!this.interest.has(streamName(sym, "bookTicker"))) return;
    const updateId = BigInt(d.u as number | string);
    const last = this.lastU.get(sym);
    if (last !== undefined && updateId <= last) return;
    const receivedAt = Date.now();
    // Parsed before any state changes: an unreadable message must not make the feed look fresh.
    const ticker: BinanceBookTicker = {
      symbol,
      updateId,
      bidPrice: dec8(d.b),
      bidQty: dec8(d.B),
      askPrice: dec8(d.a),
      askQty: dec8(d.A),
      receivedAt,
    };
    this.lastU.set(sym, updateId);
    this.staleness.touch(sym, receivedAt);
    this.opts.onBookTicker?.(ticker);
  }

  private onAggTrade(conn: Conn, d: Obj): void {
    const symbol = String(d.s);
    const sym = symbol.toLowerCase();
    if (!this.interest.has(streamName(sym, "aggTrade"))) return;
    const aggId = BigInt(d.a as number | string);
    const last = this.lastA.get(sym);
    if (last !== undefined && aggId <= last) return;
    const receivedAt = Date.now();
    const eventTime = Number(d.E);
    const trade: BinanceAggTrade = {
      symbol,
      aggId,
      price: dec8(d.p),
      qty: dec8(d.q),
      tradeTime: Number(d.T),
      eventTime,
      buyerIsMaker: d.m === true,
      receivedAt,
    };
    this.lastA.set(sym, aggId);
    this.staleness.touch(sym, receivedAt);
    conn.ws.observeLag(eventTime);
    this.opts.onAggTrade?.(trade);
  }
}
