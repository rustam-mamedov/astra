/**
 * Taker fees: `fee = shares × rate × (p(1−p))^exponent` by the market's `feeSchedule`, truncated to 5 decimals (a fee
 * below 0.00001 is 0, there is no minimum). Makers pay 0. Truncation, not half-even, is observed venue behaviour: the
 * venue charges 0.05839 where the formula gives 0.058399.
 * Execution prices can have more than 6 decimals, so prices are exact rationals `num / den` (see `price.ts`).
 */
import { ONE, divRound, mulDiv, type Rounding } from "@astra/shared";
import type { FeeSchedule } from "../../venues/types.js";

/** Fee granularity: 5 decimals = 10 micros. */
const FEE_UNIT = 10n;

/** An exact price `num / den` in (0, 1). */
export interface ExactPrice {
  num: bigint;
  den: bigint;
}

export const exactOf = (priceMicros: bigint): ExactPrice => ({ num: priceMicros, den: ONE });

/** Whether fills of this market charge a taker fee. */
function chargesFee(feesEnabled: boolean, schedule: FeeSchedule | null): schedule is FeeSchedule {
  return feesEnabled && schedule !== null && schedule.rate > 0n;
}

/** One matched part of a fill: `shares` at the exact price `p`. */
export interface FeeLeg {
  shares: bigint;
  p: ExactPrice;
}

const gcd = (a: bigint, b: bigint): bigint => {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
};

/**
 * `rate × Σ shares_i × (p_i(1−p_i))^e`, summed exactly over a common denominator and rounded once to the 5-dp grid.
 * fee[USD] = shares/1e6 × rate/1e6 × (num(den−num)/den²)^e; in 1e-5 USD units → × 1e5.
 */
function feeOfLegs(legs: readonly FeeLeg[], s: FeeSchedule, rounding: Rounding): bigint {
  let den = 1n;
  for (const l of legs) if (l.shares > 0n) den = (den / gcd(den, l.p.den)) * l.p.den;
  let d2e = 1n;
  for (let i = 0; i < s.exponent; i++) d2e *= den * den;
  let sum = 0n;
  for (const l of legs) {
    if (l.shares <= 0n) continue;
    const n = l.p.num * (den / l.p.den);
    let term = l.shares;
    for (let i = 0; i < s.exponent; i++) term *= n * (den - n);
    sum += term;
  }
  if (sum === 0n) return 0n;
  return divRound(sum * s.rate * 100_000n, ONE * ONE * d2e, rounding) * FEE_UNIT;
}

function feeAt(shares: bigint, p: ExactPrice, s: FeeSchedule, rounding: Rounding): bigint {
  return feeOfLegs([{ shares, p }], s, rounding);
}

/** Taker fee of a fill of `shares` at the exact price `p`, truncated to 5 dp; 0 for makers / fee-free markets. */
export function takerFee(
  shares: bigint,
  p: ExactPrice,
  feesEnabled: boolean,
  schedule: FeeSchedule | null,
  role: "maker" | "taker" = "taker",
): bigint {
  if (role === "maker" || !chargesFee(feesEnabled, schedule)) return 0n;
  return feeAt(shares, p, schedule, "floor");
}

/**
 * Reserve fee of a LIMIT BUY: the taker fee of the whole size at the order price, rounded up to the 5-dp grid. A fill
 * at a better price can pay a higher fee (p(1−p) grows towards 0.5), but the price improvement always outweighs it:
 * cost + fee per share grows with `p` (its derivative, `1 + rate × (1 − 2p)` for exponent 1, is at least 1 − rate > 0). Post-only orders are makers → 0.
 */
export function maxFeeLimit(
  size: bigint,
  priceMicros: bigint,
  feesEnabled: boolean,
  schedule: FeeSchedule | null,
  postOnly: boolean,
): bigint {
  if (postOnly || !chargesFee(feesEnabled, schedule)) return 0n;
  return feeAt(size, exactOf(priceMicros), schedule, "ceil");
}

/**
 * Reserve fee of a MARKET BUY of `amount` USD. Shares = amount / p, so fee = amount × rate × p^(e−1)(1−p)^e, which is
 * below `amount × rate` for every fill price as long as the exponent `e` is at least 1 (the venue uses 1): the reserve
 * takes that bound (ceil to the 5-dp grid).
 */
export function maxFeeMarketBuy(amount: bigint, feesEnabled: boolean, schedule: FeeSchedule | null): bigint {
  if (!chargesFee(feesEnabled, schedule)) return 0n;
  return divRound(mulDiv(amount, schedule.rate, ONE, "ceil"), FEE_UNIT, "ceil") * FEE_UNIT;
}
