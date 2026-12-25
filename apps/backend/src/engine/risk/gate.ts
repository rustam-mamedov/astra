/**
 * Pre-trade risk gate: checks 1–13 in their fixed order; the first failure is the reject reason (the caller marks the
 * order `rejected` and logs `RISK` / WARN). Synchronous, no I/O, O(open orders + positions of the bot); nothing is
 * allocated on a pass except the normalized order, nothing on a constant-reason reject.
 *
 *  1. Bot `running`, not archived. A closing SELL of the platform passes in the statuses where its action is allowed:
 *     Close position — running / paused / stopped / error; stop & close (also kill switch with close) — stopping.
 *  2. Bot not `halted` (closing SELLs pass).
 * 2a. BUY: the bot's trading schedule allows new entries now; a schedule that doesn't compile blocks every
 *     BUY. Before the account checks, so an off-hours BUY is rejected the same way whatever the account state.
 *  3. Account `connected` / `balance_mismatch`, not close-only, the host's location allowed. Closing SELLs are checked too
 *     (every exchange action needs a tradable account), except that they pass on a close-only account: the venue still
 *     takes the orders that reduce a position there, and it is that mode which puts the account into `error`.
 *     Then the persister fail-safe: more than 100k critical records pending → BUYs are refused.
 *  4. Market known, `open`, accepting orders; one of the bot's current markets — a closing SELL instead needs an open
 *     position of the bot in the token (the market may have left the settings or the series window).
 *  5. The token's market WS shard is not stale (`isStale`).
 *  6–7. `normalizeIntent` (price grid, precision, minimum size, venue rules; type + TIF, post-only, GTD).
 *  8. `maxOrderUsd` ≥ notional (`size × price`, ceil; MARKET BUY: amount), BUY and SELL; closing SELLs skip it.
 *  9. BUY on a token without a position: positions + tokens with live BUYs and no position stay within
 *     `maxOpenPositions` (a token that already has a BUY does not count twice).
 * 10. BUY: `Σ positions of the market × mark + Σ BUY reserves on the market + this order's reserve ≤ exposure limit`
 *     (USD, or % of `peak_capital`, floored). No mark yet → the position's cost basis.
 * 11. BUY: free bot cash (`cash − reserved − pending_command`) ≥ this order's reserve (notional ceil + max fee).
 * 12. SELL: free shares of the position ≥ size (a bot never sells another bot's or unattributed shares).
 * 13. BUY: `real_cash_effective − Σ reserved BUY of all bots of the account ≥` this order's reserve. The caller
 *     re-evaluates the account's `balance_mismatch` on this reject.
 * 14. Not here: after a pass the caller asks `AccountRateLimiter`; an intent that waits longer than
 *     `ORDER_QUEUE_TIMEOUT_MS` in the bot's queue is rejected with `rate limited`.
 *
 * Self-trade is not checked: the venue refuses an order that would cross a resting order of the same account.
 */
import {
  ONE,
  compileSchedule,
  mulDiv,
  notional,
  percentToRatio,
  fromDec,
  type BotRisk,
  type BotStatus,
  type CompiledSchedule,
} from "@astra/shared";
import type { LocationState } from "../location-check.js";
import type { AccountRuntime, BotState, MarketRuntime, PositionState } from "../model.js";
import type { OrderIntent } from "../strategy-sdk/types.js";
import { SHARE_STEP, normalizeIntent, type NormalizedOrder } from "./normalize.js";
import {
  R,
  R_ACCOUNT_STATUS,
  R_CLOSE_STATUS,
  R_MARKET_STATUS,
  botCashReason,
  botSharesReason,
  exposureReason,
  maxOrderReason,
  maxPositionsReason,
  type Rejection,
} from "./reasons.js";
import { buyReserve, freeCash, freeShares, isFinalStatus } from "./reserves.js";

/** Which platform action a closing SELL belongs to. Kill switch with "close all" is `stop_close`. */
export type CloseAction = "close_position" | "stop_close";

const CLOSE_STATUSES: Record<CloseAction, ReadonlySet<BotStatus>> = {
  close_position: new Set<BotStatus>(["running", "paused", "stopped", "error"]),
  stop_close: new Set<BotStatus>(["stopping"]),
};

/** `BotRisk` parsed once (on load / settings change), so the gate never parses `Dec` strings per intent. */
export interface RiskLimits {
  maxOrderUsd: bigint;
  maxOpenPositions: number;
  /** `usd`: USD micros; `ratio`: fraction of `peak_capital`, micros. */
  exposureType: "usd" | "ratio";
  exposureValue: bigint;
  /** Check 2a; `null` without a schedule (no behaviour change). Fail-closed when the stored value is unusable. */
  schedule: CompiledSchedule | null;
}

export function compileRiskLimits(risk: BotRisk): RiskLimits {
  const e = risk.maxExposurePerMarket;
  return {
    maxOrderUsd: fromDec(risk.maxOrderUsd),
    maxOpenPositions: risk.maxOpenPositions,
    exposureType: e.type === "usd" ? "usd" : "ratio",
    exposureValue: e.type === "usd" ? fromDec(e.value) : percentToRatio(e.value),
    schedule: risk.schedule === undefined || risk.schedule === null ? null : compileSchedule(risk.schedule),
  };
}

/** The exposure limit in USD at the bot's current `peak_capital`. */
export function exposureLimit(limits: RiskLimits, peakCapital: bigint): bigint {
  return limits.exposureType === "usd" ? limits.exposureValue : mulDiv(limits.exposureValue, peakCapital, ONE, "floor");
}

/** What the gate reads; implemented by the caller (BotRuntime) over the engine's in-memory state. */
export interface GateEnv {
  readonly bot: BotState;
  readonly limits: RiskLimits;
  /** The bot's account; `undefined` → check 3 fails. */
  readonly account: AccountRuntime | undefined;
  /** May this host trade on the live venue; always `allowed` in sim mode and for a paper account. */
  readonly location: LocationState;
  now(): number;
  /** The market of a token (catalog `byToken`). */
  market(tokenId: string): MarketRuntime | undefined;
  /** Whether a market is one of the bot's current markets (a series resolves to its current window). */
  isBotMarket(marketId: string): boolean;
  /** Check 5: shard disconnected, no book since the (re)connect, PONG older than 2 × 10 s, or a resync pending. */
  isStale(tokenId: string): boolean;
  /** Mark price or `null` when none yet. */
  mark(tokenId: string): bigint | null;
  /** Best ask of the local book or `null` (decides whether a BUY is marketable). */
  bestAsk(tokenId: string): bigint | null;
  /** More than 100k critical persister records pending. */
  persistBacklogFull(): boolean;
  /** Σ `reservedCash` of every bot of the account, this one included (check 13). */
  accountReservedCash(): bigint;
}

export type GateResult = NormalizedOrder | Rejection;

/** Scratch set of check 9 (the engine thread is single-threaded and the gate is synchronous). */
const newTokens = new Set<string>();

/**
 * Runs checks 1–13 (with 2a) for `intent` of `env.bot`. `closing` marks a closing SELL of the platform and names its
 * action (ignored for BUY). A pass returns the normalized order; the caller then applies check 14.
 */
export function checkOrder(env: GateEnv, intent: OrderIntent, closing: CloseAction | null = null): GateResult {
  const bot = env.bot;
  const isBuy = intent.side === "BUY";
  const close = isBuy ? null : closing;

  // 1
  if (bot.archived) return R.archived;
  if (close === null) {
    if (bot.status !== "running") return R.notRunning;
  } else if (!CLOSE_STATUSES[close].has(bot.status)) {
    return R_CLOSE_STATUS[bot.status];
  }
  // 2
  if (bot.halted && close === null) return R.halted;
  // 2a
  const schedule = env.limits.schedule;
  if (isBuy && schedule !== null) {
    if (schedule.invalid !== null) return R.scheduleInvalid;
    if (!schedule.open(env.now())) return R.schedule;
  }
  // 3
  const account = env.account;
  if (account === undefined) return R.accountMissing;
  if (account.closedOnly) {
    if (close === null) return R.closeOnly;
  } else if (account.status !== "connected" && account.status !== "balance_mismatch") {
    return R_ACCOUNT_STATUS[account.status];
  }
  if (env.location !== "allowed") return env.location === "blocked" ? R.geoblocked : R.locationUnknown;
  // Transient: only the orders of the restart window are rejected, the bot keeps running.
  if (account.suspended) return R.venueRestarting;
  if (isBuy && env.persistBacklogFull()) return R.backlog;
  // 4
  const tokenId = intent.tokenId;
  const market = env.market(tokenId);
  if (market === undefined) return R.unknownMarket;
  if (market.status !== "open") return R_MARKET_STATUS[market.status];
  if (!market.acceptingOrders) return R.notAccepting;
  if (close === null) {
    if (!env.isBotMarket(market.id)) return R.notBotMarket;
  } else {
    const p = bot.positions.get(tokenId);
    if (p === undefined || p.status !== "open" || p.shares <= 0n) return R.noPositionToClose;
  }
  // 5
  if (env.isStale(tokenId)) return R.stale;
  // 6, 7
  const order = normalizeIntent(intent, market, env.now(), isBuy ? env.bestAsk(tokenId) : null);
  if (!order.ok) return order;
  // 8
  const limits = env.limits;
  if (close === null) {
    const value = order.amount ?? notional(order.size, order.price, "ceil");
    if (value > limits.maxOrderUsd) return maxOrderReason(limits.maxOrderUsd);
  }

  if (!isBuy) {
    // 12
    const free = freeShares(bot, tokenId);
    return order.size > free ? botSharesReason(free) : order;
  }

  // 9
  if (!takesSlot(bot.positions.get(tokenId))) {
    let positions = 0;
    for (const p of bot.positions.values()) if (takesSlot(p)) positions++;
    newTokens.clear();
    for (const o of bot.orders.values()) {
      const live = o.side === "BUY" && (o.reservedCash > 0n || !isFinalStatus(o.status));
      if (live && !takesSlot(bot.positions.get(o.tokenId))) newTokens.add(o.tokenId);
    }
    const known = newTokens.has(tokenId);
    const count = positions + newTokens.size;
    newTokens.clear();
    if (!known && count >= limits.maxOpenPositions) return maxPositionsReason(limits.maxOpenPositions);
  }
  // 10
  const cost = buyReserve(order.type, order.price, order.size, order.amount, order.postOnly, market);
  const limit = exposureLimit(limits, bot.acct.peakCapital);
  let exposure = cost;
  for (const p of bot.positions.values()) {
    if (p.marketId !== market.id || p.status !== "open" || p.shares <= 0n) continue;
    const m = env.mark(p.tokenId);
    exposure += m === null ? p.costBasis : notional(p.shares, m, "ceil");
  }
  for (const o of bot.orders.values()) if (o.side === "BUY" && o.marketId === market.id) exposure += o.reservedCash;
  if (exposure > limit) return exposureReason(limit);
  // 11
  const free = freeCash(bot);
  if (cost > free) return botCashReason(free);
  // 13
  if (account.realCashEffective - env.accountReservedCash() < cost) return R.accountCash;
  return order;
}

/** Check 9: an open position, except dust under 0.01 share, which cannot be sold and waits for the resolution. */
function takesSlot(p: PositionState | undefined): boolean {
  return p !== undefined && p.status === "open" && p.shares >= SHARE_STEP;
}
