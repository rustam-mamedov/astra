/**
 * Size, amount, price and fee of one of OUR orders in a venue `trade` message.
 *
 * - Our maker order: its own `maker_orders[]` entry (`matched_amount`, `price`).
 * - Our taker order: Σ over `maker_orders[]` — shares = Σ `matched_amount`, USD = Σ `matched_amount × price`; a maker
 *   on the complementary token (`asset_id` ≠ the taker's) matched at `1 − price` for the taker.
 * - USD is computed exactly from the venue price strings and rounded to micros ONCE: a taker BUY to the nearest micro
 *   (half-even), a SELL down (proceeds), a maker BUY up (cost). The taker rule is observed venue behaviour: it debits
 *   exactly $3 both for a sum of 3.00000033 and for one of 2.9999999999, so neither ceil nor floor fits. The maker rule
 *   is the cautious choice, not an observation. The top-level `size` / `price` of the message are never used.
 * - Fee: `takerFee` of the whole fill at its exact VWAP (Σ USD / Σ shares), truncated to 5 dp. The venue charges it once
 *   per fill, not per maker leg; p(1−p) is concave, so a per-leg sum would come out lower. Makers pay 0.
 *
 * The input is decoupled from the WS / REST parsers: the order router maps their trade events onto it.
 */
import { ONE, divRound } from "@astra/shared";
import type { FeeSchedule, Side } from "../../venues/types.js";
import { AccountingError } from "./errors.js";
import { takerFee, type ExactPrice, type FeeLeg } from "./fees.js";
import { complement, parseExactPrice } from "./price.js";

export type LiquidityRole = "maker" | "taker";

/** One `maker_orders[]` entry, as far as accounting needs it. */
export interface FillLeg {
  /** `asset_id` of the maker order. */
  assetId: string;
  /** `matched_amount`, shares micros (> 0). */
  matchedAmount: bigint;
  /** `price` text of the venue (the maker's token; may carry more than 6 decimals). */
  priceRaw: string;
}

export interface OwnFillInput {
  role: LiquidityRole;
  side: Side;
  /** Token of OUR order. */
  tokenId: string;
  /** Maker: exactly our own `maker_orders[]` entry. Taker: every entry of `maker_orders[]` of the message. */
  legs: readonly FillLeg[];
}

export interface FeeContext {
  feesEnabled: boolean;
  feeSchedule: FeeSchedule | null;
}

export interface FillAmounts {
  role: LiquidityRole;
  side: Side;
  /** Shares micros. */
  shares: bigint;
  /** USD micros before fee: taker BUY cost (half-even), maker BUY cost (ceil), SELL proceeds (floor). */
  amount: bigint;
  /** VWAP of our side, micros, half-even (display / `trades.price_micros`). */
  price: bigint;
  /** Taker fee (5-dp grid); 0 for makers. */
  fee: bigint;
  /** Exact per-leg prices of our side (after the complement rule), for audit / reconciliation. */
  legs: FeeLeg[];
}

/** Exact price of our side of one leg. */
function ourPrice(input: OwnFillInput, leg: FillLeg): ExactPrice {
  const p = parseExactPrice(leg.priceRaw);
  if (input.role === "maker") {
    if (leg.assetId !== input.tokenId) {
      throw new AccountingError(`maker leg asset ${leg.assetId} is not the order token ${input.tokenId}`);
    }
    return p;
  }
  if (leg.assetId === input.tokenId) return p;
  const c = complement(p);
  if (c.num <= 0n) throw new AccountingError(`complement of maker price ${leg.priceRaw} is 0`);
  return c;
}

/** Fill of our order in a trade message: exact sum, one rounding. Throws `AccountingError` on bad input. */
export function computeFill(input: OwnFillInput, fees: FeeContext): FillAmounts {
  if (input.legs.length === 0) throw new AccountingError("fill without maker orders");
  if (input.role === "maker" && input.legs.length !== 1) {
    throw new AccountingError(`maker fill must have exactly one leg, got ${input.legs.length}`);
  }
  const legs: FeeLeg[] = [];
  let den = 1n;
  let shares = 0n;
  for (const leg of input.legs) {
    if (leg.matchedAmount <= 0n) throw new AccountingError(`non-positive matched_amount ${leg.matchedAmount}`);
    const p = ourPrice(input, leg);
    legs.push({ shares: leg.matchedAmount, p });
    shares += leg.matchedAmount;
    // Parsed prices have power-of-ten denominators, so the largest one is a common denominator.
    if (p.den > den) den = p.den;
  }
  // Σ shares_i × p_i over the common denominator: shares micros × price = USD micros × den.
  let usdScaled = 0n;
  for (const l of legs) usdScaled += l.shares * l.p.num * (den / l.p.den);
  const amount = divRound(
    usdScaled,
    den,
    input.side === "SELL" ? "floor" : input.role === "taker" ? "halfEven" : "ceil",
  );
  const price = divRound(usdScaled * ONE, den * shares, "halfEven");
  const fee = takerFee(shares, { num: usdScaled, den: den * shares }, fees.feesEnabled, fees.feeSchedule, input.role);
  return { role: input.role, side: input.side, shares, amount, price, fee, legs };
}
