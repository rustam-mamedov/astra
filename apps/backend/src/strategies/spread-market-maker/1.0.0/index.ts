/**
 * Spread Market Maker v1.0.0.
 *
 * Idea: keep a resting bid and ask around the mid of one outcome and earn the spread when both fill, while limiting
 * the inventory that one-sided flow leaves behind.
 *
 * Inputs: the order book of the first outcome (`Yes` / `Up`) of one market or short series, own orders and inventory.
 *
 * Quotes:
 * - bid / ask = mid ∓ `spreadCents / 2`, bid floored and ask ceiled to the tick, post-only GTC, never crossing;
 * - `inventorySkew` shifts both quotes by `−half × inventory / maxInventoryShares` (long → lower, sells sooner);
 * - bid size ≤ `orderSizeShares`, ≤ `maxInventoryShares − inventory` and ≤ what free cash (plus the resting bid it
 *   replaces) can pay, so the risk gate does not reject it; ask size ≤ free shares: the bot never sells short;
 * - the mid is the book's without this bot's own resting orders. Otherwise an own quote that becomes the best price
 *   moves the mid it was computed from, and a bid inside a wide spread re-prices itself on every book update;
 * - a quote just cancelled still counts as own for `GHOST_MS`, because the venue's book shows it for a moment longer:
 *   without this the ask walks down through its own cancelled quotes;
 * - requotes every `refreshIntervalSec` (only if the target changed), on a mid move of ≥ 1 tick (at most once per
 *   `MID_REQUOTE_MIN_MS`, the rest deferred to a timer) and after a fill. A requote has two phases: cancel the old
 *   quote, place the new one when its `cancelled` arrives, since reserves are released only then.
 *
 * Exit: quotes are pulled `END_GUARD_MS` before the market's `endDate`, when the price converges to 0 / 1 and a
 * resting quote only gets picked off. Inventory is held to resolution. On a series the engine rolls the bot over to
 * the next window (`onMarketOpen`, DEC-040); the closed window's state is dropped.
 *
 * Restart: one resting order per side is adopted, the others are cancelled; the next requote prices the adopted ones.
 *
 * Stale market data cancels the quotes until the book is fresh; a rejected side backs off on a timer (1 s doubling to
 * 60 s).
 */
import { ONE, max, min, mulDiv, roundSize, roundToTick, price, shares, type StrategyManifest } from "@astra/shared";
import type {
  BookEvent,
  BookView,
  DataStaleEvent,
  MarketInfo,
  OrderUpdate,
  Shares,
  Side,
  StrategyContext,
  StrategyDefinition,
  StrategyInstance,
} from "../../../engine/strategy-sdk/index.js";
import { MM_MARKETS } from "./markets.js";
import { MM_SERIES } from "./series.js";

export interface MarketMakerParams {
  /** Cents in micros (`"2"` → `2_000_000n`). */
  spreadCents: bigint;
  orderSizeShares: Shares;
  maxInventoryShares: Shares;
  refreshIntervalSec: number;
  inventorySkew: boolean;
}

const DESCRIPTION = `
A passive **market maker** for a single liquid binary market or a short recurring series (BTC Up or Down 5m). It keeps a bid and an ask around the mid
price of the first outcome (**Yes**) and earns the spread when both sides fill.

### How it works
- Quotes \`orderSizeShares\` on each side, \`spreadCents\` apart, as post-only orders that never take liquidity.
- Re-quotes every \`refreshIntervalSec\` seconds, whenever the mid moves by a tick or more, and after a fill.
- The ask is only quoted from inventory it already holds — the bot never shorts.
- With **inventory skew** on, quotes lean away from the side it is long, so inventory mean-reverts toward zero.
- Bidding shrinks and then pauses as inventory approaches \`maxInventoryShares\`.
- Quotes are pulled a minute before the market ends; inventory left is held to resolution. On a series the bot
  moves on to the next window by itself.

### When it works well
- Range-bound markets with steady two-sided flow (macro and long-dated crypto questions).
- Short crypto windows fill often, but the price trends within a window: keep \`maxInventoryShares\` small.

### Risks
- **Adverse selection:** news moves the price through your quotes and you end up holding the wrong side.
- Inventory is marked to market, so a trending market shows as unrealized loss until it mean-reverts or resolves.
- Quotes are pulled while market data is stale and come back when the book is fresh again.
`.trim();

export const manifest: StrategyManifest = {
  id: "spread-market-maker",
  name: "Spread Market Maker",
  version: "1.0.0",
  platform: "polymarket",
  description: DESCRIPTION,
  markets: [...MM_MARKETS, ...MM_SERIES],
  marketSelection: { min: 1, max: 1 },
  params: [
    {
      key: "spreadCents",
      label: "Spread",
      description: "Distance between bid and ask, in cents.",
      type: "number",
      default: "2",
      min: "0.5",
      max: "10",
      step: "0.5",
      required: true,
    },
    {
      key: "orderSizeShares",
      label: "Quote size",
      description: "Shares quoted on each side.",
      type: "number",
      default: "50",
      min: "5",
      max: "1000",
      step: "1",
      required: true,
    },
    {
      key: "maxInventoryShares",
      label: "Max inventory",
      description: "Stop bidding once inventory reaches this many shares.",
      type: "number",
      default: "500",
      min: "10",
      max: "10000",
      step: "1",
      required: true,
    },
    {
      key: "refreshIntervalSec",
      label: "Refresh interval",
      description: "How often quotes are re-priced.",
      type: "duration",
      default: 15,
      min: 5,
      max: 300,
      step: 5,
      required: true,
    },
    {
      key: "inventorySkew",
      label: "Inventory skew",
      description: "Lean quotes against current inventory.",
      type: "boolean",
      default: true,
    },
  ],
};

const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
const REFRESH = "refresh";
const MID_REQUOTE_MIN_MS = 1_000;
/** Quotes are pulled this long before `endDate`. */
export const END_GUARD_MS = 60_000;
/** The `end:` timer is only set for markets ending within this long (the refresh check covers the rest). */
const END_TIMER_MAX_MS = 3_600_000;
/** A cancelled quote is still subtracted from the venue book this long after the cancel was sent / confirmed. */
export const GHOST_MS = 3_000;
/** Book levels scanned for the best price not our own. */
const LEVELS = 10;

interface Quote {
  id: string;
  price: bigint;
  size: bigint;
}

interface Ghost {
  id: string;
  side: Side;
  price: bigint;
  size: bigint;
  /** Epoch ms. */
  until: number;
}

interface SideState {
  quote: Quote | null;
  /** Cancel sent, `cancelled` not yet received. */
  cancelling: string | null;
  failures: number;
  retryAt: number;
}

interface Book {
  readonly market: MarketInfo;
  readonly tokenId: string;
  readonly bid: SideState;
  readonly ask: SideState;
  /** Mid the current quotes were computed from. */
  quotedMid: bigint | null;
  /** When a mid move last triggered a requote (epoch ms). */
  midRequoteAt: number;
  /** A mid-move requote is deferred to the `mid:` timer. */
  midDeferred: boolean;
  stale: boolean;
  closed: boolean;
  /** Own quotes cancelled a moment ago that the venue book may still show. */
  ghosts: Ghost[];
  /** Within `END_GUARD_MS` of `endDate`: no quotes. */
  ending: boolean;
}

const newSide = (): SideState => ({ quote: null, cancelling: null, failures: 0, retryAt: 0 });

class MarketMaker implements StrategyInstance {
  private readonly books = new Map<string, Book>();

  constructor(private readonly ctx: StrategyContext<MarketMakerParams>) {}

  onStart(): void {
    for (const m of this.ctx.markets()) this.track(m, true);
    this.ctx.setTimer(REFRESH, this.ctx.params.refreshIntervalSec * 1000);
  }

  onMarketOpen(m: MarketInfo): void {
    this.track(m, false);
  }

  onMarketClosed(m: MarketInfo): void {
    const b = this.byMarket(m.marketId);
    if (!b) return;
    b.closed = true;
    this.pull(b);
    // A series leaves a closed window behind every few minutes: drop it (its cancels are tracked by the engine).
    this.books.delete(b.tokenId);
    for (const t of ["mid", "retry", "end"]) this.ctx.clearTimer(`${t}:${b.tokenId}`);
  }

  onBook(ev: BookEvent): void {
    const b = this.books.get(ev.tokenId);
    if (!b || b.stale || b.closed || b.midDeferred) return;
    const mid = this.externalMid(b, ev.book);
    if (b.quotedMid !== null && mid !== null) {
      const tick = ev.book.tickSize;
      if (mid - b.quotedMid < tick && b.quotedMid - mid < tick) return;
    }
    const wait = b.midRequoteAt + MID_REQUOTE_MIN_MS - this.ctx.now();
    if (wait > 0) {
      b.midDeferred = true;
      this.ctx.setTimer(`mid:${b.tokenId}`, wait);
      return;
    }
    b.midRequoteAt = this.ctx.now();
    this.requote(b);
  }

  onDataStale(ev: DataStaleEvent): void {
    if (ev.source !== "market") return;
    const b = this.books.get(ev.key);
    if (!b) return;
    b.stale = ev.stale;
    if (ev.stale) {
      // WARN only when quotes actually come down: a book flapping stale with nothing resting is not news.
      const quoted = b.bid.quote !== null || b.ask.quote !== null;
      this.ctx.log(
        quoted ? "WARN" : "DEBUG",
        "STRATEGY",
        quoted ? "Market data stale — quotes pulled" : "Market data stale",
        {
          marketId: b.market.marketId,
        },
      );
      this.pull(b);
    } else {
      this.requote(b);
    }
  }

  onTimer(id: string): void {
    if (id === REFRESH) {
      this.ctx.setTimer(REFRESH, this.ctx.params.refreshIntervalSec * 1000);
      for (const b of this.books.values()) this.requote(b);
      return;
    }
    if (id.startsWith("retry:")) {
      const b = this.books.get(id.slice("retry:".length));
      if (b) this.requote(b);
      return;
    }
    if (id.startsWith("end:")) {
      const b = this.books.get(id.slice("end:".length));
      if (b) this.requote(b);
      return;
    }
    if (id.startsWith("mid:")) {
      const b = this.books.get(id.slice("mid:".length));
      if (!b) return;
      b.midDeferred = false;
      b.midRequoteAt = this.ctx.now();
      this.requote(b);
    }
  }

  onOrderUpdate(ev: OrderUpdate): void {
    const b = this.books.get(ev.tokenId);
    if (!b) return;
    const side = ev.side === "BUY" ? b.bid : b.ask;
    const own = side.quote?.id === ev.clientOrderId;
    const cancelling = side.cancelling === ev.clientOrderId;
    if (!own && !cancelling) return;
    switch (ev.status) {
      case "accepted":
        side.failures = 0;
        return;
      case "partially_filled":
        return;
      case "filled":
        side.quote = null;
        if (cancelling) side.cancelling = null;
        side.failures = 0;
        return this.requote(b);
      case "cancelled":
        if (own && !cancelling) {
          // Cancelled by the venue, not by us: treat like a rejection.
          side.quote = null;
          return this.backoff(b, ev.side, side, ev.reason ?? "cancelled by the venue");
        }
        side.cancelling = null;
        for (const g of b.ghosts) if (g.id === ev.clientOrderId) g.until = Math.max(g.until, this.ctx.now() + GHOST_MS);
        return this.requote(b);
      case "rejected":
        side.quote = null;
        if (cancelling) side.cancelling = null;
        return this.backoff(b, ev.side, side, ev.reason ?? "rejected");
    }
  }

  /* ---------------------------------------------------------------- quoting */

  private track(m: MarketInfo, recover: boolean): void {
    const tokenId = m.outcomes[0]?.tokenId;
    if (!tokenId || this.books.has(tokenId) || m.status !== "open") return;
    const b: Book = {
      market: m,
      tokenId,
      bid: newSide(),
      ask: newSide(),
      quotedMid: null,
      midRequoteAt: 0,
      midDeferred: false,
      stale: false,
      closed: false,
      ghosts: [],
      ending: false,
    };
    this.books.set(tokenId, b);
    const untilGuard = m.endDate - END_GUARD_MS - this.ctx.now();
    if (untilGuard > 0 && untilGuard <= END_TIMER_MAX_MS) this.ctx.setTimer(`end:${tokenId}`, untilGuard);
    if (recover) {
      // Restart: adopt one resting order per side, cancel the rest (the next requote reprices the adopted ones).
      for (const o of this.ctx.openOrders(tokenId)) {
        const side = o.side === "BUY" ? b.bid : b.ask;
        if (side.quote === null && o.type === "LIMIT")
          side.quote = { id: o.clientOrderId, price: o.price, size: o.size - o.filled };
        else this.ctx.cancel(o.clientOrderId);
      }
    }
    this.requote(b);
  }

  private byMarket(marketId: string): Book | undefined {
    for (const b of this.books.values()) if (b.market.marketId === marketId) return b;
    return undefined;
  }

  /** Best price of `side` after taking this bot's own resting orders out of the book; `null` = only ours (or empty). */
  private externalBest(b: Book, book: BookView, side: Side): bigint | null {
    const own = new Map<bigint, bigint>();
    const add = (p: bigint, size: bigint) => own.set(p, (own.get(p) ?? 0n) + size);
    const open = this.ctx.openOrders(b.tokenId);
    for (const o of open) if (o.side === side && o.type === "LIMIT") add(o.price, o.size - o.filled);
    const now = this.ctx.now();
    b.ghosts = b.ghosts.filter((g) => g.until > now);
    for (const g of b.ghosts) if (g.side === side && !open.some((o) => o.clientOrderId === g.id)) add(g.price, g.size);
    if (own.size === 0) return side === "BUY" ? book.bestBid : book.bestAsk;
    for (const l of book.levels(side, LEVELS)) {
      if (l.size > (own.get(l.price) ?? 0n)) return l.price;
    }
    return null;
  }

  /** Mid of the book without our own quotes, half-even to micros like `BookView.mid`. */
  private externalMid(b: Book, book: BookView): bigint | null {
    const bid = this.externalBest(b, book, "BUY");
    const ask = this.externalBest(b, book, "SELL");
    return bid === null || ask === null ? null : mulDiv(bid + ask, 1n, 2n, "halfEven");
  }

  /** Target quotes for the current book and inventory; `null` side = do not quote. */
  private target(b: Book): { mid: bigint; bid: Quote | null; ask: Quote | null } | null {
    const p = this.ctx.params;
    const book = this.ctx.book(b.tokenId);
    if (!book) return null;
    const bestBid = this.externalBest(b, book, "BUY");
    const bestAsk = this.externalBest(b, book, "SELL");
    if (bestBid === null || bestAsk === null) return null;
    const mid = mulDiv(bestBid + bestAsk, 1n, 2n, "halfEven");
    const tick = book.tickSize;
    const minSize = book.minOrderSize;
    const pos = this.ctx.position(b.tokenId);
    const inventory = pos?.shares ?? 0n;
    const half = p.spreadCents / 200n; // cents → price, halved
    const skew =
      p.inventorySkew && p.maxInventoryShares > 0n
        ? mulDiv(half, min(inventory, p.maxInventoryShares), p.maxInventoryShares, "trunc")
        : 0n;
    const center = mid - skew;
    let bidPx = min(roundToTick(center - half, tick, "floor"), bestAsk - tick);
    let askPx = max(roundToTick(center + half, tick, "ceil"), bestBid + tick);
    if (askPx <= bidPx) askPx = bidPx + tick;
    bidPx = max(bidPx, 0n);
    askPx = min(askPx, ONE);

    // Free cash plus what our own resting bid reserves (it is cancelled before a new bid is placed).
    const bidOrder = b.bid.quote && this.ctx.openOrders(b.tokenId).find((o) => o.clientOrderId === b.bid.quote?.id);
    const cash =
      this.ctx.cash() + (bidOrder ? mulDiv(bidOrder.size - bidOrder.filled, bidOrder.price, ONE, "floor") : 0n);
    const affordable = bidPx > 0n ? mulDiv(cash, ONE, bidPx, "floor") : 0n;
    const bidSize = roundSize(min(min(p.orderSizeShares, p.maxInventoryShares - inventory), affordable), 2, "floor");
    // Free shares plus what our own resting ask locks (it is cancelled before a new ask is placed).
    const resting = b.ask.quote && this.ctx.openOrders(b.tokenId).find((o) => o.clientOrderId === b.ask.quote?.id);
    const own = resting ? resting.size - resting.filled : 0n;
    const askSize = roundSize(min(p.orderSizeShares, (pos?.freeShares ?? 0n) + own), 2, "floor");
    return {
      mid,
      bid: bidPx >= tick && bidSize >= minSize ? { id: "", price: bidPx, size: bidSize } : null,
      ask: askPx <= ONE - tick && askSize >= minSize ? { id: "", price: askPx, size: askSize } : null,
    };
  }

  private requote(b: Book): void {
    if (b.stale || b.closed) return;
    if (this.ctx.now() >= b.market.endDate - END_GUARD_MS) {
      if (!b.ending) {
        b.ending = true;
        this.ctx.log("INFO", "STRATEGY", `Market ends in under ${END_GUARD_MS / 1000}s — quotes pulled`, {
          marketId: b.market.marketId,
        });
      }
      return this.pull(b);
    }
    const t = this.target(b);
    if (t === null) return this.pull(b);
    b.quotedMid = t.mid;
    this.syncSide(b, "BUY", b.bid, t.bid);
    this.syncSide(b, "SELL", b.ask, t.ask);
  }

  private syncSide(b: Book, side: Side, s: SideState, want: Quote | null): void {
    if (s.cancelling !== null) return; // placed again once the cancel completes
    if (s.quote !== null) {
      if (want !== null && s.quote.price === want.price && s.quote.size === want.size) return;
      this.cancelQuote(b, side, s);
      return;
    }
    if (want === null || this.ctx.now() < s.retryAt) return;
    const id = this.ctx.place({
      tokenId: b.tokenId,
      side,
      type: "LIMIT",
      tif: "GTC",
      price: price(want.price),
      size: shares(want.size),
      postOnly: true,
    });
    s.quote = { id, price: want.price, size: want.size };
  }

  /** Cancels both quotes (stale data, closed market, no two-sided book). */
  private pull(b: Book): void {
    if (b.bid.quote !== null) this.cancelQuote(b, "BUY", b.bid);
    if (b.ask.quote !== null) this.cancelQuote(b, "SELL", b.ask);
    b.quotedMid = null;
  }

  private cancelQuote(b: Book, side: Side, s: SideState): void {
    const q = s.quote;
    if (q === null) return;
    const o = this.ctx.openOrders(b.tokenId).find((x) => x.clientOrderId === q.id);
    const size = o ? o.size - o.filled : q.size;
    b.ghosts.push({ id: q.id, side, price: q.price, size, until: this.ctx.now() + GHOST_MS });
    s.cancelling = q.id;
    s.quote = null;
    this.ctx.cancel(q.id);
  }

  private backoff(b: Book, side: Side, s: SideState, reason: string): void {
    s.failures += 1;
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** (s.failures - 1));
    s.retryAt = this.ctx.now() + delay;
    this.ctx.setTimer(`retry:${b.tokenId}`, delay);
    this.ctx.log(
      "WARN",
      "STRATEGY",
      `${side === "BUY" ? "Bid" : "Ask"} rejected: ${reason} — retry in ${delay / 1000}s`,
      {
        marketId: b.market.marketId,
      },
    );
  }
}

export const strategy: StrategyDefinition<MarketMakerParams> = {
  manifest,
  create: (ctx) => new MarketMaker(ctx),
};

export default strategy;
