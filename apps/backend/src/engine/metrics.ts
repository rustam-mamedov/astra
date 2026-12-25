/**
 * Engine counters outside the latency segments (`latency.ts`) and the persister (`persist/metrics.ts`):
 * - `astra_orders_total{status}` — `submitted` when the request is handed to the executor, then the final status of
 *   every order (`filled`, `cancelled`, `rejected`; a gate reject counts as `rejected` without `submitted`;
 *   a BUY outside the bot's trading schedule counts as `rejected_schedule`: expected, not an alert);
 * - `astra_rate_limit_wait_seconds` — time an order / cancel request waited for tokens in the account's limiter
 *   (0 for an immediate grant);
 * - `astra_invariant_violations_total{kind}` — `pnl` (total ≠ realized + unrealized) and `fill` (a fill the
 *   accounting could not book), one per episode.
 */
import { Counter, Histogram, type Registry } from "prom-client";
import type { EngineOrderStatus } from "./model.js";

export type OrderMetricStatus =
  "submitted" | Extract<EngineOrderStatus, "filled" | "cancelled" | "rejected"> | "rejected_schedule";
export type InvariantKind = "pnl" | "fill";

export interface EngineMetrics {
  order(status: OrderMetricStatus): void;
  /** Milliseconds from `request()` to the grant. */
  rateLimitWait(ms: number): void;
  invariantViolation(kind: InvariantKind): void;
}

export class PromEngineMetrics implements EngineMetrics {
  private readonly orders: Map<OrderMetricStatus, { inc(): void }>;
  private readonly wait: Histogram;
  private readonly invariants: Counter<"kind">;

  constructor(registry: Registry) {
    const registers = [registry];
    const orders = new Counter({
      name: "astra_orders_total",
      help: "Orders by status (submitted, then the final one)",
      labelNames: ["status"],
      registers,
    });
    const statuses: OrderMetricStatus[] = ["submitted", "filled", "cancelled", "rejected", "rejected_schedule"];
    // Bound once: the hot path calls `inc` on a child.
    this.orders = new Map(statuses.map((s) => [s, orders.labels(s)] as const));
    this.wait = new Histogram({
      name: "astra_rate_limit_wait_seconds",
      help: "Time a request waited for tokens in the account's rate limiter",
      buckets: [0, 0.001, 0.005, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers,
    });
    this.invariants = new Counter({
      name: "astra_invariant_violations_total",
      help: "Accounting invariant violations (one per episode)",
      labelNames: ["kind"],
      registers,
    });
  }

  order(status: OrderMetricStatus): void {
    this.orders.get(status)?.inc();
  }

  rateLimitWait(ms: number): void {
    this.wait.observe(ms / 1000);
  }

  invariantViolation(kind: InvariantKind): void {
    this.invariants.inc({ kind });
  }
}
