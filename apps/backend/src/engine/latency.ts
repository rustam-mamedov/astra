/**
 * Latency segments of the hot path, measured on the monotonic clock (`process.hrtime.bigint()`, ns):
 *
 * - `ws_to_callbacks`    — market WS frame received → parsed, book updated, every strategy callback of it returned;
 * - `strategy_callback`  — one strategy callback of one bot (budget p99 0.5 ms);
 * - `place_to_gate`      — `place()` → risk gate passed;
 * - `gate_to_send`       — risk gate passed → HTTP request bytes written (limiter, worker hand-off, signing,
 *                          journal); the stamp of the write is taken in the executor;
 * - `ack_to_event`       — HTTP response received → order status updated and the strategy told;
 * - `fill_to_accounting` — user WS frame of a trade received → cash / position / PnL booked, stop-loss checked;
 * - `exchange_rtt`       — request written → response received (network + venue, not a budget: `astra_exchange_rtt_seconds`).
 *
 * The engine publishes them as `astra_latency_seconds{segment}` (and `astra_strategy_callback_seconds{strategy}`);
 * the benchmark plugs in `LatencyRecorder` instead.
 */
import { Histogram, type Registry } from "prom-client";

const LATENCY_SEGMENTS = [
  "ws_to_callbacks",
  "strategy_callback",
  "place_to_gate",
  "gate_to_send",
  "ack_to_event",
  "fill_to_accounting",
] as const;
export type LatencySegment = (typeof LATENCY_SEGMENTS)[number];

export interface LatencySink {
  /** `botId` for per-bot segments (the benchmark's independence check); the metrics ignore it. */
  record(segment: LatencySegment, ns: bigint, botId?: string): void;
  strategyCallback(strategyId: string, ns: bigint): void;
  exchangeRtt(endpoint: string, ns: bigint): void;
}

/** 5 µs … 1 s: the budgets are 0.05–3 ms. */
const BUCKETS = [5e-6, 1e-5, 2.5e-5, 5e-5, 1e-4, 2e-4, 5e-4, 1e-3, 2e-3, 3e-3, 5e-3, 1e-2, 2.5e-2, 5e-2, 0.1, 0.25, 1];
const RTT_BUCKETS = [0.005, 0.01, 0.02, 0.03, 0.04, 0.05, 0.075, 0.1, 0.15, 0.25, 0.5, 1, 2.5];

const seconds = (ns: bigint): number => Number(ns) / 1e9;

export class PromLatency implements LatencySink {
  private readonly segments: Map<LatencySegment, { observe(v: number): void }>;
  private readonly callbacks: Histogram<"strategy">;
  private readonly rtt: Histogram<"endpoint">;
  private readonly byStrategy = new Map<string, { observe(v: number): void }>();
  private readonly byEndpoint = new Map<string, { observe(v: number): void }>();

  constructor(registry: Registry) {
    const registers = [registry];
    const h = new Histogram({
      name: "astra_latency_seconds",
      help: "Engine-internal latency segments",
      labelNames: ["segment"],
      buckets: BUCKETS,
      registers,
    });
    // Label children bound once: `observe` on the hot path is a plain call.
    this.segments = new Map(LATENCY_SEGMENTS.map((s) => [s, h.labels(s)] as const));
    this.callbacks = new Histogram({
      name: "astra_strategy_callback_seconds",
      help: "Strategy callback time per event",
      labelNames: ["strategy"],
      buckets: BUCKETS,
      registers,
    });
    this.rtt = new Histogram({
      name: "astra_exchange_rtt_seconds",
      help: "Order request written → response received",
      labelNames: ["endpoint"],
      buckets: RTT_BUCKETS,
      registers,
    });
  }

  record(segment: LatencySegment, ns: bigint): void {
    this.segments.get(segment)?.observe(seconds(ns));
  }

  strategyCallback(strategyId: string, ns: bigint): void {
    let c = this.byStrategy.get(strategyId);
    if (!c) this.byStrategy.set(strategyId, (c = this.callbacks.labels(strategyId)));
    c.observe(seconds(ns));
  }

  exchangeRtt(endpoint: string, ns: bigint): void {
    let c = this.byEndpoint.get(endpoint);
    if (!c) this.byEndpoint.set(endpoint, (c = this.rtt.labels(endpoint)));
    c.observe(seconds(ns));
  }
}

/** Growable sample buffer, ns as float64 (exact below 2^53 ns ≈ 104 days). */
class Samples {
  private buf = new Float64Array(4096);
  n = 0;
  push(v: number): void {
    if (this.n === this.buf.length) {
      const next = new Float64Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.n++] = v;
  }
  sorted(): Float64Array {
    return this.buf.slice(0, this.n).sort();
  }
}

export interface SegmentStats {
  count: number;
  /** Milliseconds. */
  p50: number;
  p90: number;
  p99: number;
  max: number;
}

function statsOf(sorted: Float64Array): SegmentStats {
  const n = sorted.length;
  const at = (p: number) => (n === 0 ? 0 : sorted[Math.min(n - 1, Math.ceil((p / 100) * n) - 1)]! / 1e6);
  return { count: n, p50: at(50), p90: at(90), p99: at(99), max: n === 0 ? 0 : sorted[n - 1]! / 1e6 };
}

/** In-memory sink of the benchmark: every sample, per segment and (for `gate_to_send`) per bot. */
export class LatencyRecorder implements LatencySink {
  private enabled = false;
  private readonly segs = new Map<string, Samples>();
  private readonly perBot = new Map<string, Samples>();

  /** Samples are kept only between `start()` and `stop()` (warm-up excluded). */
  start(): void {
    this.segs.clear();
    this.perBot.clear();
    this.enabled = true;
  }

  stop(): void {
    this.enabled = false;
  }

  private add(key: string, ns: bigint): void {
    let s = this.segs.get(key);
    if (!s) this.segs.set(key, (s = new Samples()));
    s.push(Number(ns));
  }

  record(segment: LatencySegment, ns: bigint, botId?: string): void {
    if (!this.enabled) return;
    this.add(segment, ns);
    if (segment === "gate_to_send" && botId !== undefined) {
      let s = this.perBot.get(botId);
      if (!s) this.perBot.set(botId, (s = new Samples()));
      s.push(Number(ns));
    }
  }

  strategyCallback(): void {}

  exchangeRtt(_endpoint: string, ns: bigint): void {
    if (this.enabled) this.add("exchange_rtt", ns);
  }

  stats(key: string): SegmentStats {
    return statsOf(this.segs.get(key)?.sorted() ?? new Float64Array(0));
  }

  /** `gate_to_send` of one bot: its sent orders and their latency. */
  botStats(botId: string): SegmentStats {
    return statsOf(this.perBot.get(botId)?.sorted() ?? new Float64Array(0));
  }
}
