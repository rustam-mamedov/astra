/**
 * Period analytics over equity points, pure bigint functions:
 * - `pnl_t = equity_t − capital_t`, `peak_capital_t = max(capital)` up to t;
 * - period PnL = `pnl_end − pnl_start`, period ROI = PnL / `peak_capital` at the end of the period;
 * - drawdown on the `pnl_t` curve: max fall from the previous `pnl` peak, in $ and as a fraction of
 *   `peak_capital_t` at the trough; withdrawals are not drawdowns (they move capital, not pnl).
 */
import {
  ratio,
  toDec,
  type AggregatedEquityPoint,
  type Period,
  type PeriodMetrics,
  type RoiPoint,
} from "@astra/shared";

export interface SeriesPoint {
  ts: Date;
  equity: bigint;
  capital: bigint;
  /** Running max of capital up to `ts` (over the whole history, not just the period). */
  peak: bigint;
}

/** Bucket width per period (last point of each bucket is kept): ≤ 1440 buckets, `all` ≤ ~1500 for four years. */
export const PERIOD_BUCKET: Record<Period, string> = {
  "1h": "5 seconds",
  "24h": "1 minute",
  "7d": "15 minutes",
  "30d": "1 hour",
  all: "1 day",
};

export const PERIOD_BUCKET_MS: Record<Period, number> = {
  "1h": 5_000,
  "24h": 60_000,
  "7d": 15 * 60_000,
  "30d": 3_600_000,
  all: 86_400_000,
};

/** Origin of the bucket grid (`date_bin` in SQL uses the same). */
export const BUCKET_ORIGIN_MS = Date.UTC(2000, 0, 1);

const pnlOf = (p: Pick<SeriesPoint, "equity" | "capital">) => p.equity - p.capital;

export interface CurrentBot {
  botId: string;
  totalPnl: bigint;
  peakCapital: bigint;
  equity: bigint;
  capital: bigint;
}

/**
 * Drawdown of the stored (unbucketed) points of a period, reduced in SQL (`ReadService.drawdownScans`):
 * `top` = highest pnl up to the last point (the base included), `ddUsd` = largest fall from the running top,
 * `ddPeak` = peak capital at the trough of the first largest fall (as in the engine's `updateDrawdown`).
 */
export interface DrawdownScan {
  top: bigint;
  ddUsd: bigint;
  ddPeak: bigint;
}

/**
 * @param base last point before the period start (`null` → the bot started inside the period, pnl_start = 0)
 * @param scan drawdown over every stored point of the period, not the bucketed chart series: a dip that recovers
 *   inside a bucket still counts; `null` → no point in the period
 */
export function periodMetrics(current: CurrentBot, base: SeriesPoint | null, scan: DrawdownScan | null): PeriodMetrics {
  const pnlStart = base ? pnlOf(base) : 0n;
  const pnl = current.totalPnl - pnlStart;
  let top: bigint | null = base ? pnlOf(base) : null;
  let ddUsd = 0n;
  let ddRatio = 0n;
  if (scan) {
    if (top === null || scan.top > top) top = scan.top;
    ddUsd = scan.ddUsd;
    ddRatio = ratio(scan.ddUsd, scan.ddPeak);
  }
  // The live value closes the curve.
  if (top === null || current.totalPnl > top) top = current.totalPnl;
  const dd = top - current.totalPnl;
  if (dd > ddUsd) {
    ddUsd = dd;
    ddRatio = ratio(dd, current.peakCapital);
  }
  return {
    botId: current.botId,
    pnl: toDec(pnl),
    roi: toDec(ratio(pnl, current.peakCapital)),
    maxDrawdownUsd: toDec(ddUsd),
    maxDrawdownPct: toDec(ddRatio),
  };
}

/** ROI curve of a period: `roi_t = (pnl_t − pnl_start) / peak_capital_t`. */
export function roiSeries(base: SeriesPoint | null, points: SeriesPoint[]): RoiPoint[] {
  const pnlStart = base ? pnlOf(base) : 0n;
  return points.map((p) => ({ ts: p.ts.toISOString(), roi: toDec(ratio(pnlOf(p) - pnlStart, p.peak)) }));
}

/**
 * Sum of bot equity curves (Overview). The time axis is cut into the period's buckets (`PERIOD_BUCKET_MS`, the
 * grid of `date_bin`); at the end of each bucket every bot contributes its last point up to then (carry-forward, from
 * its base point before the period if there is one) and the points are summed. A bot contributes nothing before its
 * first point. The first point is the period start (when a bot has a base), the last one `now`.
 */
export function aggregateEquity(
  series: Map<string, { base: SeriesPoint | null; points: SeriesPoint[] }>,
  bucketMs: number,
  start: Date | null,
  now: Date,
): AggregatedEquityPoint[] {
  let first = Infinity;
  for (const s of series.values())
    if (s.points.length > 0) first = Math.min(first, (s.points[0] as SeriesPoint).ts.getTime());
  const hasBase = start !== null && [...series.values()].some((s) => s.base !== null);
  const end = now.getTime();
  const from = hasBase ? (start as Date).getTime() : first;
  if (!Number.isFinite(from) || from > end) return [];
  const stamps: number[] = [from];
  // Bucket ends on the grid strictly after `from`, then `now`.
  let t = BUCKET_ORIGIN_MS + (Math.floor((from - BUCKET_ORIGIN_MS) / bucketMs) + 1) * bucketMs;
  for (; t < end; t += bucketMs) stamps.push(t);
  if (end > from) stamps.push(end);
  const cursors = [...series.values()].map((s) => ({ s, i: 0, last: s.base }));
  const out: AggregatedEquityPoint[] = [];
  for (const t of stamps) {
    let equity = 0n;
    let capital = 0n;
    let any = false;
    for (const c of cursors) {
      while (c.i < c.s.points.length && (c.s.points[c.i] as SeriesPoint).ts.getTime() <= t) {
        c.last = c.s.points[c.i] as SeriesPoint;
        c.i++;
      }
      if (c.last) {
        equity += c.last.equity;
        capital += c.last.capital;
        any = true;
      }
    }
    if (any) out.push({ ts: new Date(t).toISOString(), equity: toDec(equity), capital: toDec(capital) });
  }
  return out;
}
