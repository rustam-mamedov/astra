import { decOf, toMs } from "../json.js";
import { TICK_SIZES, type BookLevel, type Hex, type OrderBookSnapshot, type Side, type TickSize } from "../types.js";
import { CLOB_KEEPALIVE, DropReporter, ResilientWs, frameReceivedNs, type WsTuning } from "../ws/resilient-ws.js";

/**
 * CLOB market channel: sharded connections (`WS_MAX_ASSETS_PER_CONN`), a local
 * L2 book per asset from `book` snapshots and `price_change` deltas, stale tracking across reconnects and
 * a resync hook when the local book disagrees with the venue.
 *
 * Consistency: the venue `hash` cannot be recomputed locally (the algorithm is not published; sha1 of the
 * summary JSON does not match), so it is only stored. The check is `best_bid` / `best_ask`, which every
 * `price_change` entry and every `best_bid_ask` event carries: a mismatch with the local book, or a delta
 * for an asset without a snapshot, marks the asset out of sync (and stale) and calls `resync(assetId)`;
 * the caller fetches `GET /book?token_id=` and the result goes through `applySnapshot` (or is returned
 * from the hook). A fresh WS `book` also restores sync.
 */

export interface PriceChange {
  assetId: string;
  price: bigint;
  /** New aggregate size at `price`; 0 = level removed. */
  size: bigint;
  side: Side;
  hash: string | null;
  bestBid: bigint | null;
  bestAsk: bigint | null;
}

export interface PriceChangeEvent {
  market: Hex;
  timestamp: number | null;
  changes: PriceChange[];
}

export interface LastTradePriceEvent {
  market: Hex;
  assetId: string;
  price: bigint;
  size: bigint | null;
  side: Side;
  feeRateBps: number | null;
  timestamp: number | null;
  transactionHash: Hex | null;
}

export interface TickSizeChangeEvent {
  market: Hex;
  assetId: string;
  oldTickSize: TickSize | null;
  newTickSize: TickSize | null;
  /** As sent, in case it is not one of `TICK_SIZES`. */
  rawNewTickSize: string;
  timestamp: number | null;
}

export interface BestBidAskEvent {
  market: Hex;
  assetId: string;
  bestBid: bigint | null;
  bestAsk: bigint | null;
  spread: bigint | null;
  timestamp: number | null;
}

export interface NewMarketEvent {
  id: string;
  conditionId: Hex;
  question: string | null;
  slug: string | null;
  assetIds: string[];
  outcomes: string[];
  active: boolean | null;
  tickSize: TickSize | null;
  feesEnabled: boolean | null;
  eventSlug: string | null;
  timestamp: number | null;
  /** The whole message (fee schedule, tags, description …). */
  raw: Record<string, unknown>;
}

export interface MarketResolvedEvent {
  id: string | null;
  market: Hex;
  assetIds: string[];
  winningAssetId: string | null;
  winningOutcome: string | null;
  timestamp: number | null;
}

export type OutOfSyncReason = "no_snapshot" | "best_mismatch" | "snapshot_timeout";

export interface MarketWsHandlers {
  onBook?: (book: OrderBookSnapshot) => void;
  onPriceChange?: (ev: PriceChangeEvent) => void;
  onLastTradePrice?: (ev: LastTradePriceEvent) => void;
  onTickSizeChange?: (ev: TickSizeChangeEvent) => void;
  onBestBidAsk?: (ev: BestBidAskEvent) => void;
  onNewMarket?: (ev: NewMarketEvent) => void;
  onMarketResolved?: (ev: MarketResolvedEvent) => void;
  /** Stale transitions: from subscribe / disconnect / out-of-sync until a snapshot arrives. */
  onStale?: (assetIds: string[], stale: boolean) => void;
  onOutOfSync?: (assetId: string, reason: OutOfSyncReason) => void;
}

export interface MarketWsOptions extends WsTuning, MarketWsHandlers {
  url: string;
  /** `WS_MAX_ASSETS_PER_CONN`. */
  maxAssetsPerConn?: number;
  /**
   * Called when an asset is out of sync: fetch `GET /book?token_id=`; a returned snapshot is applied
   * (same as `applySnapshot`). At most one call per asset in flight and one per `resyncMinIntervalMs`.
   */
  resync?: (assetId: string) => Promise<OrderBookSnapshot | null | undefined | void> | void;
  resyncMinIntervalMs?: number;
  /** After every JSON frame and all handlers it triggered: the frame's receive time (`frameReceivedNs`). */
  onFrameDone?: (rxNs: bigint) => void;
  /** Cap of the retry backoff while an asset stays out of sync (doubles from `resyncMinIntervalMs`). */
  resyncMaxIntervalMs?: number;
  /**
   * After (re)subscribing, deltas that arrive before the snapshot are dropped for this long; an asset
   * still without a snapshot afterwards is resynced.
   */
  snapshotGraceMs?: number;
  /**
   * A venue best bid/ask that disagrees with the local book marks it out of sync only if it still disagrees this
   * long after: `best_bid_ask` arrives before the `price_change` it reflects, and every `price_change` of one
   * match carries the best prices after the whole match.
   */
  bestMismatchGraceMs?: number;
}

/* ---------------------------------------------------------------- L2 book */

/** Price-level book: price micros → size micros, with cached best prices. */
export class L2Book {
  readonly bids = new Map<bigint, bigint>();
  readonly asks = new Map<bigint, bigint>();
  private bb: bigint | null | undefined = null;
  private ba: bigint | null | undefined = null;

  replace(bids: readonly BookLevel[], asks: readonly BookLevel[]): void {
    this.bids.clear();
    this.asks.clear();
    for (const l of bids) if (l.size > 0n) this.bids.set(l.price, l.size);
    for (const l of asks) if (l.size > 0n) this.asks.set(l.price, l.size);
    this.bb = undefined;
    this.ba = undefined;
  }

  /** `BUY` = bid side. Size 0 removes the level. */
  set(side: Side, price: bigint, size: bigint): void {
    const m = side === "BUY" ? this.bids : this.asks;
    if (size <= 0n) {
      m.delete(price);
      if (side === "BUY" ? this.bb === price : this.ba === price) this.dirty(side);
      return;
    }
    m.set(price, size);
    if (side === "BUY") {
      if (this.bb !== undefined && (this.bb === null || price > this.bb)) this.bb = price;
    } else if (this.ba !== undefined && (this.ba === null || price < this.ba)) this.ba = price;
  }

  bestBid(): bigint | null {
    if (this.bb === undefined) this.bb = extreme(this.bids, (a, b) => a > b);
    return this.bb;
  }

  bestAsk(): bigint | null {
    if (this.ba === undefined) this.ba = extreme(this.asks, (a, b) => a < b);
    return this.ba;
  }

  /** Bids descending, asks ascending. */
  levels(side: Side): BookLevel[] {
    const m = side === "BUY" ? this.bids : this.asks;
    const out = [...m].map(([price, size]) => ({ price, size }));
    return out.sort((x, y) => (side === "BUY" ? cmp(y.price, x.price) : cmp(x.price, y.price)));
  }

  private dirty(side: Side): void {
    if (side === "BUY") this.bb = undefined;
    else this.ba = undefined;
  }
}

/** Price 1 in micros: the upper price bound, reported as the best ask of an empty side. */
const PRICE_ONE = 1_000_000n;
const cmp = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

function extreme(m: Map<bigint, bigint>, better: (a: bigint, b: bigint) => boolean): bigint | null {
  let best: bigint | null = null;
  for (const p of m.keys()) if (best === null || better(p, best)) best = p;
  return best;
}

/* ---------------------------------------------------------------- parsing helpers */

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const strOrNull = (v: unknown): string | null =>
  typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : null;
const hexOrNull = (v: unknown): Hex | null => (typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v) ? (v as Hex) : null);
const optDec = (v: unknown): bigint | null => (v === null || v === undefined || v === "" ? null : decOf(v));
const strArray = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const boolOrNull = (v: unknown): boolean | null =>
  typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : null;

function sideOf(v: unknown): Side {
  const s = typeof v === "string" ? v.toUpperCase() : "";
  if (s !== "BUY" && s !== "SELL") throw new TypeError(`Invalid side ${String(v)}`);
  return s;
}

const TICK_MICROS = new Map(TICK_SIZES.map((t) => [decOf(t), t] as const));

/** `"0.010"` / `0.01` → `"0.01"`; `null` when not a known tick size. */
export function tickSizeOf(v: unknown): TickSize | null {
  if (v === null || v === undefined || v === "") return null;
  try {
    return TICK_MICROS.get(decOf(v)) ?? null;
  } catch {
    return null;
  }
}

function levelsOf(v: unknown): BookLevel[] {
  if (!Array.isArray(v)) return [];
  const out: BookLevel[] = [];
  for (const l of v) {
    if (!isObj(l)) continue;
    const size = decOf(l.size);
    if (size > 0n) out.push({ price: decOf(l.price), size });
  }
  return out;
}

/** A `book` event or a `GET /book` body → snapshot (levels sorted best first). */
export function parseBookSnapshot(m: Obj): OrderBookSnapshot {
  const book = new L2Book();
  book.replace(levelsOf(m.bids), levelsOf(m.asks));
  return {
    assetId: String(m.asset_id ?? m.token_id),
    market: String(m.market) as Hex,
    bids: book.levels("BUY"),
    asks: book.levels("SELL"),
    hash: strOrNull(m.hash),
    timestamp: toMs(m.timestamp) ?? Date.now(),
    tickSize: tickSizeOf(m.tick_size),
    minOrderSize: optDec(m.min_order_size),
  };
}

/* ---------------------------------------------------------------- event parsers (also the backtest replay) */

/** The changes of a `price_change` event (non-object entries skipped). */
export function parsePriceChanges(m: Obj): PriceChange[] {
  const raw = Array.isArray(m.price_changes) ? m.price_changes : [];
  const changes: PriceChange[] = [];
  for (const c of raw) {
    if (!isObj(c)) continue;
    changes.push({
      assetId: String(c.asset_id ?? c.token_id),
      price: decOf(c.price),
      size: decOf(c.size),
      side: sideOf(c.side),
      hash: strOrNull(c.hash),
      bestBid: optDec(c.best_bid),
      bestAsk: optDec(c.best_ask),
    });
  }
  return changes;
}

export function parseLastTradePrice(m: Obj): LastTradePriceEvent {
  return {
    market: String(m.market) as Hex,
    assetId: String(m.asset_id ?? m.token_id),
    price: decOf(m.price),
    size: optDec(m.size),
    side: sideOf(m.side),
    feeRateBps: m.fee_rate_bps === undefined || m.fee_rate_bps === "" ? null : Number(m.fee_rate_bps),
    timestamp: toMs(m.timestamp),
    transactionHash: hexOrNull(m.transaction_hash),
  };
}

export function parseTickSizeChange(m: Obj): TickSizeChangeEvent {
  return {
    market: String(m.market) as Hex,
    assetId: String(m.asset_id ?? m.token_id),
    oldTickSize: tickSizeOf(m.old_tick_size),
    newTickSize: tickSizeOf(m.new_tick_size),
    rawNewTickSize: String(m.new_tick_size),
    timestamp: toMs(m.timestamp),
  };
}

export function parseMarketResolved(m: Obj): MarketResolvedEvent {
  return {
    id: strOrNull(m.id),
    market: String(m.market ?? m.condition_id) as Hex,
    assetIds: strArray(m.assets_ids ?? m.asset_ids ?? m.token_ids),
    winningAssetId: strOrNull(m.winning_asset_id ?? m.winning_token_id),
    winningOutcome: strOrNull(m.winning_outcome),
    timestamp: toMs(m.timestamp),
  };
}

/* ---------------------------------------------------------------- client */

interface AssetState {
  shard: Shard;
  book: L2Book;
  hasBook: boolean;
  market: Hex | null;
  hash: string | null;
  timestamp: number;
  tickSize: TickSize | null;
  minOrderSize: bigint | null;
  synced: boolean;
  /** `onOutOfSync` already reported since the last snapshot. */
  oos: boolean;
  stale: boolean;
  awaitingSince: number;
  resyncPending: boolean;
  lastResyncAt: number;
  /** Consecutive resyncs that did not bring the asset back in sync (backoff exponent). */
  resyncAttempts: number;
  /** Next resync while the asset is out of sync: nothing else may arrive on a quiet market. */
  resyncTimer: NodeJS.Timeout | undefined;
  /** Latest venue-reported best prices (`null` = not reported since the last snapshot). */
  venueBid: bigint | null;
  venueAsk: bigint | null;
  /** Armed while the local book disagrees with `venueBid` / `venueAsk`. */
  mismatchTimer: NodeJS.Timeout | undefined;
}

interface Shard {
  id: number;
  ws: ResilientWs;
  /** Bumped on every close: a REST resync started on an earlier connection is discarded. */
  epoch: number;
  assets: Set<string>;
  graceTimer: NodeJS.Timeout | undefined;
}

export class MarketWs {
  private readonly shards: Shard[] = [];
  private readonly assets = new Map<string, AssetState>();
  private readonly max: number;
  private readonly grace: number;
  private readonly mismatchGrace: number;
  private readonly drops: DropReporter;
  private closed = false;

  constructor(private readonly opts: MarketWsOptions) {
    this.drops = new DropReporter("market", opts.logger, opts.metrics);
    this.max = opts.maxAssetsPerConn ?? 200;
    this.grace = opts.snapshotGraceMs ?? 3_000;
    this.mismatchGrace = opts.bestMismatchGraceMs ?? 1_000;
  }

  /** Subscribes new assets (already subscribed ones are ignored); they are stale until their snapshot. */
  subscribe(assetIds: Iterable<string>): void {
    if (this.closed) throw new Error("MarketWs is closed");
    const added = new Map<Shard, string[]>();
    const now = Date.now();
    for (const id of new Set(assetIds)) {
      if (this.assets.has(id)) continue;
      const shard = this.shards.find((s) => s.assets.size < this.max) ?? this.newShard();
      shard.assets.add(id);
      this.assets.set(id, {
        shard,
        book: new L2Book(),
        hasBook: false,
        market: null,
        hash: null,
        timestamp: 0,
        tickSize: null,
        minOrderSize: null,
        synced: false,
        oos: false,
        stale: true,
        awaitingSince: now,
        resyncPending: false,
        lastResyncAt: 0,
        resyncAttempts: 0,
        resyncTimer: undefined,
        venueBid: null,
        venueAsk: null,
        mismatchTimer: undefined,
      });
      const list = added.get(shard) ?? [];
      list.push(id);
      added.set(shard, list);
    }
    for (const [shard, ids] of added) {
      if (shard.ws.state === "idle") shard.ws.start();
      else if (shard.ws.isOpen) {
        for (const chunk of chunks(ids))
          shard.ws.send(JSON.stringify({ operation: "subscribe", assets_ids: chunk, custom_feature_enabled: true }));
        this.armGrace(shard);
      }
      // Otherwise the next `onOpen` subscribes the whole shard.
    }
    const all = [...added.values()].flat();
    if (all.length) this.opts.onStale?.(all, true);
  }

  /** Unsubscribes without reconnecting; an emptied shard is closed. */
  unsubscribe(assetIds: Iterable<string>): void {
    const removed = new Map<Shard, string[]>();
    for (const id of new Set(assetIds)) {
      const st = this.assets.get(id);
      if (!st) continue;
      clearTimeout(st.resyncTimer);
      clearTimeout(st.mismatchTimer);
      this.assets.delete(id);
      st.shard.assets.delete(id);
      const list = removed.get(st.shard) ?? [];
      list.push(id);
      removed.set(st.shard, list);
    }
    for (const [shard, ids] of removed) {
      if (shard.assets.size === 0) {
        this.dropShard(shard);
        continue;
      }
      if (shard.ws.isOpen)
        for (const chunk of chunks(ids)) shard.ws.send(JSON.stringify({ operation: "unsubscribe", assets_ids: chunk }));
    }
  }

  /**
   * Applies a REST `GET /book` result (resync). Ignored when older than an in-sync local book, and while the
   * shard is disconnected: without deltas the book stays stale until the connection is back.
   */
  applySnapshot(snap: OrderBookSnapshot): boolean {
    const st = this.assets.get(snap.assetId);
    if (!st || !st.shard.ws.isOpen) return false;
    if (st.synced && st.hasBook && snap.timestamp < st.timestamp) return false;
    this.installSnapshot(snap.assetId, st, snap);
    return true;
  }

  subscribed(): string[] {
    return [...this.assets.keys()];
  }

  isSubscribed(assetId: string): boolean {
    return this.assets.has(assetId);
  }

  isStale(assetId: string): boolean {
    return this.assets.get(assetId)?.stale ?? true;
  }

  isSynced(assetId: string): boolean {
    return this.assets.get(assetId)?.synced ?? false;
  }

  /** Best levels of the local book (possibly stale — check `stale`). */
  best(assetId: string): { bid: BookLevel | null; ask: BookLevel | null; stale: boolean } | null {
    const st = this.assets.get(assetId);
    if (!st || !st.hasBook) return null;
    const b = st.book.bestBid();
    const a = st.book.bestAsk();
    return {
      bid: b === null ? null : { price: b, size: st.book.bids.get(b) ?? 0n },
      ask: a === null ? null : { price: a, size: st.book.asks.get(a) ?? 0n },
      stale: st.stale,
    };
  }

  /**
   * The live local book (not a copy), `null` before the first snapshot. It is mutated in place by later
   * events and replaced by a new object after an unsubscribe / subscribe: do not keep it across those.
   */
  bookOf(assetId: string): L2Book | null {
    const st = this.assets.get(assetId);
    return st?.hasBook ? st.book : null;
  }

  snapshot(assetId: string): OrderBookSnapshot | null {
    const st = this.assets.get(assetId);
    if (!st || !st.hasBook) return null;
    return {
      assetId,
      market: st.market ?? ("0x" as Hex),
      bids: st.book.levels("BUY"),
      asks: st.book.levels("SELL"),
      hash: st.hash,
      timestamp: st.timestamp,
      tickSize: st.tickSize,
      minOrderSize: st.minOrderSize,
    };
  }

  /** Number of open-or-connecting connections (shards). */
  get shardCount(): number {
    return this.shards.length;
  }

  async close(): Promise<void> {
    this.closed = true;
    const shards = this.shards.splice(0);
    for (const s of shards) this.clearGrace(s);
    for (const st of this.assets.values()) {
      clearTimeout(st.resyncTimer);
      clearTimeout(st.mismatchTimer);
    }
    await Promise.all(shards.map((s) => s.ws.close()));
  }

  /* ------------------------------------------------------------ shards */

  private newShard(): Shard {
    // The lowest free slot: the `ws` metric label stays bounded by the peak shard count (a dropped shard's socket
    // may still be closing under the same name — `astra_ws_connected` counts sockets, so the reuse is safe).
    let id = 0;
    while (this.shards.some((s) => s.id === id)) id++;
    const shard: Shard = { id, assets: new Set(), graceTimer: undefined, epoch: 0 } as Shard;
    shard.ws = new ResilientWs({
      name: `market:${id}`,
      url: this.opts.url,
      keepalive: this.opts.keepalive ?? CLOB_KEEPALIVE,
      backoff: this.opts.backoff,
      connectTimeoutMs: this.opts.connectTimeoutMs,
      createSocket: this.opts.createSocket,
      random: this.opts.random,
      logger: this.opts.logger,
      metrics: this.opts.metrics,
      onOpen: () => this.onShardOpen(shard),
      onClose: () => this.onShardClose(shard),
      onMessage: (text) => {
        const c = text.charCodeAt(0);
        if (c !== 123 && c !== 91)
          this.opts.logger?.warn({ ws: shard.ws.name, text: text.slice(0, 200) }, "market ws text message");
      },
      onJson: (v) => {
        this.onJson(shard, v);
        this.opts.onFrameDone?.(frameReceivedNs());
      },
    });
    this.shards.push(shard);
    return shard;
  }

  private dropShard(shard: Shard): void {
    const i = this.shards.indexOf(shard);
    if (i >= 0) this.shards.splice(i, 1);
    this.clearGrace(shard);
    void shard.ws.close();
  }

  private onShardOpen(shard: Shard): void {
    if (shard.assets.size === 0) return;
    const now = Date.now();
    for (const id of shard.assets) {
      const st = this.assets.get(id);
      if (st) st.awaitingSince = now;
    }
    // A large initial frame is silently ignored by the venue: the first chunk opens the channel,
    // the rest are incremental subscribes.
    chunks([...shard.assets]).forEach((chunk, i) =>
      shard.ws.send(
        JSON.stringify(
          i === 0
            ? { assets_ids: chunk, type: "market", custom_feature_enabled: true }
            : { operation: "subscribe", assets_ids: chunk, custom_feature_enabled: true },
        ),
      ),
    );
    this.armGrace(shard);
  }

  private onShardClose(shard: Shard): void {
    this.clearGrace(shard);
    shard.epoch++;
    const ids: string[] = [];
    for (const id of shard.assets) {
      const st = this.assets.get(id);
      if (!st) continue;
      st.synced = false;
      st.oos = false;
      // No resync while disconnected: after the reopen the snapshot (or the grace timer) brings it back.
      clearTimeout(st.resyncTimer);
      st.resyncTimer = undefined;
      st.resyncAttempts = 0;
      this.clearMismatch(st);
      if (!st.stale) {
        st.stale = true;
        ids.push(id);
      }
    }
    if (ids.length) this.opts.onStale?.(ids, true);
  }

  /**
   * After the grace period, assets of the shard still without a snapshot are resynced over REST. A pending timer
   * is kept (a later subscribe must not postpone the assets already waiting); when it fires it re-arms for the
   * earliest asset not yet due.
   */
  private armGrace(shard: Shard, delayMs = this.grace + 10): void {
    if (shard.graceTimer !== undefined) return;
    shard.graceTimer = setTimeout(() => {
      shard.graceTimer = undefined;
      if (!shard.ws.isOpen) return;
      const now = Date.now();
      let next = Infinity;
      for (const id of shard.assets) {
        const st = this.assets.get(id);
        if (!st || st.synced) continue;
        const due = st.awaitingSince + this.grace;
        if (now >= due) this.outOfSync(id, st, "snapshot_timeout");
        else next = Math.min(next, due);
      }
      if (next !== Infinity) this.armGrace(shard, next - now + 10);
    }, delayMs);
    shard.graceTimer.unref();
  }

  private clearGrace(shard: Shard): void {
    clearTimeout(shard.graceTimer);
    shard.graceTimer = undefined;
  }

  /* ------------------------------------------------------------ events */

  private onJson(shard: Shard, v: unknown): void {
    const items = Array.isArray(v) ? v : [v];
    for (const m of items) {
      if (!isObj(m)) continue;
      try {
        this.dispatch(shard, m);
      } catch (err) {
        this.drops.drop(
          { shard: shard.ws.name, event: m.event_type, err: (err as Error).message },
          "market ws event dropped",
        );
      }
    }
  }

  private dispatch(shard: Shard, m: Obj): void {
    switch (m.event_type ?? m.type) {
      case "book":
        return this.onBookEvent(shard, m);
      case "price_change":
        return this.onPriceChangeEvent(shard, m);
      case "last_trade_price": {
        const ev = parseLastTradePrice(m);
        shard.ws.observeLag(ev.timestamp);
        this.opts.onLastTradePrice?.(ev);
        return;
      }
      case "tick_size_change": {
        const ev = parseTickSizeChange(m);
        const st = this.assets.get(ev.assetId);
        if (st && ev.newTickSize) st.tickSize = ev.newTickSize;
        this.opts.onTickSizeChange?.(ev);
        return;
      }
      case "best_bid_ask":
        return this.onBestBidAskEvent(m);
      case "new_market": {
        const ev: NewMarketEvent = {
          id: String(m.id),
          conditionId: String(m.condition_id ?? m.market) as Hex,
          question: strOrNull(m.question),
          slug: strOrNull(m.slug),
          assetIds: strArray(m.assets_ids ?? m.asset_ids ?? m.clob_token_ids),
          outcomes: strArray(m.outcomes),
          active: boolOrNull(m.active),
          tickSize: tickSizeOf(m.order_price_min_tick_size),
          feesEnabled: boolOrNull(m.fees_enabled),
          eventSlug: isObj(m.event_message) ? strOrNull(m.event_message.slug) : null,
          timestamp: toMs(m.timestamp),
          raw: m,
        };
        this.opts.onNewMarket?.(ev);
        return;
      }
      case "market_resolved": {
        const ev = parseMarketResolved(m);
        this.opts.onMarketResolved?.(ev);
        return;
      }
      default:
        this.opts.logger?.debug({ ws: shard.ws.name, event: m.event_type }, "market ws unknown event");
    }
  }

  private onBookEvent(shard: Shard, m: Obj): void {
    const snap = parseBookSnapshot(m);
    shard.ws.observeLag(snap.timestamp);
    const st = this.assets.get(snap.assetId);
    if (!st) return;
    // A book event without tick size (sent after trades) keeps the known one.
    if (snap.tickSize === null) snap.tickSize = st.tickSize;
    if (snap.minOrderSize === null) snap.minOrderSize = st.minOrderSize;
    this.installSnapshot(snap.assetId, st, snap);
  }

  private installSnapshot(assetId: string, st: AssetState, snap: OrderBookSnapshot): void {
    st.book.replace(snap.bids, snap.asks);
    st.hasBook = true;
    st.market = snap.market;
    st.hash = snap.hash;
    st.timestamp = snap.timestamp;
    if (snap.tickSize) st.tickSize = snap.tickSize;
    if (snap.minOrderSize !== null) st.minOrderSize = snap.minOrderSize;
    st.synced = true;
    st.oos = false;
    st.resyncAttempts = 0;
    clearTimeout(st.resyncTimer);
    st.resyncTimer = undefined;
    this.clearMismatch(st);
    this.opts.onBook?.(snap);
    if (st.stale) {
      st.stale = false;
      this.opts.onStale?.([assetId], false);
    }
  }

  private onPriceChangeEvent(shard: Shard, m: Obj): void {
    const timestamp = toMs(m.timestamp);
    shard.ws.observeLag(timestamp);
    const changes = parsePriceChanges(m);
    for (const ch of changes) {
      const st = this.assets.get(ch.assetId);
      if (!st) continue;
      if (!st.hasBook) {
        // Deltas racing the first snapshot are expected right after subscribing.
        if (Date.now() - st.awaitingSince >= this.grace) this.outOfSync(ch.assetId, st, "no_snapshot");
        continue;
      }
      st.book.set(ch.side, ch.price, ch.size);
      if (ch.hash) st.hash = ch.hash;
      if (timestamp !== null && timestamp > st.timestamp) st.timestamp = timestamp;
      if (!st.synced) {
        // Reconnected (snapshot due) or out of sync (resync requested): keep applying, retry the resync.
        if (Date.now() - st.awaitingSince >= this.grace) this.outOfSync(ch.assetId, st, "no_snapshot");
        continue;
      }
      this.checkBest(ch.assetId, st, ch.bestBid, ch.bestAsk);
    }
    this.opts.onPriceChange?.({ market: String(m.market) as Hex, timestamp, changes });
  }

  private onBestBidAskEvent(m: Obj): void {
    const ev: BestBidAskEvent = {
      market: String(m.market) as Hex,
      assetId: String(m.asset_id ?? m.token_id),
      bestBid: optDec(m.best_bid),
      bestAsk: optDec(m.best_ask),
      spread: optDec(m.spread),
      timestamp: toMs(m.timestamp),
    };
    const st = this.assets.get(ev.assetId);
    // Only a control when it is not older than what the local book has seen.
    if (st?.synced && st.hasBook && (ev.timestamp === null || ev.timestamp >= st.timestamp)) {
      this.checkBest(ev.assetId, st, ev.bestBid, ev.bestAsk);
    }
    this.opts.onBestBidAsk?.(ev);
  }

  /**
   * Compares the venue best prices with the local book. A disagreement is only reported if it outlives
   * `bestMismatchGraceMs`: the deltas that explain it are usually a few ms behind (see `bestMismatchGraceMs`).
   */
  private checkBest(assetId: string, st: AssetState, bestBid: bigint | null, bestAsk: bigint | null): void {
    if (bestBid !== null) st.venueBid = bestBid;
    if (bestAsk !== null) st.venueAsk = bestAsk;
    if (bestMatches(st.book, st.venueBid, st.venueAsk)) return this.clearMismatch(st);
    if (st.mismatchTimer) return;
    st.mismatchTimer = setTimeout(() => {
      st.mismatchTimer = undefined;
      if (this.closed || this.assets.get(assetId) !== st || !st.synced) return;
      if (!bestMatches(st.book, st.venueBid, st.venueAsk)) this.outOfSync(assetId, st, "best_mismatch");
    }, this.mismatchGrace);
    st.mismatchTimer.unref();
  }

  private clearMismatch(st: AssetState): void {
    clearTimeout(st.mismatchTimer);
    st.mismatchTimer = undefined;
    st.venueBid = null;
    st.venueAsk = null;
  }

  private outOfSync(assetId: string, st: AssetState, reason: OutOfSyncReason): void {
    this.clearMismatch(st);
    st.synced = false;
    if (!st.oos) {
      st.oos = true;
      this.opts.logger?.warn({ ws: st.shard.ws.name, assetId, reason }, "market ws book out of sync");
      this.opts.onOutOfSync?.(assetId, reason);
    }
    if (!st.stale) {
      st.stale = true;
      this.opts.onStale?.([assetId], true);
    }
    this.requestResync(assetId, st);
  }

  private requestResync(assetId: string, st: AssetState): void {
    const hook = this.opts.resync;
    if (!hook || st.resyncPending || this.closed || this.assets.get(assetId) !== st || !st.shard.ws.isOpen) return;
    const now = Date.now();
    const wait = st.lastResyncAt + this.resyncDelay(st) - now;
    if (wait > 0) {
      // Throttled: retry when the window opens instead of dropping the request.
      this.scheduleResync(assetId, st, wait);
      return;
    }
    clearTimeout(st.resyncTimer);
    st.resyncTimer = undefined;
    st.resyncPending = true;
    st.lastResyncAt = now;
    const epoch = st.shard.epoch;
    const current = () =>
      this.assets.get(assetId) === st && st.shard.epoch === epoch && st.shard.ws.isOpen && !this.closed;
    Promise.resolve()
      .then(() => hook(assetId))
      .then(
        (snap) => {
          if (snap && current()) this.applySnapshot(snap);
        },
        (err: unknown) => {
          // Once per failure streak: a token without an order book fails every retry.
          const log = st.resyncAttempts === 0 ? this.opts.logger?.warn : this.opts.logger?.debug;
          log?.call(
            this.opts.logger,
            { assetId, err: (err as Error)?.message, attempt: st.resyncAttempts + 1 },
            "market ws resync failed",
          );
        },
      )
      .finally(() => {
        st.resyncPending = false;
        if (st.synced || this.closed || this.assets.get(assetId) !== st || !st.shard.ws.isOpen) return;
        // Failed, empty or older than the local book: keep retrying with backoff until in sync or unsubscribed.
        // A result from before a reconnect was discarded, and the grace resync it blocked must still run.
        if (st.shard.epoch === epoch) st.resyncAttempts++;
        this.scheduleResync(assetId, st, this.resyncDelay(st));
      });
  }

  /** `resyncMinIntervalMs · 2^(attempts)`, capped at `resyncMaxIntervalMs`. */
  private resyncDelay(st: AssetState): number {
    const min = this.opts.resyncMinIntervalMs ?? 2_000;
    const max = Math.max(min, this.opts.resyncMaxIntervalMs ?? 30_000);
    return Math.min(max, min * 2 ** Math.min(st.resyncAttempts, 16));
  }

  private scheduleResync(assetId: string, st: AssetState, delayMs: number): void {
    if (st.resyncTimer) return;
    st.resyncTimer = setTimeout(
      () => {
        st.resyncTimer = undefined;
        if (!st.synced) this.requestResync(assetId, st);
      },
      Math.max(0, delayMs),
    );
    st.resyncTimer.unref();
  }
}

/** Assets per subscribe frame. In a live probe one frame with 700 (~56 KB) was served, 800 (~64 KB) silently ignored. */
export const MAX_ASSETS_PER_MSG = 100;

function chunks(ids: readonly string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += MAX_ASSETS_PER_MSG) out.push(ids.slice(i, i + MAX_ASSETS_PER_MSG));
  return out;
}

/**
 * Venue-reported best prices vs the local book; `null` = not reported. An empty side is reported at the price bound:
 * bid `0`, ask `1` (seen live: a 5-minute market without asks near its end sent `best_ask: "1"` on every delta, and the
 * book flapped out of sync every 2 s); an ask of `0` (no real ask can be there) is read as empty too.
 */
function bestMatches(book: L2Book, bestBid: bigint | null, bestAsk: bigint | null): boolean {
  if (bestBid !== null && (bestBid <= 0n ? book.bestBid() !== null : book.bestBid() !== bestBid)) return false;
  if (
    bestAsk !== null &&
    (bestAsk >= PRICE_ONE || bestAsk <= 0n ? book.bestAsk() !== null : book.bestAsk() !== bestAsk)
  )
    return false;
  return true;
}
