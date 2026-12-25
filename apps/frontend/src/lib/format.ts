import { abs, formatDec, fromDec, groupThousands, ONE, priceToCents, ratioToPercent, type Dec } from "@astra/shared";
import { format, formatDistanceToNowStrict, isToday, isYesterday } from "date-fns";

const MINUS = "−";

/**
 * Money, prices, shares and ratios arrive as `Dec` strings (or `bigint` micro-units) and are formatted
 * exactly with the shared decimal helpers — no float math. Chart axes, which get recharts
 * numbers, use the number formatters in `@/lib/chart`.
 */
export type DecLike = Dec | bigint;

const micro = (v: DecLike): bigint => (typeof v === "bigint" ? v : fromDec(v));
const nonZero = (digits: string) => /[1-9]/.test(digits);

/**
 * Sign of a value as displayed: `0` when it rounds to zero at `digits` fraction digits.
 * `scale` is the scale of the displayed unit relative to micro-units (6 = dollars, 4 = percent / cents).
 */
export function signOf(value: DecLike, digits = 2, scale = 6): -1 | 0 | 1 {
  const v = micro(value);
  if (v === 0n || !nonZero(formatDec(abs(v), scale, { fixed: digits }))) return 0;
  return v > 0n ? 1 : -1;
}

function signed(v: bigint, body: string, sign: boolean | undefined, zero: boolean): string {
  if (zero) return body;
  if (v < 0n) return `${MINUS}${body}`;
  if (sign && v > 0n) return `+${body}`;
  return body;
}

/** `$1,234.56`, negative as `−$1,234.56`. With `sign`, positive gets `+`; with `up`, the cents round away from zero. */
export function formatMoney(value: DecLike, opts: { sign?: boolean; up?: boolean } = {}): string {
  const v = micro(value);
  const digits = formatDec(abs(v), 6, { fixed: 2, rounding: opts.up ? "ceil" : "halfEven" });
  return signed(v, `$${groupThousands(digits)}`, opts.sign, !nonZero(digits));
}

/** Unallocated cash below zero: real cash is short of what the bots hold (Balance mismatch), by any amount. */
export const isShort = (unallocated: DecLike): boolean => micro(unallocated) < 0n;

/**
 * Unallocated cash; a shortfall rounds up to the cent, as the server's "Real cash is $0.01 below the cash allocated
 * to bots": a gap of $0.000048 reads −$0.01, not $0.00 next to Balance mismatch.
 */
export const formatUnallocated = (unallocated: DecLike): string =>
  formatMoney(unallocated, { up: isShort(unallocated) });

const THOUSAND = 1_000n * ONE;
const MILLION = 1_000_000n * ONE;

/** Compact money for liquidity / volume: `$1.2k`, `$3.4M`. */
export function formatMoneyCompact(value: DecLike): string {
  const v = micro(value);
  const a = abs(v);
  const s = v < 0n ? MINUS : "";
  // Scale 12 / 9 reads the micro-units as millions / thousands.
  if (a >= MILLION) return `${s}$${formatDec(a, 12, { fixed: a >= 10n * MILLION ? 0 : 1 })}M`;
  if (a >= 10n * THOUSAND) return `${s}$${formatDec(a, 9, { fixed: 0 })}k`;
  if (a >= THOUSAND) return `${s}$${formatDec(a, 9, { fixed: 2 }).replace(/0$/, "")}k`;
  return `${s}$${formatDec(a, 6, { fixed: a % ONE === 0n ? 0 : 2 })}`;
}

/** ROI / percent from a fraction: `"0.032"` → `+3.2%`. */
export function formatPct(fraction: DecLike, opts: { sign?: boolean; digits?: number } = {}): string {
  const v = micro(fraction);
  const digits = ratioToPercent(abs(v), { fixed: opts.digits ?? 1 });
  return signed(v, `${digits}%`, opts.sign, !nonZero(digits));
}

/** Outcome price from a 0–1 fraction: `"0.62"` → `62¢`, `"0.975"` → `97.5¢`. */
export function formatPrice(fraction: DecLike): string {
  return `${priceToCents(micro(fraction), { maxFrac: 1 })}¢`;
}

/** Average prices keep one decimal: `81.2¢`. */
export function formatAvgPrice(fraction: DecLike): string {
  return `${priceToCents(micro(fraction), { fixed: 1 })}¢`;
}

export function formatShares(value: DecLike, withUnit = false): string {
  const s = groupThousands(formatDec(micro(value), 6, { fixed: 2 }));
  return withUnit ? `${s} shares` : s;
}

/** Integer counters (trades, positions). */
export function formatInt(n: number): string {
  return n.toLocaleString("en-US");
}

const SIGN_CLASS = { 1: "text-gain", 0: "text-muted-foreground", [-1]: "text-loss-text" } as const;

/** Colour of a money value by its sign as displayed (rounded to cents). */
export function signClass(value: DecLike): string {
  return SIGN_CLASS[signOf(value)];
}

/** Colour of a fraction shown as a percent with `digits` decimals. */
export function pctSignClass(fraction: DecLike, digits = 1): string {
  return SIGN_CLASS[signOf(fraction, digits, 4)];
}

/* ---------------------------------------------------------------- time */

export function toDate(ts: string | number | Date): Date {
  return ts instanceof Date ? ts : new Date(ts);
}

/** Tables: absolute local time `Sep 25, 14:30:42`. */
export function formatDateTime(ts: string | number | Date, withSeconds = false): string {
  return format(toDate(ts), withSeconds ? "MMM d, HH:mm:ss" : "MMM d, HH:mm");
}

export function formatFullDateTime(ts: string | number | Date): string {
  return format(toDate(ts), "MMM d, yyyy, HH:mm:ss");
}

export function formatDate(ts: string | number | Date): string {
  return format(toDate(ts), "MMM d");
}

export function formatTime(ts: string | number | Date, withSeconds = false): string {
  return format(toDate(ts), withSeconds ? "HH:mm:ss" : "HH:mm");
}

/** Log timestamps: `14:16:04.118`. */
export function formatLogTime(ts: string | number | Date): string {
  return format(toDate(ts), "HH:mm:ss.SSS");
}

/** Feeds: `2m ago`, `3h ago`, `1d ago`. */
export function formatRelative(ts: string | number | Date): string {
  const d = toDate(ts);
  if (Date.now() - d.getTime() < 45_000) return "just now";
  return formatDistanceToNowStrict(d, { addSuffix: true })
    .replace(/ seconds?/, "s")
    .replace(/ minutes?/, "m")
    .replace(/ hours?/, "h")
    .replace(/ days?/, "d")
    .replace(/ months?/, "mo")
    .replace(/ years?/, "y");
}

/** Market end date: `Ends 14:45` today, else `Ends Sep 27, 18:00`. */
export function formatEnds(ts: string | number | Date): string {
  const d = toDate(ts);
  return isToday(d) ? format(d, "HH:mm") : format(d, "MMM d, HH:mm");
}

export function formatDayLabel(ts: string | number | Date): string {
  const d = toDate(ts);
  if (isToday(d)) return `Today · ${format(d, "MMM d, yyyy")}`;
  if (isYesterday(d)) return `Yesterday · ${format(d, "MMM d, yyyy")}`;
  return format(d, "EEE · MMM d, yyyy");
}

/** Runtime: `11d 6h`, `3h 12m`, `45m`. */
export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

export function shortAddress(addr: string): string {
  return addr.length > 12 ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : addr;
}

export function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}
