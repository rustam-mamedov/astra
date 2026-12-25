import {
  abs as bigAbs,
  fromDec,
  formatDec,
  groupThousands,
  max as bigMax,
  min as bigMin,
  ONE,
  priceToCents,
  roundSize,
  roundToTick,
  SCALE,
  toDec,
  type Dec,
  type Market,
  type Rounding,
} from "@astra/shared";

export const SEC = 1000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const QUARTER = 15 * MIN;

export const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

export const iso = (ms: number): string => new Date(ms).toISOString();
export const ms = (isoTs: string): number => Date.parse(isoTs);

/* ---------------------------------------------------------------- money: bigint micro-units (scale 1e6) */

/**
 * Converts a simulation float (a probability / RNG draw) to micro-units, rounded to the nearest micro
 * (so `micro(0.35)` is exactly 350_000n despite binary floats). This is the only float → money
 * boundary of the mock: callers snap / round the result explicitly afterwards.
 */
export function micro(x: number): bigint {
  return BigInt(Math.round(x * 1_000_000));
}

/** Micro-units → float for the random-walk / target simulation only (never for accounting). */
export function simFloat(v: bigint): number {
  return Number(v) / 1_000_000;
}

/** `Dec` or micro-units → micro-units. */
export const asMicro = (v: bigint | Dec): bigint => (typeof v === "string" ? fromDec(v) : v);

/** Whole dollars / shares → micro-units. */
export const units = (n: number): bigint => BigInt(n) * ONE;

/** Rounds micro-units to cents (display-level amounts such as seeded balances). */
export const cents = (v: bigint, mode: Rounding = "halfEven"): bigint => roundSize(v, 2, mode);

/* ---------------------------------------------------------------- price grid (micro-units) */

export const MIN_PRICE = 1_000n; // 0.001
export const MAX_PRICE = 999_000n; // 0.999
export const CENT = 10_000n; // 0.01

/** Polymarket tick size: 1¢, or 0.1¢ near the extremes. */
export function tickFor(p: bigint): bigint {
  return p < 40_000n || p > 960_000n ? 1_000n : CENT;
}

/** Snaps a price to the tick grid, within [0.001, 0.999]. */
export function snapPrice(p: bigint): bigint {
  const c = bigMin(MAX_PRICE, bigMax(MIN_PRICE, p));
  const snapped = roundToTick(c, tickFor(c), "halfEven");
  return bigMin(MAX_PRICE, bigMax(MIN_PRICE, snapped));
}

/** Snaps a simulation probability (float) to the tick grid. */
export const snapProb = (p: number): bigint => snapPrice(micro(p));

/** Binary-market prices summing to exactly 1. */
export function binaryPrices(outcomes: readonly string[], first: bigint): Record<string, Dec> {
  const p = snapPrice(first);
  return { [outcomes[0]!]: toDec(p), [outcomes[1]!]: toDec(ONE - p) };
}

/** Market price of an outcome in micro-units (undefined when the market has no such price). */
export function priceMicro(m: Market | undefined, outcome: string): bigint | undefined {
  const v = m?.prices[outcome];
  return v === undefined ? undefined : fromDec(v);
}

/* ---------------------------------------------------------------- formatting (log messages) */

export function fmtCents(p: bigint | Dec): string {
  return `${priceToCents(asMicro(p), { maxFrac: 1 })}¢`;
}

const usdBody = (v: bigint, rounding: "halfEven" | "ceil" = "halfEven"): string =>
  groupThousands(formatDec(bigAbs(v), SCALE, { fixed: 2, rounding }));

/** With `ceil`, the cents round away from zero (a shortfall of $0.000048 reads $0.01, as on the server). */
export function fmtUsd(v: bigint | Dec, rounding: "halfEven" | "ceil" = "halfEven"): string {
  const n = asMicro(v);
  return `${n < 0n ? "−" : ""}$${usdBody(n, rounding)}`;
}

export function fmtSignedUsd(v: bigint | Dec): string {
  const n = asMicro(v);
  return `${n >= 0n ? "+" : "−"}$${usdBody(n)}`;
}

export function fmtShares(v: bigint | Dec): string {
  return formatDec(asMicro(v), SCALE, { maxFrac: 2 });
}

/** Signed percent of an underlying-asset move (a float from the random walk, not money). */
export function fmtPct(n: number, digits = 2): string {
  return `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(digits)}%`;
}

/** 0x3f…a1 */
export function shortHash(h: string): string {
  return h.startsWith("0x") ? `${h.slice(0, 4)}…${h.slice(-2)}` : h.slice(0, 8);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function utcHM(t: number): string {
  const d = new Date(t);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

export function utcMonthDay(t: number): string {
  const d = new Date(t);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

export function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

export function floorTo(t: number, step: number): number {
  return Math.floor(t / step) * step;
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26). */
export function normCdf(x: number): number {
  const t = 1 / (1 + (0.3275911 * Math.abs(x)) / Math.SQRT2);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** Last index with arr[i].ts <= t (arr ascending by ms). -1 if none. */
export function lastIndexAtOrBefore<T>(arr: readonly T[], t: number, tsOf: (x: T) => number): number {
  let lo = 0;
  let hi = arr.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tsOf(arr[mid]!) <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}
