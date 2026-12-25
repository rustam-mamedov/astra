/**
 * Exact fill prices. The venue sends execution prices with more than six decimals (such as `"0.061999999873"`, a ratio
 * of the maker's amounts); fill amounts are computed from the exact value and rounded once, so the price is kept as the
 * rational `num / 10^k` instead of micros.
 */
import { DecimalError, pow10 } from "@astra/shared";
import type { ExactPrice } from "./fees.js";

/**
 * Plain decimal, no sign / exponent. The length cap only keeps a malformed message from building a huge BigInt;
 * 40 fraction digits are far beyond anything the venue sends (12 observed).
 */
const EXACT_RE = /^(\d{1,3})(?:\.(\d{1,40}))?$/;

/**
 * `"0.061999999873"` → `{ num: 61_999_999_873n, den: 10n ** 12n }`, exactly. The denominator is `10^decimals`
 * (not reduced). Rejects anything outside (0, 1].
 */
export function parseExactPrice(raw: string): ExactPrice {
  const m = typeof raw === "string" ? EXACT_RE.exec(raw) : null;
  if (!m) throw new DecimalError(`Invalid price "${String(raw).slice(0, 48)}"`);
  const frac = m[2] ?? "";
  const den = pow10(frac.length);
  const num = BigInt(m[1]!) * den + (frac.length > 0 ? BigInt(frac) : 0n);
  if (num <= 0n || num > den) throw new DecimalError(`Price out of range (0, 1]: "${raw}"`);
  return { num, den };
}

/** `1 − p`, exactly (same denominator). The price of the taker when the maker rests on the complementary token. */
export function complement(p: ExactPrice): ExactPrice {
  return { num: p.den - p.num, den: p.den };
}
