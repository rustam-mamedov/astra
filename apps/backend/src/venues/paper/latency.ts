import type { RouteInfo } from "../sim/exchange/server.js";
import type { RttCalibration, RttHistogram, RttOp } from "./types.js";

/**
 * Latency model of the paper origin (DEC-047). A request arriving at `t` takes effect in the worker at
 * `t_eff = max(t_eff_prev(apiKey), t + RTT/2 + L̂)` — the one-way network time plus the worker's own market-data lag,
 * monotone per API key so a sampled delay never reorders a replace before its cancel (the taker-delay hold is not
 * part of it) — and is answered at `max(t + RTT, done + commit)`.
 *
 * RTT per op: sampled from the live histograms of `rttCalibration` (linear interpolation inside a bucket) when the
 * op has ≥ 200 observations, else from a shifted lognormal fitted to measurements from a cloud server in Europe
 * (POST p50 61.3 ms, p99 ≈ 95 ms; DELETE p99 126 ms). `PAPER_LATENCY=off`: no delay at all (responses still wait for the commit).
 * `L̂`: EWMA of the lag of the worker's market WS (venue timestamp → receipt, corrected by the server clock offset),
 * clipped to [0, 500] ms.
 */

export type LatencyMode = "model" | "off";

export interface LatencyOptions {
  mode: LatencyMode;
  random?: () => number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** EWMA weight of a new lag sample (default 0.05). */
  lagAlpha?: number;
}

const MIN_OBSERVATIONS = 200;
const LAG_MAX_MS = 500;

/** Shifted lognormal, ms: `shift + exp(mu + sigma·z)`. */
interface LogNormal {
  shift: number;
  mu: number;
  sigma: number;
}

const Z99 = 2.3263;
const POST: LogNormal = { shift: 40, mu: Math.log(21.3), sigma: Math.log((95 - 40) / 21.3) / Z99 };
const CANCEL: LogNormal = { shift: 40, mu: Math.log(25), sigma: Math.log((126 - 40) / 25) / Z99 };

const FALLBACK: Record<RttOp, LogNormal> = {
  post_marketable: POST,
  post_marketable_itode: POST,
  post_marketable_sports: POST,
  post_resting: POST,
  cancel: CANCEL,
  read: POST,
};

/** The op a request is measured as: marketable = FOK / FAK (the taker-delay hold is modelled by the core). */
export function classify(r: Pick<RouteInfo, "method" | "path" | "body">): RttOp {
  if (r.method === "DELETE") return "cancel";
  if (r.method === "POST" && (r.path === "/order" || r.path === "/orders")) {
    try {
      const b = JSON.parse(r.body) as unknown;
      const items = Array.isArray(b) ? b : [b];
      const marketable = items.some((x) => {
        const t = (x as { orderType?: unknown } | null)?.orderType;
        return t === "FOK" || t === "FAK";
      });
      return marketable ? "post_marketable" : "post_resting";
    } catch {
      return "post_resting";
    }
  }
  return "read";
}

/**
 * Samples a value (seconds) from a cumulative histogram, linear inside the bucket. An observation above the last
 * bound counts as that bound: the far tail is cut off, which is slightly optimistic.
 */
export function sampleHistogram(h: RttHistogram, u: number): number {
  const target = u * h.count;
  let prevCount = 0;
  let prevLe = 0;
  for (let i = 0; i < h.le.length; i++) {
    const c = h.counts[i]!;
    const le = h.le[i]!;
    if (target <= c && c > prevCount) return prevLe + ((target - prevCount) / (c - prevCount)) * (le - prevLe);
    prevCount = c;
    prevLe = le;
  }
  return h.le.at(-1) ?? 0;
}

function normal(random: () => number): number {
  const u = Math.max(random(), 1e-12);
  const v = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export class LatencyModel {
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private calibration: RttCalibration | null = null;
  private lagMs: number | null = null;
  private readonly effective = new Map<string, number>();

  constructor(readonly o: LatencyOptions) {
    this.random = o.random ?? Math.random;
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms).unref()));
  }

  get mode(): LatencyMode {
    return this.o.mode;
  }

  /** `L̂`, ms (0 before the first sample and with `off`). */
  get lag(): number {
    return this.o.mode === "off" ? 0 : (this.lagMs ?? 0);
  }

  setCalibration(c: RttCalibration): void {
    this.calibration = c;
  }

  /** Whether `op` samples from the live calibration. */
  calibrated(op: RttOp): boolean {
    const h = this.calibration?.ops[op];
    return !!h && h.count >= MIN_OBSERVATIONS && h.le.length > 0;
  }

  /** One observed market-data lag, ms (may be negative before the clock offset settles). */
  observeLag(ms: number): void {
    if (!Number.isFinite(ms)) return;
    const x = Math.min(LAG_MAX_MS, Math.max(0, ms));
    const a = this.o.lagAlpha ?? 0.05;
    this.lagMs = this.lagMs === null ? x : this.lagMs + a * (x - this.lagMs);
  }

  /** Round trip of one request, ms. */
  rtt(op: RttOp): number {
    if (this.o.mode === "off") return 0;
    const h = this.calibration?.ops[op];
    if (h && this.calibrated(op)) return sampleHistogram(h, this.random()) * 1000;
    const f = FALLBACK[op];
    return f.shift + Math.exp(f.mu + f.sigma * normal(this.random));
  }

  /** Effective time of a request of `apiKey` arriving at `t` with round trip `rtt` (monotone per key). */
  effectiveAt(apiKey: string, t: number, rtt: number): number {
    if (this.o.mode === "off") return t;
    const eff = Math.max(this.effective.get(apiKey) ?? 0, t + rtt / 2 + this.lag);
    this.effective.set(apiKey, eff);
    if (this.effective.size > 10_000) this.prune(t);
    return eff;
  }

  /**
   * `SimExchangeOptions.around`: waits until the request takes effect, runs it, waits for its commit (`commit`),
   * answers not before `t + RTT`.
   */
  async around<T>(r: RouteInfo, run: () => Promise<T>, commit: () => Promise<void>): Promise<T> {
    const t = this.now();
    const rtt = this.rtt(classify(r));
    const eff = this.effectiveAt(r.apiKey, t, rtt);
    await this.until(eff);
    try {
      return await run();
    } finally {
      await commit();
      await this.until(t + rtt);
    }
  }

  private async until(at: number): Promise<void> {
    const ms = at - this.now();
    if (ms >= 1) await this.sleep(ms);
  }

  private prune(now: number): void {
    for (const [k, v] of this.effective) if (v < now - 60_000) this.effective.delete(k);
  }
}
