import { parseDec, parseDecRound, SCALE, type Rounding } from "@astra/shared";

/**
 * Lossless JSON for venue responses: a number that is not a safe integer written without a fraction or
 * exponent is replaced by its **source text** (JSON.parse source access), so `0.01` stays `"0.01"` and
 * never passes through a float. Safe integers (ids, timestamps, counts) stay numbers.
 */
export function parseJson(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, ctx?: { source?: string }) => {
    if (typeof value !== "number" || ctx?.source === undefined) return value;
    const src = ctx.source;
    return Number.isSafeInteger(value) && /^-?\d+$/.test(src) ? value : src;
  });
}

/** A decimal field that the venue sends as a string or a (lossless-parsed) number. */
export function decOf(v: unknown, scale = SCALE): bigint {
  if (typeof v === "number") return parseDec(String(v), scale);
  if (typeof v === "string") return parseDec(v.trim(), scale);
  throw new TypeError(`Expected a decimal, got ${v === null ? "null" : typeof v}`);
}

/** Like `decOf` for reference data that may carry more precision than `scale`. */
export function decOfRound(v: unknown, scale: number, rounding: Rounding): bigint {
  if (typeof v === "number") return parseDecRound(String(v), scale, rounding);
  if (typeof v === "string") return parseDecRound(v.trim(), scale, rounding);
  throw new TypeError(`Expected a decimal, got ${v === null ? "null" : typeof v}`);
}

export const decOrNull = (v: unknown, scale = SCALE): bigint | null =>
  v === null || v === undefined || v === "" ? null : decOf(v, scale);

/**
 * A fill's execution price is the ratio of the maker order's amounts, not a tick price: the venue sends e.g.
 * `"0.042999999914"` for a 0.043 order. Rounded half-even to micros; the source text is kept next to it where it matters.
 */
export const fillPriceOf = (v: unknown): bigint => decOfRound(v, SCALE, "halfEven");
export const fillPriceOrNull = (v: unknown): bigint | null =>
  v === null || v === undefined || v === "" ? null : fillPriceOf(v);

/** Gamma sends arrays such as `clobTokenIds` as JSON **strings**. */
export function jsonStringArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v !== "string" || v === "") return [];
  const parsed = JSON.parse(v) as unknown;
  if (!Array.isArray(parsed)) throw new TypeError("Expected a JSON array string");
  return parsed.map(String);
}

/** Unix ms from an ISO string, unix seconds or unix ms (number or digit string). */
export function toMs(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
  if (typeof v === "string") {
    if (/^\d+$/.test(v)) {
      const n = Number(v);
      return n < 1e12 ? n * 1000 : n;
    }
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

/**
 * Compact JSON with the exact key order of the object (the bytes that are signed are the bytes sent).
 * Rejects bigint so that a money value can never be serialised by accident.
 */
export function compactJson(v: unknown): string {
  return JSON.stringify(v, (_k, val: unknown) => {
    if (typeof val === "bigint") throw new TypeError("bigint in a request body — convert to a string first");
    return val;
  });
}
