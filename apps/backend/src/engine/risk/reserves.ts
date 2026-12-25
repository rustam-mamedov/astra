/**
 * Reserves. An order's reserve is a pure function of its state; `applyReserve` moves the bot's totals by
 * the change, so `bot.reservedCash == Σ order.reservedCash` and `bot.reservedShares[t] == Σ order.reservedShares`
 * of the SELLs of `t` hold after every call.
 *
 * - BUY LIMIT: `notional(shares, price, ceil) + maxFeeLimit(shares, price)` (post-only: fee 0 — makers pay none).
 * - MARKET BUY: `amount + maxFeeMarketBuy(amount)`.
 * - SELL: shares.
 * - A reserve decreases only as fills are **booked** (`filled` / `filledAmount`), never on an HTTP / WS status: a
 *   live order (incl. `pending_submit`, `pending_cancel`, `unknown`, `reconciling`) reserves its whole
 *   unbooked remainder, which already covers the matched-unbooked part. A final order (`filled`, `cancelled`,
 *   `rejected`) keeps only the matched-unbooked part `venueMatched − filled` until its trades are booked; the
 *   unmatched rest is released at once.
 * - MARKET BUY matched-unbooked is valued at the worst price (`notional(venueMatched − filled, price, ceil)`,
 *   capped by the unspent amount): fills never cost more per share.
 *
 * `cash()` of the SDK and the free cash a withdrawal can take = `cash − reservedCash − pendingCommand`.
 */
import { notional } from "@astra/shared";
import { maxFeeLimit, maxFeeMarketBuy } from "../accounting/fees.js";
import type { BotState, EngineOrder, EngineOrderStatus, MarketRuntime, OrderKind } from "../model.js";

/** The fee inputs of a market (a `MarketRuntime` fits). */
export type FeeParams = Pick<MarketRuntime, "feesEnabled" | "feeSchedule">;

/** `filled` / `cancelled` / `rejected` (`FINAL_ORDER_STATUSES` without the Set lookup). */
export const isFinalStatus = (s: EngineOrderStatus): boolean => s === "filled" || s === "cancelled" || s === "rejected";

/**
 * Cash a new BUY reserves (checks 10, 11 and 13 of the gate compare it): LIMIT `size` shares at `price`, MARKET `amount` USD.
 */
export function buyReserve(
  type: OrderKind,
  price: bigint,
  size: bigint,
  amount: bigint | null,
  postOnly: boolean,
  fees: FeeParams,
): bigint {
  if (type === "MARKET") {
    const a = amount ?? 0n;
    return a <= 0n ? 0n : a + maxFeeMarketBuy(a, fees.feesEnabled, fees.feeSchedule);
  }
  if (size <= 0n) return 0n;
  return notional(size, price, "ceil") + maxFeeLimit(size, price, fees.feesEnabled, fees.feeSchedule, postOnly);
}

/** Cash reserve of an order in its current state (0 for SELL). */
export function cashReserve(order: EngineOrder, fees: FeeParams): bigint {
  if (order.side !== "BUY") return 0n;
  const final = isFinalStatus(order.status);
  if (order.type === "MARKET") {
    let rest = (order.amount ?? 0n) - order.filledAmount;
    if (final) {
      const unbooked = order.venueMatched - order.filled;
      const cap = unbooked > 0n ? notional(unbooked, order.price, "ceil") : 0n;
      if (cap < rest) rest = cap;
    }
    return buyReserve("MARKET", order.price, 0n, rest, false, fees);
  }
  const shares = (final ? order.venueMatched : order.size) - order.filled;
  return buyReserve("LIMIT", order.price, shares, null, order.postOnly, fees);
}

/** Share reserve of an order in its current state (0 for BUY). */
export function shareReserve(order: EngineOrder): bigint {
  if (order.side !== "SELL") return 0n;
  const shares = (isFinalStatus(order.status) ? order.venueMatched : order.size) - order.filled;
  return shares > 0n ? shares : 0n;
}

/**
 * Recomputes the order's reserve and moves the bot's totals by the change. Call after placing the order and after
 * every change of its status, `filled` / `filledAmount` or `venueMatched`. When it returns 0 / 0 for a final order
 * nothing of it is reserved any more and it can leave `bot.orders`.
 */
export function applyReserve(bot: BotState, order: EngineOrder, fees: FeeParams): void {
  const cash = cashReserve(order, fees);
  if (cash !== order.reservedCash) {
    bot.reservedCash += cash - order.reservedCash;
    order.reservedCash = cash;
  }
  const shares = shareReserve(order);
  if (shares !== order.reservedShares) {
    const next = (bot.reservedShares.get(order.tokenId) ?? 0n) + shares - order.reservedShares;
    if (next === 0n) bot.reservedShares.delete(order.tokenId);
    else bot.reservedShares.set(order.tokenId, next);
    order.reservedShares = shares;
  }
}

/** Spendable cash of the bot: `cash − reserved − pending_command` (check 11 of the gate). */
export function freeCash(bot: BotState): bigint {
  return bot.acct.cash - bot.reservedCash - bot.pendingCommand;
}

/** Shares of the bot's open position in `tokenId` not locked by its SELL orders (check 12 of the gate). */
export function freeShares(bot: BotState, tokenId: string): bigint {
  const p = bot.positions.get(tokenId);
  const held = p !== undefined && p.status === "open" ? p.shares : 0n;
  return held - (bot.reservedShares.get(tokenId) ?? 0n);
}
