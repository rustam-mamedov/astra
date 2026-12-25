import type { Logger } from "pino";
import { Histogram, type Registry } from "prom-client";
import type { RttCalibration, RttHistogram, RttOp } from "../venues/paper/types.js";

/**
 * Request written → response received per venue and kind of request, `astra_venue_rtt_seconds`; the live observations
 * calibrate the latency model of the paper venue (DEC-047).
 * Fine buckets where the venue answers (40–100 ms by 5 ms, to 350 ms by 25 ms), coarse above.
 */
export const VENUE_RTT_BUCKETS: readonly number[] = (() => {
  const out: number[] = [];
  for (let ms = 40; ms <= 100; ms += 5) out.push(ms / 1000);
  for (let ms = 125; ms <= 350; ms += 25) out.push(ms / 1000);
  out.push(0.4, 0.5, 1, 2.5);
  return out;
})();

/** The calibration window: the last 24 h in 5-minute slots. */
export const RTT_SLOT_MS = 5 * 60_000;
export const RTT_WINDOW_MS = 24 * 3_600_000;
/** An op with fewer observations in the window is not sent (nor used for `D_itode`). */
export const RTT_MIN_COUNT = 200;

export type RttVenue = "live" | "paper";

interface SlotOp {
  /** Per-bucket (not cumulative) counts; the extra last cell is above the last bound. */
  counts: number[];
  sum: number;
}

/** The metric plus the live observations of the last 24 h (what the paper venue's latency model is fitted to). */
export class VenueRtt {
  private readonly hist: Histogram<"venue" | "op">;
  private readonly slots = new Map<number, Map<RttOp, SlotOp>>();
  private readonly startedAt: number;

  constructor(
    registry: Registry | null,
    private readonly now: () => number = Date.now,
  ) {
    this.hist = new Histogram({
      name: "astra_venue_rtt_seconds",
      help: "Venue request written → response received, by venue and kind of request",
      labelNames: ["venue", "op"],
      buckets: [...VENUE_RTT_BUCKETS],
      registers: registry ? [registry] : [],
    });
    this.startedAt = now();
  }

  observe(venue: RttVenue, op: RttOp, seconds: number): void {
    if (!(seconds >= 0) || !Number.isFinite(seconds)) return;
    this.hist.observe({ venue, op }, seconds);
    if (venue !== "live") return;
    const slot = Math.floor(this.now() / RTT_SLOT_MS);
    let ops = this.slots.get(slot);
    if (!ops) {
      this.slots.set(slot, (ops = new Map()));
      this.prune(slot);
    }
    let s = ops.get(op);
    if (!s) ops.set(op, (s = { counts: new Array<number>(VENUE_RTT_BUCKETS.length + 1).fill(0), sum: 0 }));
    let i = VENUE_RTT_BUCKETS.findIndex((le) => seconds <= le);
    if (i < 0) i = VENUE_RTT_BUCKETS.length;
    s.counts[i]!++;
    s.sum += seconds;
  }

  observeNs(venue: RttVenue, op: RttOp, ns: bigint): void {
    if (ns > 0n) this.observe(venue, op, Number(ns) / 1e9);
  }

  private prune(current: number): void {
    const keep = RTT_WINDOW_MS / RTT_SLOT_MS;
    for (const k of this.slots.keys()) if (k <= current - keep) this.slots.delete(k);
  }

  /** Live observations of the window as cumulative histograms; ops below `RTT_MIN_COUNT` are omitted. */
  snapshot(): RttCalibration {
    const now = this.now();
    const current = Math.floor(now / RTT_SLOT_MS);
    this.prune(current);
    const agg = new Map<RttOp, SlotOp>();
    for (const ops of this.slots.values()) {
      for (const [op, s] of ops) {
        let a = agg.get(op);
        if (!a) agg.set(op, (a = { counts: new Array<number>(VENUE_RTT_BUCKETS.length + 1).fill(0), sum: 0 }));
        for (let i = 0; i < s.counts.length; i++) a.counts[i]! += s.counts[i]!;
        a.sum += s.sum;
      }
    }
    const out: RttCalibration = { windowMs: Math.min(RTT_WINDOW_MS, Math.max(0, now - this.startedAt)), ops: {} };
    for (const [op, a] of agg) {
      const count = a.counts.reduce((x, y) => x + y, 0);
      if (count < RTT_MIN_COUNT) continue;
      const cumulative: number[] = [];
      let run = 0;
      for (let i = 0; i < VENUE_RTT_BUCKETS.length; i++) cumulative.push((run += a.counts[i]!));
      out.ops[op] = { le: [...VENUE_RTT_BUCKETS], counts: cumulative, count, sum: a.sum };
    }
    return out;
  }
}

/** Median of a cumulative histogram, seconds, linear within its bucket; `null` when empty. */
export function histMedian(h: RttHistogram): number | null {
  if (h.count <= 0) return null;
  const target = h.count / 2;
  for (let i = 0; i < h.le.length; i++) {
    const c = h.counts[i]!;
    if (c < target) continue;
    const lo = i === 0 ? 0 : h.le[i - 1]!;
    const below = i === 0 ? 0 : h.counts[i - 1]!;
    const inBucket = c - below;
    return inBucket > 0 ? lo + ((target - below) / inBucket) * (h.le[i]! - lo) : h.le[i]!;
  }
  return h.le.at(-1) ?? null;
}

export type TakerDelaySource = "config" | "calibrated";

/** `D_itode` bounds, ms. */
const ITODE_MIN_MS = 0;
const ITODE_MAX_MS = 500;
/** A calibrated value is logged when it moves more than this, ms. */
const ITODE_LOG_STEP_MS = 25;

/**
 * `D_itode`, the time the venue holds a marketable order on an `itode` market before matching it = median(itode posts) −
 * median(other marketable posts) over the live window, clipped to [0, 500] ms and rounded to 5 ms; kept at the config
 * value until both ops have enough observations, and when the estimate is more than ×2 away from the config value (a
 * warning: the market mix or the venue changed).
 */
export class ItodeCalibration {
  private current: number;
  private src: TakerDelaySource = "config";
  private lastLogged: number;

  constructor(
    private readonly configMs: number,
    private readonly log?: Pick<Logger, "info" | "warn">,
  ) {
    this.current = configMs;
    this.lastLogged = configMs;
  }

  get ms(): number {
    return this.current;
  }

  get source(): TakerDelaySource {
    return this.src;
  }

  /** The estimate of `snap`, or `null` without enough data. */
  static estimate(snap: RttCalibration): number | null {
    const itode = snap.ops.post_marketable_itode;
    const plain = snap.ops.post_marketable;
    if (!itode || !plain || itode.count < RTT_MIN_COUNT || plain.count < RTT_MIN_COUNT) return null;
    const a = histMedian(itode);
    const b = histMedian(plain);
    if (a === null || b === null) return null;
    const ms = Math.min(ITODE_MAX_MS, Math.max(ITODE_MIN_MS, (a - b) * 1000));
    return Math.round(ms / 5) * 5;
  }

  /** Applies a snapshot; true when `ms` changed. */
  update(snap: RttCalibration): boolean {
    const before = this.current;
    const est = ItodeCalibration.estimate(snap);
    if (est === null) {
      this.current = this.configMs;
      this.src = "config";
    } else if (this.configMs > 0 && (est > this.configMs * 2 || est * 2 < this.configMs)) {
      this.log?.warn(
        { estimateMs: est, configMs: this.configMs },
        "D_itode estimate is more than ×2 away from TAKER_DELAY_ITODE_MS; keeping the config value",
      );
      this.current = this.configMs;
      this.src = "config";
    } else {
      this.current = est;
      this.src = "calibrated";
    }
    if (Math.abs(this.current - this.lastLogged) > ITODE_LOG_STEP_MS) {
      this.log?.info({ fromMs: this.lastLogged, toMs: this.current, source: this.src }, "D_itode changed");
      this.lastLogged = this.current;
    }
    return this.current !== before;
  }
}
