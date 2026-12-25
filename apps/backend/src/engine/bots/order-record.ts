/**
 * The engine's record of an order, built from the strategy's intent, and the pure functions over it.
 */
import type { EngineOrder, EngineOrderStatus, MarketRuntime } from "../model.js";
import type { SubmitIntent } from "../ports.js";
import type { NormalizedOrder } from "../risk/normalize.js";
import type { FeeParams } from "../risk/reserves.js";
import type { OrderIntent } from "../strategy-sdk/types.js";
import type { RttOp } from "../../venues/paper/types.js";
import type { BotRuntime } from "./runtime.js";

/** Fee parameters of a token whose market is not loaded. */
export const NO_FEES: FeeParams = { feesEnabled: false, feeSchedule: null };

/** Identity and times of a new record. */
export interface NewOrder {
  id: string;
  createdAt: number;
  tDecisionNs: bigint;
}

/** The part that every new record shares: the bot's next sequence number, nothing sent, filled or reserved. */
function blank(rt: BotRuntime, tokenId: string, m: MarketRuntime | undefined, n: NewOrder) {
  const bot = rt.state;
  return {
    id: n.id,
    clientSeq: bot.nextClientSeq++,
    botId: bot.id,
    accountId: bot.accountId,
    marketId: m?.id ?? "",
    tokenId,
    outcome: m?.tokens.find((x) => x.tokenId === tokenId)?.outcome ?? "",
    negRisk: m?.negRisk ?? false,
    tick: m?.tick ?? "0.01",
    statusBeforeCancel: null,
    rejectReason: null,
    exchangeOrderId: null,
    salt: null,
    signedTs: null,
    filled: 0n,
    filledAmount: 0n,
    filledFees: 0n,
    venueMatched: 0n,
    delayed: false,
    cancelQueued: false,
    reservedCash: 0n,
    reservedShares: 0n,
    createdAt: n.createdAt,
    submittedAt: null,
    ackedAt: null,
    closedAt: null,
    tDecisionNs: n.tDecisionNs,
    tSentNs: null,
    tAckNs: null,
  } satisfies Partial<EngineOrder>;
}

/** The record of an intent that passed the risk gate. */
export function acceptedOrder(
  rt: BotRuntime,
  m: MarketRuntime,
  o: NormalizedOrder,
  closing: boolean,
  n: NewOrder,
): EngineOrder {
  return {
    ...blank(rt, o.tokenId, m, n),
    side: o.side,
    type: o.type,
    tif: o.tif,
    postOnly: o.postOnly,
    price: o.price,
    size: o.size,
    amount: o.amount,
    expiration: o.expiration,
    closing,
    status: "pending_submit",
  };
}

/** The record of an intent that was refused, as the strategy asked (nothing is reserved; the values may be invalid). */
export function refusedOrder(
  rt: BotRuntime,
  m: MarketRuntime | undefined,
  intent: OrderIntent | null,
  n: NewOrder,
): EngineOrder {
  return {
    ...blank(rt, intent?.tokenId ?? "", m, n),
    side: intent?.side === "SELL" ? "SELL" : "BUY",
    type: intent?.type === "MARKET" ? "MARKET" : "LIMIT",
    tif: intent?.tif ?? "GTC",
    postOnly: intent?.postOnly === true,
    price: typeof intent?.price === "bigint" ? intent.price : 0n,
    size: typeof intent?.size === "bigint" ? intent.size : 0n,
    amount: typeof intent?.amount === "bigint" ? intent.amount : null,
    expiration: 0,
    closing: false,
    status: "rejected",
  };
}

/** What the executor signs. */
export function submitIntent(o: EngineOrder, m: MarketRuntime): SubmitIntent {
  return {
    clientOrderId: o.id,
    botId: o.botId,
    accountId: o.accountId,
    tokenId: o.tokenId,
    side: o.side,
    kind: o.type === "MARKET" ? "market" : "limit",
    priceMicros: o.price,
    sizeMicros: o.type === "MARKET" && o.side === "BUY" ? (o.amount ?? 0n) : o.size,
    tif: o.tif,
    postOnly: o.postOnly,
    negRisk: m.negRisk,
    tick: m.tick,
    expiration: o.expiration,
    tDecisionNs: o.tDecisionNs,
  };
}

/** The status of a LIMIT order on the book, derived from what the venue matched. */
export function quantityStatus(o: EngineOrder): EngineOrderStatus {
  if (o.venueMatched >= o.size && o.size > 0n) return "filled";
  return o.venueMatched > 0n ? "partially_filled" : "open";
}

/**
 * The kind of an order post by the venue's answer. Matched, delayed or a marketable `unmatched` (taker delay) =
 * marketable, suffixed by the market's taker delay (a `sync` market holds the answer, an `async` sports market answers
 * `delayed`); `live` and the rest = resting. The paper venue replays the live round trips of the same kind.
 */
export function rttOpOf(
  o: Pick<EngineOrder, "type">,
  status: string | null,
  market: Pick<MarketRuntime, "takerDelayMode"> | undefined,
): RttOp {
  const mode = market?.takerDelayMode ?? null;
  if (status === "delayed") return "post_marketable_sports";
  if (status === "matched" || (status === "unmatched" && o.type === "MARKET")) {
    if (mode === "sync") return "post_marketable_itode";
    if (mode === "async") return "post_marketable_sports";
    return "post_marketable";
  }
  return "post_resting";
}
