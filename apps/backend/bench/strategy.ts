import { ONE, price as asPrice, usd, type StrategyManifest } from "@astra/shared";
import type {
  BookEvent,
  OrderUpdate,
  StrategyContext,
  StrategyDefinition,
  StrategyInstance,
} from "../src/engine/strategy-sdk/index.js";
import type { BenchMarket } from "./session.js";

/**
 * Synthetic place / cancel bot of the benchmark, not a trading strategy:
 * - `intervalMs` > 0: on a book event, at most once per `intervalMs`, cancels its order on that token (if any) and
 *   places a post-only BUY of the minimum size five ticks under the best bid — a steady place + cancel stream;
 * - `flood` > 0: places `flood` such orders on every book event (at most `maxInFlight` not yet answered) and cancels
 *   each one when it is accepted — demand far above the account's rate limit (the independence check);
 * - `takeEvery` > 0 (paper bots of the benchmark): every n-th placement of the `intervalMs` stream is a
 *   marketable BUY instead (MARKET FAK for `TAKE_USD`, worst price = the best ask) that takes liquidity from the
 *   replayed book, so the paper venue fills and the paper user WS books trades; the resting order stays.
 */
export interface BenchParams {
  intervalMs: number;
  flood: number;
  maxInFlight: number;
  takeEvery: number;
}

/** Notional of one taking order (`takeEvery`): above the venue's $1 minimum of a marketable BUY. */
const TAKE_USD = 2n * ONE;

export const BENCH_STRATEGY_ID = "bench-quoter";
const BENCH_STRATEGY_VERSION = "1.0.0";

function benchManifest(markets: readonly BenchMarket[]): StrategyManifest {
  return {
    id: BENCH_STRATEGY_ID,
    name: "Bench quoter",
    version: BENCH_STRATEGY_VERSION,
    platform: "polymarket",
    description: "Synthetic place / cancel load (benchmark only).",
    markets: markets.map((m) => ({
      id: m.conditionId,
      kind: "market",
      title: m.question,
      category: "Bench",
      outcomes: ["Yes", "No"],
    })),
    marketSelection: { min: 1, max: markets.length },
    params: [
      { key: "intervalMs", label: "Interval", type: "integer", default: 400, min: 0, max: 60_000 },
      { key: "flood", label: "Flood", type: "integer", default: 0, min: 0, max: 100 },
      { key: "maxInFlight", label: "Max in flight", type: "integer", default: 200, min: 1, max: 10_000 },
      { key: "takeEvery", label: "Take every n-th", type: "integer", default: 0, min: 0, max: 1_000 },
    ],
  };
}

/** Demand of the bots (orders placed, risk-gate / queue rejections) per bot id, read by the benchmark. */
class BenchStats {
  placed = 0;
  /** Marketable orders of `takeEvery` (paper bots). */
  taken = 0;
  readonly byBot = new Map<string, { placed: number; rejected: number }>();
  of(botId: string): { placed: number; rejected: number } {
    let b = this.byBot.get(botId);
    if (!b) this.byBot.set(botId, (b = { placed: 0, rejected: 0 }));
    return b;
  }
  snapshot(): { placed: number; taken: number; byBot: Map<string, { placed: number; rejected: number }> } {
    return { placed: this.placed, taken: this.taken, byBot: new Map([...this.byBot].map(([k, v]) => [k, { ...v }])) };
  }
}
export const benchStats = new BenchStats();

class BenchQuoter implements StrategyInstance {
  /** tokenId → clientOrderId of the resting order. */
  private readonly resting = new Map<string, string>();
  private inFlight = 0;
  private lastAt = 0;
  /** Placements of the `intervalMs` stream (`takeEvery`). */
  private n = 0;
  private readonly stats: { placed: number; rejected: number };

  constructor(private readonly ctx: StrategyContext<BenchParams>) {
    this.stats = benchStats.of(ctx.botId);
  }

  private place(intent: Parameters<StrategyContext["place"]>[0]): string {
    benchStats.placed++;
    this.stats.placed++;
    return this.ctx.place(intent);
  }

  onBook(ev: BookEvent): void {
    const p = this.ctx.params;
    const bid = ev.book.bestBid;
    if (bid === null) return;
    const tick = ev.book.tickSize;
    const price = asPrice(bid - 5n * tick >= tick ? bid - 5n * tick : tick);
    const intent = {
      tokenId: ev.tokenId,
      side: "BUY" as const,
      type: "LIMIT" as const,
      tif: "GTC" as const,
      price,
      size: ev.book.minOrderSize,
      postOnly: true,
    };
    if (p.flood > 0) {
      for (let i = 0; i < p.flood && this.inFlight < p.maxInFlight; i++) {
        this.place(intent);
        this.inFlight++;
      }
      return;
    }
    const now = this.ctx.now();
    if (now - this.lastAt < p.intervalMs) return;
    this.lastAt = now;
    const ask = ev.book.bestAsk;
    if (p.takeEvery > 0 && ++this.n % p.takeEvery === 0 && ask !== null) {
      benchStats.taken++;
      this.place({ tokenId: ev.tokenId, side: "BUY", type: "MARKET", tif: "FAK", price: ask, amount: usd(TAKE_USD) });
      return;
    }
    const prev = this.resting.get(ev.tokenId);
    if (prev !== undefined) this.ctx.cancel(prev);
    this.resting.set(ev.tokenId, this.place(intent));
  }

  onOrderUpdate(ev: OrderUpdate): void {
    if (ev.status === "rejected") this.stats.rejected++;
    if (this.ctx.params.flood > 0) {
      if (ev.status === "accepted") {
        this.inFlight--;
        this.ctx.cancel(ev.clientOrderId);
      } else if (ev.status === "rejected") {
        this.inFlight--;
      }
      return;
    }
    if (ev.status === "accepted" || ev.status === "partially_filled") return;
    if (this.resting.get(ev.tokenId) === ev.clientOrderId) this.resting.delete(ev.tokenId);
  }
}

export const benchStrategy = (markets: readonly BenchMarket[]): StrategyDefinition<BenchParams> => ({
  manifest: benchManifest(markets),
  create: (ctx) => new BenchQuoter(ctx),
});
