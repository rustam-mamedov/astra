import type { Dec } from "@astra/shared";
import { toChartNumber } from "@/lib/chart";

export interface ChartPoint {
  ts: number;
  value: Dec;
  /** Capital (net deposits: initial budget + top-ups − withdrawals) at `ts`; the chart's zero-PnL baseline. */
  capital?: Dec;
}

/**
 * Recharts row. `y` / `cap` are the plotted numbers; `src` is the real point the tooltip shows (synthetic
 * rows — capital steps and baseline crossings — point at the nearest real one).
 */
export interface PlotPoint {
  ts: number;
  y: number;
  cap?: number;
  /** `[capital, max(equity, capital)]` — fill above the baseline. */
  gain?: [number, number];
  /** `[min(equity, capital), capital]` — fill below the baseline. */
  loss?: [number, number];
  src: ChartPoint;
}

function row(ts: number, y: number, cap: number | undefined, src: ChartPoint): PlotPoint {
  if (cap === undefined) return { ts, y, src };
  return { ts, y, cap, gain: [cap, Math.max(y, cap)], loss: [Math.min(y, cap), cap], src };
}

/**
 * Plot rows for the equity curve over the capital baseline. Capital is a step: it holds between points and
 * changes with a vertical edge at the first point that carries the new value (a duplicate row at the same
 * `ts`). Where equity crosses the baseline a row is inserted at the crossing, so the gain / loss fills
 * meet on the line instead of overlapping. Without capital on every point, rows are plain equity.
 */
export function buildPlot(data: ChartPoint[]): PlotPoint[] {
  const withCapital = data.length > 0 && data.every((d) => d.capital !== undefined);
  const out: PlotPoint[] = [];
  let prev: { ts: number; y: number; cap?: number; src: ChartPoint } | undefined;
  for (const d of data) {
    const y = toChartNumber(d.value);
    const cap = withCapital ? toChartNumber(d.capital!) : undefined;
    if (prev && prev.cap !== undefined && cap !== undefined) {
      // The segment prev → d runs over the previous capital.
      const a = prev.y - prev.cap;
      const b = y - prev.cap;
      if ((a > 0 && b < 0) || (a < 0 && b > 0)) {
        const f = a / (a - b);
        const ts = prev.ts + (d.ts - prev.ts) * f;
        out.push(row(ts, prev.y + (y - prev.y) * f, prev.cap, f < 0.5 ? prev.src : d));
      }
      if (cap !== prev.cap) out.push(row(d.ts, y, prev.cap, d));
    }
    out.push(row(d.ts, y, cap, d));
    prev = { ts: d.ts, y, cap, src: d };
  }
  return out;
}

/** Y-axis domain covering equity and the capital baseline, padded so neither line touches the edges. */
export function plotDomain(plot: PlotPoint[]): [number, number] {
  if (plot.length === 0) return [0, 1];
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of plot) {
    lo = Math.min(lo, p.y, p.cap ?? p.y);
    hi = Math.max(hi, p.y, p.cap ?? p.y);
  }
  const pad = Math.max((hi - lo) * 0.12, Math.abs(hi) * 0.002, 1);
  return [lo - pad, hi + pad];
}
