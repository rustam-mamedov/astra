/**
 * Intent normalization = checks 6 and 7 of the risk gate, in that order.
 *
 * 6. Price in (0, 1), snapped to the tick grid — BUY down, SELL up (the caller logs `snapped` at DEBUG) —
 *    and within `[tick, 1 − tick]`; the venue's size / amount precision through `tryComputeAmounts`, so its failures
 *    (`Amount too small for price precision, increase amount`, …) surface as rejects; `minOrderSize` in shares for
 *    resting orders; venue rules: a marketable BUY below $1 and a FOK/FAK BUY whose USD amount is not whole cents are
 *    rejected.
 * 7. Type + TIF pair (LIMIT: GTC / GTD, MARKET: FOK / FAK); `postOnly` only with GTC / GTD; GTD
 *    `expiresAt` at least 3 minutes ahead → `expiration = ceil(expiresAt / 1000) + 60`.
 *
 * Sizes are floored to the venue precision (2 decimals of shares; MARKET amount 2 decimals) — the normalized order
 * carries what is actually signed. "Marketable" for a LIMIT BUY = `price ≥ best ask` of the caller's book top
 * (no ask → not marketable); a MARKET BUY is always marketable; post-only orders never take, so the $1 rule
 * skips them (the venue refuses a crossing post-only on its own).
 */
import { ONE, roundToTick } from "@astra/shared";
import { tryComputeAmounts, type Amounts } from "../../venues/polymarket/amounts.js";
import type { MarketRuntime, OrderKind, OrderType, Side } from "../model.js";
import type { OrderIntent } from "../strategy-sdk/types.js";
import { R, minSizeReason, rejection, type Rejection } from "./reasons.js";

/** The venue requires a GTD `expiration ≥ now + 3 min` and executes it until `expiration − 60 s`. */
export const GTD_MIN_LEAD_MS = 180_000;
const GTD_EXPIRATION_PAD_S = 60;

const CENT = 10_000n;
/** Share precision of the venue (2 decimals): a position below one step cannot be sold, only redeemed. */
export const SHARE_STEP = 10_000n;

export interface PriceSnap {
  from: bigint;
  to: bigint;
}

/** An intent that passed checks 6–7, in the units of `EngineOrder` / `SubmitIntent`. */
export interface NormalizedOrder {
  readonly ok: true;
  tokenId: string;
  side: Side;
  type: OrderKind;
  tif: OrderType;
  postOnly: boolean;
  /** On the tick grid, within `[tick, 1 − tick]`. LIMIT: the limit; MARKET: the worst acceptable price. */
  price: bigint;
  /** Shares floored to 2 decimals (LIMIT, MARKET SELL); 0 for MARKET BUY. */
  size: bigint;
  /** MARKET BUY: USD before fee, floored to cents; `null` otherwise. */
  amount: bigint | null;
  /** GTD: unix seconds; 0 otherwise. */
  expiration: number;
  /** The signed order's amounts. */
  makerAmount: bigint;
  takerAmount: bigint;
  /** Set when the price was moved onto the grid (for the DEBUG log). */
  snapped: PriceSnap | null;
}

export type NormalizeResult = NormalizedOrder | Rejection;

/**
 * Checks 6 and 7 for `intent` on `market` at `now` (epoch ms). `bestAsk` is the top of the token's book
 * (`null` when unknown / empty) — it decides whether a LIMIT BUY is marketable.
 */
export function normalizeIntent(
  intent: OrderIntent,
  market: MarketRuntime,
  now: number,
  bestAsk: bigint | null = null,
): NormalizeResult {
  /* ---- 6: price, precision, minimum size */
  const side = intent.side;
  if (side !== "BUY" && side !== "SELL") return R.side;
  const raw: bigint = intent.price;
  if (typeof raw !== "bigint" || raw <= 0n || raw >= ONE) return R.priceRange;
  const price = roundToTick(raw, market.tickSize, side === "BUY" ? "floor" : "ceil");
  const isMarket = intent.type === "MARKET";

  let amounts: Amounts | string;
  if (isMarket && side === "BUY") {
    const amount = intent.amount;
    if (typeof amount !== "bigint" || amount <= 0n) return R.amountRequired;
    amounts = tryComputeAmounts({ type: "MARKET", side, price, amount, tickSize: market.tick });
  } else {
    const size = intent.size;
    if (typeof size !== "bigint" || size <= 0n) return R.sizeRequired;
    amounts = isMarket
      ? tryComputeAmounts({ type: "MARKET", side, price, amount: size, tickSize: market.tick })
      : tryComputeAmounts({ type: "LIMIT", side, price, size, tickSize: market.tick });
  }
  if (typeof amounts === "string") return rejection("precision", amounts);
  const { makerAmount, takerAmount } = amounts;

  let size: bigint;
  let amount: bigint | null = null;
  if (side === "BUY") {
    if (isMarket) {
      size = 0n;
      amount = makerAmount;
    } else {
      size = takerAmount;
    }
    // makerAmount is the USD of a BUY (LIMIT: price × size as signed; MARKET: the amount).
    if (intent.postOnly !== true && makerAmount < ONE && (isMarket || (bestAsk !== null && price >= bestAsk))) {
      return R.marketableBelow1;
    }
    if ((intent.tif === "FOK" || intent.tif === "FAK") && makerAmount % CENT !== 0n) return R.wholeCents;
  } else {
    size = makerAmount;
  }
  // The minimum size binds resting orders only: the venue accepts a MARKET (FOK / FAK) order of either side below it.
  if (!isMarket && size < market.minOrderSize) return minSizeReason(size, market.minOrderSize);

  /* ---- 7: type + TIF, post-only, GTD expiration */
  const tif = intent.tif;
  if (isMarket) {
    if (tif !== "FOK" && tif !== "FAK") return R.marketTif;
  } else if (intent.type !== "LIMIT") {
    return R.orderType;
  } else if (tif !== "GTC" && tif !== "GTD") {
    return R.limitTif;
  }
  const postOnly = intent.postOnly === true;
  if (postOnly && isMarket) return R.postOnly;
  let expiration = 0;
  const expiresAt = intent.expiresAt;
  if (tif === "GTD") {
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return R.gtdNoExpiry;
    if (expiresAt < now + GTD_MIN_LEAD_MS) return R.gtdTooSoon;
    expiration = Math.ceil(expiresAt / 1000) + GTD_EXPIRATION_PAD_S;
  } else if (expiresAt !== undefined) {
    return R.expiryNotGtd;
  }

  return {
    ok: true,
    tokenId: intent.tokenId,
    side,
    type: isMarket ? "MARKET" : "LIMIT",
    tif,
    postOnly,
    price,
    size,
    amount,
    expiration,
    makerAmount,
    takerAmount,
    snapped: price === raw ? null : { from: raw, to: price },
  };
}
