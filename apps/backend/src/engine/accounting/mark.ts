/**
 * Mark price of a token: the book mid (half-even to micros) when `ask − bid ≤ 0.10`, otherwise
 * the last trade price — as Polymarket displays it. One side of the book empty → last trade; no trade yet → the
 * previous mark (`null` until anything is known).
 */
import { divRound } from "@astra/shared";

/** Widest spread (micros) for which the mid is the mark: 10¢. */
const MARK_MAX_SPREAD = 100_000n;

export function nextMark(
  bestBid: bigint | null,
  bestAsk: bigint | null,
  lastTrade: bigint | null,
  prevMark: bigint | null,
): bigint | null {
  if (bestBid !== null && bestAsk !== null && bestAsk - bestBid <= MARK_MAX_SPREAD) {
    return divRound(bestBid + bestAsk, 2n, "halfEven");
  }
  return lastTrade ?? prevMark;
}
