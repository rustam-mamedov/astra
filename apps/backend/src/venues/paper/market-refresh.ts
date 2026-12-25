import type { SimMarket } from "../sim/exchange/core.js";
import type { RestBudget } from "./rest-budget.js";

/**
 * Market-state poll of the paper venue: the catalog owns a market's parameters, the venue polls only
 * its state (open / not accepting orders / closed). Every `fullMs` (30 s) all active markets; from
 * `endDate − nearWindowMs` until the market is closed, every `nearMs` (2 s). Single-flight, within the REST budget
 * (a Gamma lookup by condition id costs 2 requests: open and closed keysets).
 */

export interface MarketState {
  conditionId: string;
  closed: boolean;
  acceptingOrders: boolean;
}

export interface MarketRefreshOptions {
  budget: RestBudget;
  fetch(conditionIds: readonly string[]): Promise<MarketState[]>;
  /** Requests one `fetch` of a chunk costs (default 2). */
  costPerFetch?: number;
  active(): Iterable<SimMarket>;
  /** A market's state differs from the venue's: apply it (close → cancel its orders). */
  apply(m: SimMarket, s: MarketState): void;
  now?: () => number;
  log?: (level: "info" | "warn", msg: string, fields?: Record<string, unknown>) => void;
  fullMs?: number;
  nearMs?: number;
  nearWindowMs?: number;
  chunk?: number;
}

export class MarketRefresh {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private lastFull = Number.NEGATIVE_INFINITY;

  constructor(private readonly o: MarketRefreshOptions) {}

  start(): void {
    this.timer ??= setInterval(() => void this.runOnce(), this.o.nearMs ?? 2_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Markets due now; `full` also when the full period elapsed. */
  due(): { markets: SimMarket[]; full: boolean } {
    const now = (this.o.now ?? Date.now)();
    const full = now - this.lastFull >= (this.o.fullMs ?? 30_000);
    const near = this.o.nearWindowMs ?? 10_000;
    const out = new Map<string, SimMarket>();
    for (const m of this.o.active()) {
      if (m.closed) continue;
      if (full || (m.endDate !== null && now >= m.endDate - near)) out.set(m.conditionId.toLowerCase(), m);
    }
    return { markets: [...out.values()], full };
  }

  runOnce(): Promise<void> {
    this.running ??= this.poll().finally(() => (this.running = null));
    return this.running;
  }

  private async poll(): Promise<void> {
    const { markets, full } = this.due();
    if (full) this.lastFull = (this.o.now ?? Date.now)();
    const size = this.o.chunk ?? 50;
    for (let i = 0; i < markets.length; i += size) {
      const chunk = markets.slice(i, i + size);
      let states: MarketState[];
      try {
        await this.o.budget.take(this.o.costPerFetch ?? 2);
        states = await this.o.fetch(chunk.map((m) => m.conditionId));
      } catch (err) {
        this.o.log?.("warn", "paper market refresh failed", { err: String(err) });
        continue;
      }
      const byId = new Map(states.map((s) => [s.conditionId.toLowerCase(), s]));
      for (const m of chunk) {
        const s = byId.get(m.conditionId.toLowerCase());
        if (!s || (s.closed === m.closed && s.acceptingOrders === m.acceptingOrders)) continue;
        if (m.closed && !s.closed) continue; // never reopens
        this.o.apply(m, s);
      }
    }
  }
}
