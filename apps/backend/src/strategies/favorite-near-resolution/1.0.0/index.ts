/**
 * Favorite Near Resolution v1.0.0.
 *
 * Idea: an outcome the market already prices close to $1 shortly before the end usually wins; buy it and hold it to
 * resolution. One lost position costs as much as many won ones bring in, hence the exit threshold.
 *
 * Inputs: the order books and end dates of the selected markets. No external feed.
 *
 * Entry (a scan every 30 s):
 * - a market qualifies when it is open and `endDate − now ≤ maxHoursToResolution`;
 * - an outcome's price is its book mid; `favorite_only` considers the highest-priced outcome, `any_above_threshold`
 *   every outcome priced `≥ minProbability` (the same set for a binary market, since `minProbability ≥ 0.8`);
 * - MARKET FAK BUY at worst price = best ask, for `maxPositionUsd − cost basis already in the market`.
 *
 * Exit: when the mid of a held outcome falls `< exitBelowPrice` (checked on every book update and scan) → MARKET FAK
 * SELL of the free shares at worst price = best bid; that outcome is not bought again. Otherwise held to resolution.
 *
 * Restart: orders in flight are adopted and the markets are scanned at once; positions come from the engine. The list
 * of outcomes sold by the exit is not stored: after a restart such an outcome can be bought again if its price is back
 * at `minProbability`.
 *
 * No entries or exits on stale data; a rejected order backs off on a timer (1 s doubling to 60 s).
 */
import { ONE, min, mulDiv, priceToCents, roundSize, shares, usd, type StrategyManifest } from "@astra/shared";
import type {
  BookEvent,
  DataStaleEvent,
  MarketInfo,
  OrderUpdate,
  Price,
  StrategyContext,
  StrategyDefinition,
  StrategyInstance,
  Usd,
} from "../../../engine/strategy-sdk/index.js";
import { FAVORITE_MARKETS } from "./markets.js";

export interface FavoriteParams {
  minProbability: Price;
  /** Hours in micros (`"24"` → `24_000_000n`). */
  maxHoursToResolution: bigint;
  maxPositionUsd: Usd;
  exitBelowPrice: Price;
  sideSelection: "favorite_only" | "any_above_threshold";
}

const DESCRIPTION = `
Buys the **heavy favorite** shortly before a market resolves and holds it to redemption — collecting
the last few cents between the market price and $1.

### How it works
- Scans the selected markets every 30 seconds and considers only those resolving within \`maxHoursToResolution\` hours.
- Enters when an outcome trades at or above \`minProbability\`, up to \`maxPositionUsd\` per market.
- With **Favorite only** it buys just the leading outcome; **Any above threshold** buys every outcome above the threshold (the same outcome in a two-outcome market).
- If the held outcome falls below \`exitBelowPrice\`, the position is sold at market to cap the loss and the outcome is not bought again.

### When it works well
- Sports and scheduled political or crypto-price markets where the outcome is nearly decided late.

### Risks
- Returns are small per trade while a single upset costs most of the stake — win rate must stay very high.
- Capital is locked until resolution; redemption can take several minutes after the event ends.
- No trades while market data is stale, including the stop-loss exit.
`.trim();

export const manifest: StrategyManifest = {
  id: "favorite-near-resolution",
  name: "Favorite Near Resolution",
  version: "1.0.0",
  platform: "polymarket",
  description: DESCRIPTION,
  markets: [...FAVORITE_MARKETS],
  marketSelection: { min: 1, max: 20 },
  params: [
    {
      key: "minProbability",
      label: "Min probability",
      description: "Enter only when the outcome trades at or above this price.",
      type: "price",
      default: "0.92",
      min: "0.8",
      max: "0.99",
      step: "0.01",
      required: true,
    },
    {
      key: "maxHoursToResolution",
      label: "Max hours to resolution",
      description: "Ignore markets resolving later than this.",
      type: "number",
      default: "24",
      min: "1",
      max: "168",
      step: "1",
      required: true,
    },
    {
      key: "maxPositionUsd",
      label: "Max position",
      description: "Maximum stake per market.",
      type: "usd",
      default: "25",
      min: "1",
      required: true,
    },
    {
      key: "exitBelowPrice",
      label: "Exit below",
      description: "Sell at market if the held outcome drops below this price.",
      type: "price",
      default: "0.8",
      min: "0.3",
      max: "0.95",
      step: "0.01",
      required: true,
    },
    {
      key: "sideSelection",
      label: "Side selection",
      description: "Which outcomes qualify for entry.",
      type: "enum",
      default: "favorite_only",
      options: [
        { value: "favorite_only", label: "Favorite only" },
        { value: "any_above_threshold", label: "Any above threshold" },
      ],
      required: true,
    },
  ],
};

export const SCAN_INTERVAL_MS = 30_000;
const SCAN = "scan";
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/** Pause between exit attempts of one token when a FAK sold nothing or only part. */
const EXIT_COOLDOWN_MS = 5_000;
const HOUR_MS = 3_600_000n;

interface Pending {
  id: string;
  tokenId: string;
  amount: bigint;
}

interface MarketState {
  failures: number;
  retryAt: number;
  entry: Pending | null;
}

interface ExitState {
  order: string | null;
  failures: number;
  retryAt: number;
}

class Favorites implements StrategyInstance {
  private readonly state = new Map<string, MarketState>();
  private readonly exits = new Map<string, ExitState>();
  /** Tokens sold by the stop: never bought again by this instance. */
  private readonly stoppedOut = new Set<string>();
  private readonly stale = new Set<string>();

  constructor(private readonly ctx: StrategyContext<FavoriteParams>) {}

  onStart(): void {
    // Restart: adopt in-flight orders (BUY → entry, SELL → exit), then scan at once.
    for (const m of this.ctx.markets()) {
      for (const o of m.outcomes) {
        for (const order of this.ctx.openOrders(o.tokenId)) {
          if (order.side === "BUY")
            this.market(m.marketId).entry = { id: order.clientOrderId, tokenId: o.tokenId, amount: order.amount ?? 0n };
          else this.exit(o.tokenId).order = order.clientOrderId;
        }
      }
    }
    this.scan();
  }

  onTimer(id: string): void {
    if (id === SCAN) return this.scan();
    const m = this.ctx
      .markets()
      .find((x) => id === `retry:${x.marketId}` || x.outcomes.some((o) => id === `exit:${o.tokenId}`));
    if (m) this.scanMarket(m);
  }

  onBook(ev: BookEvent): void {
    const m = this.ctx.markets().find((x) => x.marketId === ev.marketId);
    if (m) this.checkExit(m, ev.tokenId);
  }

  onDataStale(ev: DataStaleEvent): void {
    if (ev.source !== "market") return;
    if (ev.stale) this.stale.add(ev.key);
    else this.stale.delete(ev.key);
  }

  onMarketClosed(m: MarketInfo): void {
    this.state.delete(m.marketId);
    for (const o of m.outcomes) this.ctx.clearTimer(`exit:${o.tokenId}`);
    this.ctx.clearTimer(`retry:${m.marketId}`);
  }

  onOrderUpdate(ev: OrderUpdate): void {
    if (ev.side === "BUY") {
      for (const [marketId, s] of this.state) {
        if (s.entry?.id !== ev.clientOrderId) continue;
        if (ev.status === "rejected") {
          s.entry = null;
          s.failures += 1;
          const delay = backoffMs(s.failures);
          s.retryAt = this.ctx.now() + delay;
          this.ctx.setTimer(`retry:${marketId}`, delay);
          this.ctx.log("WARN", "STRATEGY", `Entry rejected: ${ev.reason ?? "unknown"} — retry in ${delay / 1000}s`, {
            marketId,
          });
        } else if (ev.status === "filled" || ev.status === "cancelled") {
          s.entry = null;
          if (ev.filled > 0n) s.failures = 0;
        }
        return;
      }
      return;
    }
    const x = this.exits.get(ev.tokenId);
    if (!x || x.order !== ev.clientOrderId) return;
    if (ev.status === "rejected") {
      x.order = null;
      x.failures += 1;
      const delay = backoffMs(x.failures);
      x.retryAt = this.ctx.now() + delay;
      this.ctx.setTimer(`exit:${ev.tokenId}`, delay);
      this.ctx.log("WARN", "STRATEGY", `Exit rejected: ${ev.reason ?? "unknown"} — retry in ${delay / 1000}s`, {
        tokenId: ev.tokenId,
      });
    } else if (ev.status === "filled" || ev.status === "cancelled") {
      x.order = null;
      // Whatever the FAK did not sell is retried after a pause (a thin book must not be hit every tick).
      x.retryAt = this.ctx.now() + EXIT_COOLDOWN_MS;
      if (this.ctx.position(ev.tokenId)) this.ctx.setTimer(`exit:${ev.tokenId}`, EXIT_COOLDOWN_MS);
    }
  }

  /* ---------------------------------------------------------------- scan */

  private scan(): void {
    this.ctx.setTimer(SCAN, SCAN_INTERVAL_MS);
    for (const m of this.ctx.markets()) this.scanMarket(m);
  }

  private scanMarket(m: MarketInfo): void {
    if (m.status !== "open" || !m.acceptingOrders) return;
    for (const o of m.outcomes) this.checkExit(m, o.tokenId);
    this.enter(m);
  }

  private market(marketId: string): MarketState {
    let s = this.state.get(marketId);
    if (!s) {
      s = { failures: 0, retryAt: 0, entry: null };
      this.state.set(marketId, s);
    }
    return s;
  }

  private exit(tokenId: string): ExitState {
    let x = this.exits.get(tokenId);
    if (!x) {
      x = { order: null, failures: 0, retryAt: 0 };
      this.exits.set(tokenId, x);
    }
    return x;
  }

  private enter(m: MarketInfo): void {
    const p = this.ctx.params;
    const now = this.ctx.now();
    const s = this.market(m.marketId);
    if (s.entry !== null || now < s.retryAt) return;
    const horizonMs = Number(mulDiv(p.maxHoursToResolution, HOUR_MS, ONE, "floor"));
    if (now >= m.endDate || m.endDate - now > horizonMs) return;
    if (m.outcomes.some((o) => this.stale.has(o.tokenId) || this.exits.get(o.tokenId)?.order)) return;

    const priced = m.outcomes
      .map((o) => ({ tokenId: o.tokenId, outcome: o.outcome, book: this.ctx.book(o.tokenId) }))
      .filter((o) => o.book?.mid !== null && o.book?.mid !== undefined);
    if (priced.length === 0) return;
    let candidates = priced.filter((o) => o.book!.mid! >= p.minProbability);
    if (p.sideSelection === "favorite_only") {
      const top = priced.reduce((a, b) => (b.book!.mid! > a.book!.mid! ? b : a));
      candidates = candidates.filter((o) => o.tokenId === top.tokenId);
    }

    let invested = 0n;
    for (const o of m.outcomes) invested += this.ctx.position(o.tokenId)?.costBasis ?? 0n;
    for (const c of candidates) {
      const book = c.book!;
      if (this.stoppedOut.has(c.tokenId) || book.mid! < p.exitBelowPrice) continue;
      if (book.bestAsk === null || book.bestAsk >= ONE) continue;
      const budget = p.maxPositionUsd - invested;
      const amount = roundSize(min(budget, this.ctx.cash()), 2, "floor");
      // A marketable BUY needs $1; the minimum size in shares binds resting orders only.
      if (amount < ONE) continue;
      const id = this.ctx.place({
        tokenId: c.tokenId,
        side: "BUY",
        type: "MARKET",
        tif: "FAK",
        price: book.bestAsk,
        amount: usd(amount),
      });
      s.entry = { id, tokenId: c.tokenId, amount };
      this.ctx.log("INFO", "STRATEGY", `Favorite entry: ${c.outcome} on ${m.title}`, {
        marketId: m.marketId,
        mid: book.mid!.toString(),
        ask: book.bestAsk.toString(),
        amount: amount.toString(),
      });
      return; // one order per market at a time; the next scan tops up
    }
  }

  /* ---------------------------------------------------------------- exit */

  private checkExit(m: MarketInfo, tokenId: string): void {
    const p = this.ctx.params;
    if (m.status !== "open" || !m.acceptingOrders || this.stale.has(tokenId)) return;
    const pos = this.ctx.position(tokenId);
    if (!pos || pos.freeShares <= 0n) return;
    const x = this.exit(tokenId);
    if (x.order !== null || this.ctx.now() < x.retryAt) return;
    const book = this.ctx.book(tokenId);
    if (!book || book.mid === null || book.bestBid === null || book.mid >= p.exitBelowPrice) return;
    const size = roundSize(pos.freeShares, 2, "floor");
    // The FAK SELL is not bound by the minimum order size; only a position under 0.01 shares cannot be sold.
    if (size <= 0n) {
      if (!this.stoppedOut.has(tokenId)) {
        this.stoppedOut.add(tokenId);
        this.ctx.log("WARN", "STRATEGY", `Position below 0.01 shares — held to resolution`, {
          marketId: m.marketId,
          tokenId,
        });
      }
      return;
    }
    this.stoppedOut.add(tokenId);
    x.order = this.ctx.place({
      tokenId,
      side: "SELL",
      type: "MARKET",
      tif: "FAK",
      price: book.bestBid,
      size: shares(size),
    });
    this.ctx.log(
      "INFO",
      "STRATEGY",
      `Exit below ${formatPrice(p.exitBelowPrice)}: selling ${pos.outcome} on ${m.title}`,
      {
        marketId: m.marketId,
        mid: book.mid.toString(),
        bid: book.bestBid.toString(),
        size: size.toString(),
      },
    );
  }
}

const backoffMs = (failures: number): number => Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** (failures - 1));
const formatPrice = (p: bigint): string => `${priceToCents(p)}¢`;

export const strategy: StrategyDefinition<FavoriteParams> = {
  manifest,
  create: (ctx) => new Favorites(ctx),
};

export default strategy;
