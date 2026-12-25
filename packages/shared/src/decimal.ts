/**
 * Exact fixed-point arithmetic for money, prices, shares and ratios.
 *
 * Every value is a `bigint` in micro-units (scale 1e6) unless stated otherwise; external reference
 * prices (BTC etc.) use scale 1e8. Decimal strings are the wire format (API, WebSocket, JSON in DB).
 * No `number` ever touches a money value in this module.
 */
import { z } from "zod";

/* ---------------------------------------------------------------- units */

declare const unit: unique symbol;
type Branded<U extends string> = bigint & { readonly [unit]: U };

/** Dollars (pUSD), micro-units. `$12.50` → `12_500_000n`. */
export type Usd = Branded<"usd">;
/** Outcome shares (CTF, 6 decimals), micro-units. */
export type Shares = Branded<"shares">;
/** Outcome price, fraction 0–1, micro-units. `0.62` → `620_000n`. */
export type Price = Branded<"price">;
/** Dimensionless fraction, micro-units. `12.3456%` → `0.123456` → `123_456n`. */
export type Ratio = Branded<"ratio">;
/** External reference price, scale 1e8. */
export type RefPrice = Branded<"refprice">;

export const SCALE = 6;
export const ONE = 1_000_000n;
export const REF_SCALE = 8;
export const REF_ONE = 100_000_000n;

export const usd = (v: bigint) => v as Usd;
export const shares = (v: bigint) => v as Shares;
export const price = (v: bigint) => v as Price;
export const ratioOf = (v: bigint) => v as Ratio;
export const refPrice = (v: bigint) => v as RefPrice;

/* ---------------------------------------------------------------- wire schemas */

/**
 * Decimal string with up to 6 fraction digits. The integer part is capped at 13 digits: every `int8`
 * micro value (max ≈ 9.22e12) formats within it, and a request cannot smuggle huge BigInt inputs. 13 digits reach
 * 9.99e12, slightly above `int8`, so the `Dec` / `Dec8` schemas also check `fitsInt8`.
 */
export const DEC_RE = /^-?\d{1,13}(\.\d{1,6})?$/;

export const INT8_MAX = 2n ** 63n - 1n;
/**
 * True when a scaled value fits Postgres `int8` (the storage type of money columns). The bound is symmetric
 * (`-INT8_MAX`, not `INT8_MIN`) so that negating any accepted value never overflows.
 */
export function fitsInt8(v: bigint): boolean {
  return v <= INT8_MAX && v >= -INT8_MAX;
}
/** Decimal string with up to 8 fraction digits (`RefPrice`). */
export const DEC8_RE = /^-?\d{1,11}(\.\d{1,8})?$/;
/** User-entered percent: up to 4 fraction digits so that ÷100 stays exact in micro-units. */
export const PERCENT_RE = /^-?\d{1,6}(\.\d{1,4})?$/;

/**
 * Rejects well-formed decimals whose scaled value does not fit `int8`. zod runs refinements even after a failed
 * regex, so the regex is re-checked first: malformed (possibly huge) input is never parsed into a BigInt.
 */
export const inInt8 = (re: RegExp, decimals: number) => (v: string) => !re.test(v) || fitsInt8(parseDec(v, decimals));
export const OUT_OF_RANGE = "Number is out of range";

export const Dec = z
  .string()
  .regex(DEC_RE, "Must be a decimal number with at most 6 decimals")
  .refine(inInt8(DEC_RE, 6), OUT_OF_RANGE);
export type Dec = z.infer<typeof Dec>;
export const Dec8 = z
  .string()
  .regex(DEC8_RE, "Must be a decimal number with at most 8 decimals")
  .refine(inInt8(DEC8_RE, 8), OUT_OF_RANGE);
export type Dec8 = z.infer<typeof Dec8>;

/* ---------------------------------------------------------------- errors */

export class DecimalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecimalError";
  }
}

/* ---------------------------------------------------------------- rounding */

export type Rounding = "floor" | "ceil" | "halfEven" | "trunc";

const pow10Cache: bigint[] = [];
export function pow10(n: number): bigint {
  if (n < 0 || !Number.isInteger(n)) throw new DecimalError(`Invalid exponent ${n}`);
  let v = pow10Cache[n];
  if (v === undefined) {
    v = 10n ** BigInt(n);
    pow10Cache[n] = v;
  }
  return v;
}

/** `n / d` rounded with the given mode. `d` must be non-zero. */
export function divRound(n: bigint, d: bigint, rounding: Rounding): bigint {
  if (d === 0n) throw new DecimalError("Division by zero");
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const q = n / d; // truncates toward zero
  const r = n % d; // same sign as n
  if (r === 0n) return q;
  switch (rounding) {
    case "trunc":
      return q;
    case "floor":
      return n < 0n ? q - 1n : q;
    case "ceil":
      return n > 0n ? q + 1n : q;
    case "halfEven": {
      const twice = (r < 0n ? -r : r) * 2n;
      if (twice < d) return q;
      const away = n < 0n ? q - 1n : q + 1n;
      if (twice > d) return away;
      return q % 2n === 0n ? q : away;
    }
  }
}

/** `a * b / d` with a single, explicit rounding step. */
export function mulDiv(a: bigint, b: bigint, d: bigint, rounding: Rounding): bigint {
  return divRound(a * b, d, rounding);
}

/* ---------------------------------------------------------------- parse / format */

const PARSE_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

function splitDecimal(str: string): { neg: boolean; int: string; frac: string } {
  if (typeof str !== "string") throw new DecimalError(`Expected a decimal string, got ${typeof str}`);
  const m = PARSE_RE.exec(str);
  if (!m) throw new DecimalError(`Invalid decimal "${str.length > 40 ? `${str.slice(0, 40)}…` : str}"`);
  return { neg: m[1] === "-", int: m[2] ?? "0", frac: m[3] ?? "" };
}

/**
 * Strict parser: `"12.5"` → `12_500_000n` (scale 6). More fraction digits than `scale` is an error,
 * never a silent rounding. Exponent notation, `+`, spaces and empty strings are rejected.
 */
export function parseDec(str: string, scale = SCALE): bigint {
  const { neg, int, frac } = splitDecimal(str);
  if (frac.length > scale) {
    // Trailing zeros beyond the scale carry no information ("0.520000000") — accept them.
    if (/[^0]/.test(frac.slice(scale))) {
      throw new DecimalError(`Too many decimals in "${str}" (max ${scale})`);
    }
  }
  const f = frac.slice(0, scale).padEnd(scale, "0");
  const v = BigInt(int) * pow10(scale) + (scale > 0 ? BigInt(f) : 0n);
  return neg ? -v : v;
}

/** Rounding parser for reference data that comes with more precision than `scale`. */
export function parseDecRound(str: string, scale: number, rounding: Rounding): bigint {
  const { neg, int, frac } = splitDecimal(str);
  if (frac.length <= scale) return parseDec(str, scale);
  const all = BigInt(int + frac);
  const signed = neg ? -all : all;
  return divRound(signed, pow10(frac.length - scale), rounding);
}

export interface FormatOptions {
  /** Exact number of fraction digits (rounded with `rounding` if fewer than `scale`). */
  fixed?: number;
  /** Minimum fraction digits when trimming trailing zeros. */
  minFrac?: number;
  /** Maximum fraction digits (rounded with `rounding`). */
  maxFrac?: number;
  rounding?: Rounding;
}

/** `12_500_000n` → `"12.5"`. No exponent, trailing zeros trimmed unless `fixed` / `minFrac` say otherwise. */
export function formatDec(v: bigint, scale = SCALE, opts: FormatOptions = {}): string {
  const rounding = opts.rounding ?? "halfEven";
  let digits = scale;
  const cap = opts.fixed ?? opts.maxFrac;
  if (cap !== undefined && cap < scale) {
    v = divRound(v, pow10(scale - cap), rounding);
    digits = cap;
  }
  const neg = v < 0n;
  const a = neg ? -v : v;
  const p = pow10(digits);
  const int = (a / p).toString();
  let frac = digits > 0 ? (a % p).toString().padStart(digits, "0") : "";
  if (opts.fixed !== undefined) {
    frac = frac.padEnd(opts.fixed, "0");
  } else {
    const min = opts.minFrac ?? 0;
    let end = frac.length;
    while (end > min && frac[end - 1] === "0") end--;
    frac = frac.slice(0, end).padEnd(min, "0");
  }
  const body = frac.length > 0 ? `${int}.${frac}` : int;
  return neg && /[1-9]/.test(body) ? `-${body}` : body;
}

/** Micro-units → wire string. */
export const toDec = (v: bigint): Dec => formatDec(v, SCALE);
/** Wire string → micro-units (strict). */
export const fromDec = (s: Dec): bigint => parseDec(s, SCALE);

/* ---------------------------------------------------------------- arithmetic helpers */

/** `shares × price` in USD micro-units with explicit rounding. */
export function notional(s: bigint, p: bigint, rounding: Rounding): bigint {
  return mulDiv(s, p, ONE, rounding);
}

/** `num / den` as a `Ratio` (halfEven). Zero denominator → 0. */
export function ratio(num: bigint, den: bigint): bigint {
  if (den === 0n) return 0n;
  return mulDiv(num, ONE, den, "halfEven");
}

export const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
export const abs = (a: bigint): bigint => (a < 0n ? -a : a);
export const cmp = (a: bigint, b: bigint): -1 | 0 | 1 => (a < b ? -1 : a > b ? 1 : 0);
export function sum(values: Iterable<bigint>): bigint {
  let s = 0n;
  for (const v of values) s += v;
  return s;
}

/** Snaps a price to the tick grid (`tick` in micro-units). */
export function roundToTick(p: bigint, tick: bigint, mode: Rounding): bigint {
  if (tick <= 0n) throw new DecimalError("Tick must be positive");
  return divRound(p, tick, mode) * tick;
}

/** Rounds a micro-unit amount to `decimals` fraction digits (0–6). */
export function roundSize(v: bigint, decimals: number, mode: Rounding): bigint {
  if (!Number.isInteger(decimals) || decimals < 0) throw new DecimalError(`Invalid size decimals: ${decimals}`);
  if (decimals >= SCALE) return v;
  const step = pow10(SCALE - decimals);
  return divRound(v, step, mode) * step;
}

/**
 * User-entered percent string (`"20"`, `"12.3456"`) → `Ratio` micro-units, exactly (÷100).
 * Percent strings carry at most 4 fraction digits, so scale 1e4 of the percent equals 1e6 of the ratio.
 */
export function percentToRatio(p: string): bigint {
  return parseDec(p, 4);
}

/** Ratio micro-units → percent string (for display / API of user-facing percent values). */
export function ratioToPercent(r: bigint, opts: FormatOptions = {}): string {
  return formatDec(r, 4, opts);
}

/** Price fraction micro-units → cents string: `625_000n` → `"62.5"`. */
export function priceToCents(p: bigint, opts: FormatOptions = {}): string {
  return formatDec(p, 4, opts);
}

/** Inserts `,` thousands separators into the integer part of a plain decimal string. */
export function groupThousands(s: string): string {
  const neg = s.startsWith("-");
  const body = neg ? s.slice(1) : s;
  const dot = body.indexOf(".");
  const int = dot === -1 ? body : body.slice(0, dot);
  const frac = dot === -1 ? "" : body.slice(dot);
  return `${neg ? "-" : ""}${int.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${frac}`;
}

/* ---------------------------------------------------------------- dec-string convenience (UI) */

/** Compares two decimal strings exactly. */
export function cmpDec(a: Dec, b: Dec): -1 | 0 | 1 {
  return cmp(fromDec(a), fromDec(b));
}
export function addDec(a: Dec, b: Dec): Dec {
  return toDec(fromDec(a) + fromDec(b));
}
export function subDec(a: Dec, b: Dec): Dec {
  return toDec(fromDec(a) - fromDec(b));
}
export function sumDec(values: Iterable<Dec>): Dec {
  let s = 0n;
  for (const v of values) s += fromDec(v);
  return toDec(s);
}
export function negDec(a: Dec): Dec {
  return toDec(-fromDec(a));
}
export function isPositiveDec(a: Dec): boolean {
  return fromDec(a) > 0n;
}
export function isNegativeDec(a: Dec): boolean {
  return fromDec(a) < 0n;
}
/** `parseDec` that returns `null` instead of throwing (for zod refinements, which run even after a failed regex). */
export function tryParseDec(s: unknown, scale = SCALE): bigint | null {
  if (typeof s !== "string") return null;
  try {
    return parseDec(s, scale);
  } catch {
    return null;
  }
}
export function isDec(s: unknown): s is Dec {
  return typeof s === "string" && DEC_RE.test(s);
}
