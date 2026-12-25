import { formatDec, type Dec } from "@astra/shared";

/*
 * Chart layer. Money stays a `Dec` string everywhere in the UI; only chart geometry (recharts series,
 * sparklines, axis domains, bar widths) needs plain numbers. Values shown as text — tooltips, labels —
 * keep the original `Dec` and go through `@/lib/format`.
 */

const MINUS = "−";

/** The only `Dec` → `number` conversion in the app. For chart geometry only — never for displayed values or checks. */
export function toChartNumber(dec: Dec): number {
  return Number(dec);
}

/**
 * Tick of a money axis with ticks every `step`: `$1.5k`, `$1,995`, `$0.25`. Uses the largest unit that shows the step
 * exactly with at most two decimals, so neighbouring ticks never read the same.
 */
export function formatAxisMoney(value: number, step: number): string {
  if (value === 0) return "$0";
  const a = Math.abs(value);
  const s = value < 0 ? MINUS : "";
  for (const [unit, suffix] of [
    [1_000_000, "M"],
    [1000, "k"],
    [1, ""],
  ] as const) {
    const digits = decimalsOf(step / unit);
    if (a < unit || digits > 2) continue;
    // Dollars have cents or nothing: `$150.50`, not `$150.5`.
    return `${s}$${group(a / unit, unit === 1 && digits === 1 ? 2 : digits)}${suffix}`;
  }
  return `${s}$${group(a, 2)}`;
}

const group = (v: number, digits: number): string =>
  v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

/** Decimals needed to write every multiple of `step` exactly. */
export function decimalsOf(step: number): number {
  let d = 0;
  while (d < 6 && Math.abs(step * 10 ** d - Math.round(step * 10 ** d)) > 1e-6) d++;
  return d;
}

/** Y-axis ticks of ratio charts: fraction `0.05` → `5%`. */
export function formatChartPct(fraction: number, digits = 1): string {
  const pct = fraction * 100;
  const v = Math.abs(pct) < 0.5 * 10 ** -digits ? 0 : pct;
  return `${v < 0 ? MINUS : ""}${Math.abs(v).toFixed(digits)}%`;
}

/** Exact fraction in micro-units (`1_000_000n` = 100%) → CSS length for hand-drawn bars: `"37.5%"`. */
export function cssPercent(fraction: bigint): string {
  return `${formatDec(fraction * 100n, 6, { maxFrac: 3 })}%`;
}
