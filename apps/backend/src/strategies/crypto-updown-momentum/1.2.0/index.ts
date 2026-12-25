/**
 * Crypto Up/Down Momentum v1.2.0. The current version: tops up a partly filled entry (DEC-054).
 *
 * Idea: bet that an early move of the asset inside a 15-minute Up/Down window decides the window.
 *
 * Inputs: the RTDS price feeds of the asset (`polybolt/price.crypto`, its TWAP channel, `binance/bookTicker` as the
 * fallback) and the order books of the window's two outcomes. BTC, ETH, SOL and XRP series.
 *
 * Entry:
 * - the window's reference is the first `polybolt/price.crypto.twap` sample at the window start, the source the market
 *   resolves by; a bot that joins a window later has no reference and skips it;
 * - during the first `entryWindowSec` the move is `spot / reference − 1`;
 * - `|move| ≥ minMovePct` and the ask of the outcome in the move's direction `≤ maxEntryPrice` → MARKET FAK BUY of
 *   `orderSizeUsd` with worst price `maxEntryPrice`, at most `maxEntriesPerMarket` times per window;
 * - `direction: reversal` buys the opposite outcome instead (a bet that the early move fades);
 * - a FAK that filled only part of `orderSizeUsd` (the book had less at `≤ maxEntryPrice`) is topped up: further FAKs
 *   for the rest, same outcome, while the signal and the price still allow it and the entry window is open. A top-up
 *   is part of the same entry; a rest below $1 (the minimum of a marketable BUY) is dropped.
 *
 * Exit: a GTC SELL of the new shares at `takeProfitPrice` after each fill; new shares below the minimum order size are
 * merged with the resting take-profit into one order. What does not sell is held to resolution.
 *
 * Restart: open orders are adopted; a held position counts as all entries of its window and gets a take-profit if none
 * is resting. The reference is not stored: a window that was already running is skipped unless the feed still holds
 * its opening sample. The rest of a partly filled entry is forgotten: no top-up after a restart.
 *
 * No entries on stale data; a rejected order backs off on a timer (1 s doubling to 60 s). A take-profit rejected for
 * its size (`maxOrderUsd` of the bot, the minimum order size) would be rejected again at the same size and price: it
 * is not retried, the position is held to resolution and the window logs it once.
 */
import { ONE, abs, formatDec, min, mulDiv, roundSize, shares, usd, type StrategyManifest } from "@astra/shared";
import type {
  BookEvent,
  DataStaleEvent,
  FeedEvent,
  FillEvent,
  MarketInfo,
  MarketOutcomeInfo,
  OrderUpdate,
  Price,
  StrategyContext,
  StrategyDefinition,
  StrategyInstance,
  Usd,
} from "../../../engine/strategy-sdk/index.js";
import { SERIES } from "./series.js";

export interface MomentumParams {
  /** Seconds from the window start during which entries are allowed. */
  entryWindowSec: number;
  /** Ratio micros (`"0.3"` % → `3_000n`). */
  minMovePct: bigint;
  maxEntryPrice: Price;
  orderSizeUsd: Usd;
  takeProfitPrice: Price;
  maxEntriesPerMarket: number;
  direction: "momentum" | "reversal";
}

const DESCRIPTION = `
Trades Polymarket's recurring **15-minute crypto Up/Down** markets. Each window asks a simple question —
will the asset close the 15 minutes higher (**Up**) or lower (**Down**) than it opened?

### How it works
1. The bot follows every selected series and rolls over to the next window automatically.
2. It records the asset's opening price of the window from the PolyBolt 60-second TWAP (the resolution source).
3. During the first \`entryWindowSec\` seconds of a window it compares the live price (PolyBolt, Binance as a fallback) with the opening price.
4. If the move is at least \`minMovePct\`, it buys the outcome in the direction of the move (**Reversal**: the opposite outcome) — but only while that outcome costs no more than \`maxEntryPrice\`, at most \`maxEntriesPerMarket\` times per window.
   If the book has less than \`orderSizeUsd\` at that price, the bot buys what there is and keeps buying the rest while the signal holds and the price stays at or below \`maxEntryPrice\`, until the entry window ends.
5. A resting **take-profit** order is placed at \`takeProfitPrice\`; otherwise the position is held to resolution and redeemed automatically.

### When it works well
- Trending, liquid sessions where early-window moves tend to persist.
- BTC and ETH series have the deepest books; SOL and XRP move more but fill worse.

### Risks
- A reversal before the window closes turns an 85¢ entry into a total loss of the stake — size with \`orderSizeUsd\` and keep a stop-loss.
- Fees are charged on every fill; very high entry prices leave little edge after fees.
- The bot never enters without fresh prices: a feed outage skips the window.
`.trim();

export const manifest: StrategyManifest = {
  id: "crypto-updown-momentum",
  name: "Crypto Up/Down Momentum",
  version: "1.2.0",
  platform: "polymarket",
  description: DESCRIPTION,
  markets: SERIES.map((s) => ({
    id: s.seriesId,
    kind: "series" as const,
    title: s.title,
    category: "Crypto",
    outcomes: ["Up", "Down"],
    recurrence: "15m",
  })),
  marketSelection: { min: 1, max: 4 },
  params: [
    {
      key: "entryWindowSec",
      label: "Entry window",
      description: "Only enter during the first N seconds of a window.",
      type: "duration",
      default: 180,
      min: 60,
      max: 600,
      step: 30,
      required: true,
    },
    {
      key: "minMovePct",
      label: "Min move",
      description: "Minimum asset move from the window's opening price to trigger an entry.",
      type: "percent",
      default: "0.3",
      min: "0.05",
      max: "2",
      step: "0.05",
      required: true,
    },
    {
      key: "maxEntryPrice",
      label: "Max entry price",
      description: "Never pay more than this for the outcome.",
      type: "price",
      default: "0.85",
      min: "0.05",
      max: "0.99",
      step: "0.01",
      required: true,
    },
    {
      key: "orderSizeUsd",
      label: "Order size",
      description: "Stake per entry; a partial fill is topped up while the price allows.",
      type: "usd",
      default: "10",
      min: "1",
      required: true,
    },
    {
      key: "takeProfitPrice",
      label: "Take profit",
      description: "Resting sell price for an open position.",
      type: "price",
      default: "0.97",
      min: "0.05",
      max: "0.999",
      step: "0.01",
      required: true,
    },
    {
      key: "maxEntriesPerMarket",
      label: "Max entries per window",
      description: "Entries allowed per 15-minute window.",
      type: "integer",
      default: 1,
      min: 1,
      max: 5,
      required: true,
    },
    {
      key: "direction",
      label: "Direction",
      description: "Momentum buys the outcome the asset is moving towards; Reversal buys the other one.",
      type: "enum",
      default: "momentum",
      options: [
        { value: "momentum", label: "Momentum" },
        { value: "reversal", label: "Reversal" },
      ],
      required: true,
    },
  ],
  feeds: SERIES.flatMap((s) => [
    { source: "polybolt" as const, channel: "price.crypto", symbol: `${s.asset}usd` },
    { source: "polybolt" as const, channel: "price.crypto.twap", symbol: `${s.asset}usd` },
    { source: "binance" as const, channel: "bookTicker", symbol: `${s.asset.toUpperCase()}USDT` },
  ]),
};

const WINDOW_MS = 15 * 60_000;
/** A TWAP sample counts as the window's opening price if its source ts is within this range of the start. */
const REF_EARLY_MS = 1_000;
const REF_LATE_MS = 10_000;
const SPOT = "polybolt/price.crypto";
const TWAP = "polybolt/price.crypto.twap";
const BINANCE = "binance/bookTicker";
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/**
 * Take-profit rejections that repeat at the same size and price: the bot's max order size (risk gate) and the
 * minimum order size. Everything else (stale data, rate limit, paper venue restarting, shares not credited yet) passes
 * on a retry.
 */
const FINAL_TP_REJECTS = [/^Exceeds max order size\b/, /lower than the minimum/];

/** Pause after a FAK that found no liquidity at `≤ maxEntryPrice`, so a thin book is not hammered every tick. */
const NO_FILL_COOLDOWN_MS = 5_000;
/** Pause after a partial fill before the top-up, so it does not chase a book the fill has just emptied. */
const TOP_UP_DELAY_MS = 1_000;
/** The venue's minimum for a marketable BUY. */
const MIN_BUY_USD = ONE;
/** A take-profit merge whose cancels did not all come back by then gives up waiting and places what is free. */
const TP_MERGE_TIMEOUT_MS = 10_000;
/** Top-up rejections that repeat for the rest of the entry: the bot's limits and cash. They end the top-up. */
const FINAL_TOP_UP_REJECTS = [
  /^Exceeds max order size\b/,
  /^Exceeds max exposure per market\b/,
  /^Insufficient (bot|account) cash\b/,
];

interface Window {
  readonly market: MarketInfo;
  readonly asset: string;
  readonly start: number;
  /** Ref price of the window (8 decimals), `null` until the opening TWAP sample arrives. */
  ref: bigint | null;
  entries: number;
  /** In-flight entry order. */
  entryOrder: string | null;
  /** `orderSizeUsd` when the current entry started. */
  target: bigint;
  /** USD of the current entry still to buy (top-ups); 0 when there is none. */
  toBuy: bigint;
  /** Orders of the current entry: their fills count against `toBuy`, also when one arrives after the order ended. */
  readonly entryOrders: Set<string>;
  /** The in-flight entry order is a top-up (a no-fill or a rejection does not give the entry back). */
  topUp: boolean;
  /** Resting take-profit orders → their token. */
  readonly tpOrders: Map<string, string>;
  /** Tokens whose take-profits are being cancelled to re-place one for the whole position. */
  readonly mergeTp: Set<string>;
  failures: number;
  retryAt: number;
  /** Token of the last entry, for take-profit retries. */
  lastToken: string | null;
}

const assetOf = (seriesId: string | null): string | undefined =>
  SERIES.find((s) => s.seriesId === seriesId || s.slug === seriesId)?.asset;

/** The `Up` / `Down` outcome by name; Gamma lists them in that order, which is the fallback. */
const outcomeOf = (m: MarketInfo, dir: "up" | "down"): MarketOutcomeInfo | undefined =>
  m.outcomes.find((o) => o.outcome.toLowerCase() === dir) ?? m.outcomes[dir === "up" ? 0 : 1];

class Momentum implements StrategyInstance {
  private readonly windows = new Map<string, Window>();
  private readonly stale = new Set<string>();
  private readonly warned = new Set<string>();

  constructor(private readonly ctx: StrategyContext<MomentumParams>) {}

  onStart(): void {
    for (const m of this.ctx.markets()) this.track(m, true);
  }

  onMarketOpen(m: MarketInfo): void {
    this.track(m, false);
  }

  onMarketClosed(m: MarketInfo): void {
    // Trading is over; resting take-profits are the venue's to cancel, the position waits for resolution.
    this.windows.delete(m.marketId);
    this.ctx.clearTimer(`retry:${m.marketId}`);
  }

  onFeed(ev: FeedEvent): void {
    if (ev.source === TWAP) {
      for (const w of this.windows.values()) {
        if (w.ref === null && `${w.asset}usd` === ev.symbol) this.captureRef(w, ev.value, ev.ts);
      }
      return;
    }
    if (ev.source !== SPOT && ev.source !== BINANCE) return;
    for (const w of this.windows.values()) {
      if (ev.symbol === `${w.asset}usd` || ev.symbol === `${w.asset.toUpperCase()}USDT`) this.evaluate(w);
    }
  }

  onBook(ev: BookEvent): void {
    const w = this.windows.get(ev.marketId);
    if (w) this.evaluate(w);
  }

  onDataStale(ev: DataStaleEvent): void {
    const k = `${ev.source}|${ev.key}`;
    if (ev.stale) this.stale.add(k);
    else this.stale.delete(k);
  }

  onTimer(id: string): void {
    const [kind, marketId] = id.split(":", 2) as [string, string];
    const w = this.windows.get(marketId);
    if (!w) return;
    if (kind === "retry") this.evaluate(w);
    else if (kind === "tp") {
      const tokens = new Set(w.mergeTp);
      if (w.lastToken) tokens.add(w.lastToken);
      w.mergeTp.clear();
      for (const t of tokens) this.placeTakeProfit(w, t);
    }
  }

  onFill(ev: FillEvent): void {
    // The engine delivers the fills of an order before its final `filled`.
    for (const w of this.windows.values()) {
      if (w.entryOrders.has(ev.clientOrderId)) w.toBuy = w.toBuy > ev.amount ? w.toBuy - ev.amount : 0n;
    }
  }

  onOrderUpdate(ev: OrderUpdate): void {
    for (const w of this.windows.values()) {
      if (ev.clientOrderId === w.entryOrder) return this.onEntryUpdate(w, ev);
      if (w.tpOrders.has(ev.clientOrderId)) return this.onTakeProfitUpdate(w, ev);
    }
  }

  /* ---------------------------------------------------------------- windows */

  private track(m: MarketInfo, recover: boolean): void {
    if (this.windows.has(m.marketId) || m.status !== "open") return;
    const asset = assetOf(m.seriesId);
    if (!asset) {
      if (!this.warned.has(m.marketId)) {
        this.warned.add(m.marketId);
        this.ctx.log("WARN", "STRATEGY", `Market ${m.title} is not a supported Up/Down series — skipped`, {
          marketId: m.marketId,
        });
      }
      return;
    }
    const w: Window = {
      market: m,
      asset,
      start: Math.max(m.startDate ?? 0, m.endDate - WINDOW_MS),
      ref: null,
      entries: 0,
      entryOrder: null,
      target: 0n,
      toBuy: 0n,
      entryOrders: new Set(),
      topUp: false,
      tpOrders: new Map(),
      mergeTp: new Set(),
      failures: 0,
      retryAt: 0,
      lastToken: null,
    };
    this.windows.set(m.marketId, w);
    const twap = this.ctx.feed(TWAP, `${asset}usd`);
    if (twap && !twap.stale) this.captureRef(w, twap.value, twap.ts);
    if (recover) this.recover(w);
  }

  /**
   * Restart: a held position counts as all entries used; open orders are adopted. The rest of a partly
   * filled entry is not known any more: no top-up, and an adopted BUY next to a position is treated as one.
   */
  private recover(w: Window): void {
    let held = false;
    for (const o of w.market.outcomes) {
      for (const order of this.ctx.openOrders(o.tokenId)) {
        if (order.side === "SELL") w.tpOrders.set(order.clientOrderId, o.tokenId);
        else {
          w.entryOrder = order.clientOrderId;
          w.entries = Math.max(w.entries, 1);
          w.lastToken = o.tokenId;
        }
      }
      const pos = this.ctx.position(o.tokenId);
      if (pos && pos.shares > 0n) {
        held = true;
        w.entries = this.ctx.params.maxEntriesPerMarket;
        w.lastToken = o.tokenId;
        if (this.tpOf(w, o.tokenId).length === 0) this.placeTakeProfit(w, o.tokenId);
      }
    }
    if (held && w.entryOrder !== null) w.topUp = true;
  }

  private captureRef(w: Window, value: bigint, ts: number): void {
    if (ts < w.start - REF_EARLY_MS || ts > w.start + REF_LATE_MS || value <= 0n) return;
    w.ref = value;
    this.ctx.log("DEBUG", "STRATEGY", `Opening price of ${w.market.title} recorded`, {
      marketId: w.market.marketId,
      ref: value.toString(),
    });
  }

  /* ---------------------------------------------------------------- entries */

  private spot(asset: string): bigint | null {
    const pb = this.ctx.feed(SPOT, `${asset}usd`);
    if (pb && !pb.stale && !this.stale.has(`${SPOT}|${asset}usd`)) return pb.value;
    const bn = this.ctx.feed(BINANCE, `${asset.toUpperCase()}USDT`);
    if (bn && !bn.stale && !this.stale.has(`${BINANCE}|${asset.toUpperCase()}USDT`)) return bn.value;
    return null;
  }

  private evaluate(w: Window): void {
    const p = this.ctx.params;
    const now = this.ctx.now();
    const m = w.market;
    const topUp = w.toBuy > 0n;
    if (w.ref === null || w.entryOrder !== null || (!topUp && w.entries >= p.maxEntriesPerMarket)) return;
    if (now < w.start || now >= w.start + p.entryWindowSec * 1000 || now >= m.endDate) {
      if (topUp) this.endTopUp(w, `entry window over`);
      return;
    }
    if (now < w.retryAt) return;
    if (!m.acceptingOrders) return;
    const spot = this.spot(w.asset);
    if (spot === null) return;
    const move = mulDiv(spot - w.ref, ONE, w.ref, "trunc");
    if (move === 0n || abs(move) < p.minMovePct) return;

    const reversal = p.direction === "reversal";
    const outcome = outcomeOf(m, move > 0n !== reversal ? "up" : "down");
    if (!outcome) return;
    // A top-up buys more of the entry's outcome only. A move that flipped waits for its return, or, with an entry
    // left in the window, is a new entry (the top-up ends).
    const asTopUp = topUp && outcome.tokenId === w.lastToken;
    if (topUp && !asTopUp && w.entries >= p.maxEntriesPerMarket) return;
    if (this.stale.has(`market|${outcome.tokenId}`)) return;
    const book = this.ctx.book(outcome.tokenId);
    if (!book || book.bestAsk === null || book.bestAsk > p.maxEntryPrice) return;

    const want = asTopUp ? w.toBuy : p.orderSizeUsd;
    const cash = this.ctx.cash();
    const amount = usd(roundSize(min(want, cash), 2, "floor"));
    // A marketable BUY needs $1; the minimum size in shares binds resting orders only.
    if (amount < MIN_BUY_USD) {
      if (asTopUp)
        this.endTopUp(
          w,
          cash < want ? `free cash ${formatUsd(cash)} is below the $1 minimum` : `the rest is below the $1 minimum`,
        );
      else
        this.warnOnce(
          `size:${m.marketId}`,
          `Order size ${formatUsd(amount)} is below the $1 minimum — entry skipped`,
          m,
        );
      return;
    }
    if (topUp && !asTopUp) this.endTopUp(w, `the move flipped to ${outcome.outcome}`);
    if (!asTopUp) {
      w.entries += 1;
      w.target = p.orderSizeUsd;
      w.toBuy = p.orderSizeUsd;
      w.entryOrders.clear();
    }
    w.topUp = asTopUp;
    w.lastToken = outcome.tokenId;
    w.entryOrder = this.ctx.place({
      tokenId: outcome.tokenId,
      side: "BUY",
      type: "MARKET",
      tif: "FAK",
      price: p.maxEntryPrice,
      amount,
    });
    w.entryOrders.add(w.entryOrder);
    this.ctx.log(
      "INFO",
      "STRATEGY",
      `${reversal ? "Reversal" : "Momentum"} ${asTopUp ? "top-up" : "entry"}: ${outcome.outcome} on ${m.title}`,
      {
        marketId: m.marketId,
        move: move.toString(),
        ask: book.bestAsk.toString(),
        amount: amount.toString(),
        entry: w.entries,
      },
    );
  }

  private onEntryUpdate(w: Window, ev: OrderUpdate): void {
    if (ev.status === "rejected") {
      w.entryOrder = null;
      if (w.topUp && FINAL_TOP_UP_REJECTS.some((re) => re.test(ev.reason ?? "")))
        return this.endTopUp(w, `rejected: ${ev.reason}`);
      if (!w.topUp) this.dropEntry(w);
      this.backoff(w, ev.reason);
      return;
    }
    if (ev.status !== "filled" && ev.status !== "cancelled") return;
    w.entryOrder = null;
    if (ev.filled === 0n) {
      // FAK killed without a fill: the entry (or this top-up) did not happen.
      if (!w.topUp) this.dropEntry(w);
      this.retryIn(w, NO_FILL_COOLDOWN_MS);
      return;
    }
    w.failures = 0;
    // The order's fills came before this update (`onFill`) and already took their notional off `toBuy`.
    if (w.toBuy >= MIN_BUY_USD) {
      this.ctx.log(
        "INFO",
        "STRATEGY",
        `Entry ${this.bought(w)} of ${formatUsd(w.target)} filled — topping up the rest`,
        {
          marketId: w.market.marketId,
          left: w.toBuy.toString(),
        },
      );
      this.retryIn(w, TOP_UP_DELAY_MS);
    } else w.toBuy = 0n;
    if (w.lastToken) this.placeTakeProfit(w, w.lastToken);
  }

  private dropEntry(w: Window): void {
    w.entries -= 1;
    w.toBuy = 0n;
  }

  private endTopUp(w: Window, why: string): void {
    this.ctx.log("INFO", "STRATEGY", `Entry ended at ${this.bought(w)} of ${formatUsd(w.target)}: ${why}`, {
      marketId: w.market.marketId,
    });
    w.toBuy = 0n;
  }

  private bought(w: Window): string {
    return formatUsd(w.target > w.toBuy ? w.target - w.toBuy : 0n);
  }

  /* ---------------------------------------------------------------- take-profit */

  private placeTakeProfit(w: Window, tokenId: string): void {
    const p = this.ctx.params;
    const pos = this.ctx.position(tokenId);
    if (!pos || !w.market.acceptingOrders) return;
    const size = shares(roundSize(pos.freeShares, 2, "floor"));
    const minSize = this.ctx.book(tokenId)?.minOrderSize ?? w.market.minOrderSize;
    if (size <= 0n || w.mergeTp.has(tokenId)) return;
    if (size < minSize) {
      const resting = this.tpOf(w, tokenId);
      if (resting.length > 0) {
        // Too few new shares (a small top-up) for a take-profit of their own: one for the token's whole position
        // instead, placed when its resting ones are cancelled.
        w.mergeTp.add(tokenId);
        for (const id of resting) this.ctx.cancel(id);
        this.ctx.setTimer(`tp:${w.market.marketId}`, TP_MERGE_TIMEOUT_MS);
        return;
      }
      this.warnOnce(
        `tpmin:${w.market.marketId}`,
        `Position below the minimum order size — held to resolution`,
        w.market,
      );
      return;
    }
    const id = this.ctx.place({ tokenId, side: "SELL", type: "LIMIT", tif: "GTC", price: p.takeProfitPrice, size });
    w.tpOrders.set(id, tokenId);
  }

  private tpOf(w: Window, tokenId: string): string[] {
    return [...w.tpOrders].filter(([, t]) => t === tokenId).map(([id]) => id);
  }

  private onTakeProfitUpdate(w: Window, ev: OrderUpdate): void {
    if (ev.status === "rejected") {
      w.tpOrders.delete(ev.clientOrderId);
      if (this.tpOf(w, ev.tokenId).length === 0) w.mergeTp.delete(ev.tokenId);
      if (FINAL_TP_REJECTS.some((re) => re.test(ev.reason ?? ""))) {
        this.warnOnce(`tp:${w.market.marketId}`, `Take-profit rejected: ${ev.reason} — held to resolution`, w.market);
        return;
      }
      const delay = this.nextDelay(w);
      this.ctx.log("WARN", "STRATEGY", `Take-profit rejected: ${ev.reason ?? "unknown"} — retry in ${delay / 1000}s`, {
        marketId: w.market.marketId,
      });
      this.ctx.setTimer(`tp:${w.market.marketId}`, delay);
      return;
    }
    if (ev.status === "filled") w.failures = 0;
    if (ev.status !== "filled" && ev.status !== "cancelled") return;
    w.tpOrders.delete(ev.clientOrderId);
    if (w.mergeTp.has(ev.tokenId) && this.tpOf(w, ev.tokenId).length === 0) {
      w.mergeTp.delete(ev.tokenId);
      this.placeTakeProfit(w, ev.tokenId);
    }
  }

  /* ---------------------------------------------------------------- helpers */

  private nextDelay(w: Window): number {
    w.failures += 1;
    return Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** (w.failures - 1));
  }

  private retryIn(w: Window, delay: number): void {
    w.retryAt = this.ctx.now() + delay;
    this.ctx.setTimer(`retry:${w.market.marketId}`, delay);
  }

  private backoff(w: Window, reason: string | undefined): void {
    const delay = this.nextDelay(w);
    this.retryIn(w, delay);
    this.ctx.log("WARN", "STRATEGY", `Entry rejected: ${reason ?? "unknown"} — retry in ${delay / 1000}s`, {
      marketId: w.market.marketId,
    });
  }

  private warnOnce(key: string, message: string, m: MarketInfo): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.ctx.log("WARN", "STRATEGY", message, { marketId: m.marketId });
  }
}

const formatUsd = (v: bigint): string => `$${formatDec(v, 6, { fixed: 2, rounding: "floor" })}`;

export const strategy: StrategyDefinition<MomentumParams> = {
  manifest,
  create: (ctx) => new Momentum(ctx),
};

export default strategy;
