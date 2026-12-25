import type { Resolution } from "../polymarket/data-api.js";
import type { SimExchangeCore, SimMarket } from "../sim/exchange/core.js";
import type { RestBudget } from "./rest-budget.js";

/**
 * Resolution poller of the paper venue: the market WS `market_resolved` resolves a market at once
 * (winner 1 / 0); this poll covers what the socket does not say — payout vectors (0.5 / 0.5) and voided markets —
 * and markets whose event was missed. Every `intervalMs` it asks the Data API about the active markets past their
 * `endDate` (or closed) that the venue has not resolved yet, within the REST budget.
 */

/** Payout vector of a Data API resolution for the market's tokens (Gamma order); `null` = not final yet. */
export function outcomeOf(r: Resolution, tokenCount: number): bigint[] | "voided" | null {
  if (r.kind === "canceled") return "voided";
  if (r.kind !== "resolved" || !r.payouts || tokenCount !== r.payouts.length) return null;
  return [...r.payouts];
}

export interface ResolverOptions {
  core: SimExchangeCore;
  budget: RestBudget;
  /** Data API `/v2/resolutions` (batched by 20 per request). */
  fetch(conditionIds: readonly string[]): Promise<Resolution[]>;
  /** Markets with paper activity (retained, open orders, positions). */
  active(): Iterable<SimMarket>;
  now?: () => number;
  log?: (level: "info" | "warn", msg: string, fields?: Record<string, unknown>) => void;
  intervalMs?: number;
}

const BATCH = 20;

export class Resolver {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<number> | null = null;

  constructor(private readonly o: ResolverOptions) {}

  start(): void {
    this.timer ??= setInterval(() => void this.runOnce(), this.o.intervalMs ?? 10_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Markets due for a resolution check now. */
  due(): SimMarket[] {
    const now = (this.o.now ?? Date.now)();
    const out = new Map<string, SimMarket>();
    for (const m of this.o.active()) {
      if (this.o.core.wallets.resolution(m.conditionId)) continue;
      if (!m.closed && (m.endDate === null || now < m.endDate)) continue;
      out.set(m.conditionId.toLowerCase(), m);
    }
    return [...out.values()];
  }

  /** One poll (single-flight); resolves with the number of markets resolved. */
  runOnce(): Promise<number> {
    this.running ??= this.poll().finally(() => (this.running = null));
    return this.running;
  }

  private async poll(): Promise<number> {
    const markets = this.due();
    let n = 0;
    for (let i = 0; i < markets.length; i += BATCH) {
      const batch = markets.slice(i, i + BATCH);
      let res: Resolution[];
      try {
        await this.o.budget.take(1);
        res = await this.o.fetch(batch.map((m) => m.conditionId));
      } catch (err) {
        this.o.log?.("warn", "paper resolver: resolutions request failed", { err: String(err) });
        continue;
      }
      const byId = new Map(res.map((r) => [r.conditionId.toLowerCase(), r]));
      for (const m of batch) {
        const r = byId.get(m.conditionId.toLowerCase());
        const outcome = r ? outcomeOf(r, m.tokens.length) : null;
        if (outcome === null || this.o.core.wallets.resolution(m.conditionId)) continue;
        this.o.core.resolveMarket(m.conditionId, outcome);
        this.o.log?.("info", "paper market resolved", {
          conditionId: m.conditionId,
          outcome: outcome === "voided" ? "voided" : outcome.map(String),
        });
        n++;
      }
    }
    return n;
  }
}
