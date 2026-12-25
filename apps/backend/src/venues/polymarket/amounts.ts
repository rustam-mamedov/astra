import { pow10 } from "@astra/shared";
import type { Side, TickSize } from "../types.js";

/**
 * On-chain order amounts, bigint only. Inputs are micros (scale 6); outputs are
 * the 6-decimal integers of the signed order. Reproduces the reference client (`polymarket_client`
 * 0.11.0, `orders/limit.py`, `orders/market.py`, `orders/math.py`) with exact rational arithmetic —
 * the client's `Decimal` gives the same results for every input on the tick grid (golden tests).
 */

export interface RoundingConfig {
  price: number;
  size: number;
  amount: number;
}

export const ROUNDING: Record<TickSize, RoundingConfig> = {
  "0.1": { price: 1, size: 2, amount: 3 },
  "0.01": { price: 2, size: 2, amount: 4 },
  "0.005": { price: 3, size: 2, amount: 5 },
  "0.0025": { price: 4, size: 2, amount: 6 },
  "0.001": { price: 3, size: 2, amount: 5 },
  "0.0001": { price: 4, size: 2, amount: 6 },
};

/** Tick in micros. */
export const TICK_MICROS: Record<TickSize, bigint> = {
  "0.1": 100_000n,
  "0.01": 10_000n,
  "0.005": 5_000n,
  "0.0025": 2_500n,
  "0.001": 1_000n,
  "0.0001": 100n,
};

/** The finest tick the venue supports (0.0001): protected BUYs stay strictly below `price + MIN_TICK`. */
export const MIN_TICK_MICROS = 100n;

const MICRO = 1_000_000n;

export class AmountError extends Error {
  override readonly name = "AmountError";
}

export const AMOUNT_TOO_SMALL = "Amount too small for price precision, increase amount";

export type AmountsInput =
  | { type: "LIMIT"; side: Side; price: bigint; size: bigint; tickSize: TickSize }
  /** BUY: `amount` is USD to spend; SELL: `amount` is shares. `price` is the worst acceptable price. */
  | { type: "MARKET"; side: Side; price: bigint; amount: bigint; tickSize: TickSize };

export interface Amounts {
  makerAmount: bigint;
  takerAmount: bigint;
}

/**
 * Why `price` is off the tick grid or outside `[tick, 1 − tick]`; `null` when valid. Non-throwing form for the
 * risk gate (no exception-driven control flow on the hot path).
 */
export function priceGridError(price: bigint, tickSize: TickSize): string | null {
  const tick = TICK_MICROS[tickSize];
  if (price < tick || price > MICRO - tick) {
    return `Price must be between ${tickSize} and ${formatUnits(MICRO - tick)} for tick size ${tickSize}`;
  }
  if (price % tick !== 0n) return `Price ${formatUnits(price)} is not a multiple of tick size ${tickSize}`;
  return null;
}

/** Floor a micros value to `decimals` fraction digits (non-negative inputs). */
function floorMicros(v: bigint, decimals: number): bigint {
  const unit = pow10(6 - decimals);
  return (v / unit) * unit;
}

/**
 * The reference client's `_round_amount` for the exact value `num / den` (in units): unchanged if it has
 * at most `a` decimals; otherwise rounded up to `a + 4` decimals and, if still longer, down to `a`.
 * Returns micros. `num`, `den` > 0.
 */
export function roundAmount(num: bigint, den: bigint, a: number): bigint {
  const scaleA = pow10(a);
  if ((num * scaleA) % den === 0n) return ((num * scaleA) / den) * pow10(6 - a);
  const scaleA4 = pow10(a + 4);
  const up = (num * scaleA4 + den - 1n) / den; // ceil at a + 4 decimals
  return (up / 10_000n) * pow10(6 - a); // then floor to `a` (exact when the ceil landed on `a` decimals)
}

/**
 * `computeAmounts` without exceptions: the amounts, or the reason they are invalid (the `AmountError` message).
 * Used by the risk gate so that precision failures surface as rejects without try/catch.
 */
export function tryComputeAmounts(input: AmountsInput): Amounts | string {
  const cfg = ROUNDING[input.tickSize];
  if (!cfg) return `Unsupported tick size: ${String(input.tickSize)}`;
  const priceErr = priceGridError(input.price, input.tickSize);
  if (priceErr !== null) return priceErr;
  const price = input.price;

  if (input.type === "LIMIT") {
    if (input.size <= 0n) return "Size must be positive";
    const shares = floorMicros(input.size, cfg.size);
    if (shares <= 0n) return "Size rounds to zero";
    // shares × price in units = shares·price / 10^12; in micros = / 10^6.
    const usd = roundAmount(shares * price, MICRO * MICRO, cfg.amount);
    if (usd <= 0n) return AMOUNT_TOO_SMALL;
    return input.side === "BUY" ? { makerAmount: usd, takerAmount: shares } : { makerAmount: shares, takerAmount: usd };
  }

  if (input.amount <= 0n) return "Amount must be positive";
  const maker = floorMicros(input.amount, cfg.size);
  if (maker <= 0n) return AMOUNT_TOO_SMALL;
  let taker: bigint;
  if (input.side === "BUY") {
    // shares = usd / price (units) = maker / price.
    taker = roundAmount(maker, price, cfg.amount);
  } else {
    taker = roundAmount(maker * price, MICRO * MICRO, cfg.amount);
  }
  if (taker <= 0n) return AMOUNT_TOO_SMALL;
  if (input.side === "BUY") {
    // Implied price maker/taker must stay strictly below price + 0.0001 (the next price on the finest grid).
    if (maker * MICRO >= taker * (price + MIN_TICK_MICROS)) return AMOUNT_TOO_SMALL;
  }
  return { makerAmount: maker, takerAmount: taker };
}

export function computeAmounts(input: AmountsInput): Amounts {
  const r = tryComputeAmounts(input);
  if (typeof r === "string") throw new AmountError(r);
  return r;
}

function formatUnits(micros: bigint): string {
  const s = micros.toString().padStart(7, "0");
  const int = s.slice(0, -6);
  const frac = s.slice(-6).replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int;
}
