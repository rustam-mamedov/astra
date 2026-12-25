/**
 * Reject reasons of the pre-trade risk gate. The order's `rejectReason` and the `RISK` / WARN log carry the text (the
 * log prefixes `Order rejected: ` and lower-cases the first letter). Constant reasons are preallocated frozen
 * rejections: a reject on the hot path allocates nothing. Reasons with numbers (limits, available cash) are built only
 * on the reject path. The limit and cash texts match those of the frontend mock (`apps/frontend/src/mock/ops.ts`); the
 * minimum size text is the venue's own.
 */
import { ACCOUNT_STATUS_LABELS, BOT_STATUSES, formatDec, groupThousands, type BotStatus } from "@astra/shared";
import type { AccountStatus, MarketStatus } from "../model.js";

/**
 * Which check failed, by the numbers of `gate.ts`: 1 `status`, 2 `halted`, 2a `schedule`, 3 `account`, 4 `market`,
 * 5 `stale`, 6 `precision`, 7 `tif`, 8 `maxOrder`, 9 `maxPositions`, 10 `exposure`, 11 `botCash`, 12 `botShares`,
 * 13 `accountCash`; `backlog` is the persister fail-safe (between 3 and 4).
 */
export type GateCheck =
  | "status"
  | "halted"
  | "schedule"
  | "account"
  | "backlog"
  | "market"
  | "stale"
  | "precision"
  | "tif"
  | "maxOrder"
  | "maxPositions"
  | "exposure"
  | "botCash"
  | "botShares"
  | "accountCash";

export interface Rejection {
  readonly ok: false;
  readonly check: GateCheck;
  readonly reason: string;
}

export const rejection = (check: GateCheck, reason: string): Rejection => ({ ok: false, check, reason });
const fixed = (check: GateCheck, reason: string): Rejection => Object.freeze(rejection(check, reason));

/* ---------------------------------------------------------------- formatting (reject path only) */

/** `$1,234.56` (half-even to cents), as the frontend shows it. */
export function fmtUsd(micros: bigint): string {
  const abs = micros < 0n ? -micros : micros;
  return `${micros < 0n ? "−" : ""}$${groupThousands(formatDec(abs, 6, { fixed: 2 }))}`;
}

/** Shares as the venue prints them: `4.99`, `5`. */
export const fmtShares = (micros: bigint): string => formatDec(micros, 6);

/* ---------------------------------------------------------------- constant rejections */

export const R = {
  // 1
  notRunning: fixed("status", "Bot is not running"),
  archived: fixed("status", "Bot is archived"),
  // 2
  halted: fixed("halted", "Bot is halted"),
  // 2a: `schedule` is a quiet reject (no order row, no RISK log); `scheduleInvalid` is a normal one
  schedule: fixed("schedule", "Outside trading schedule"),
  scheduleInvalid: fixed("schedule", "Trading schedule invalid"),
  // 3
  accountMissing: fixed("account", "Account not found"),
  closeOnly: fixed("account", "Account is in close-only mode"),
  geoblocked: fixed("account", "Trading is geoblocked on this server"),
  // Transient: no answer from the venue since the engine started.
  locationUnknown: fixed("account", "Server location is not confirmed yet"),
  // Transient: the paper venue's worker restarts.
  venueRestarting: fixed("account", "Paper venue restarting"),
  // Persister fail-safe
  backlog: fixed("backlog", "Persistence backlog is full: new BUY orders are refused"),
  // 4
  unknownMarket: fixed("market", "Unknown market"),
  notAccepting: fixed("market", "Market is not accepting orders"),
  notBotMarket: fixed("market", "Market is not one of the bot's markets"),
  noPositionToClose: fixed("market", "No position to close"),
  // 5
  stale: fixed("stale", "Market data is stale"),
  // 6 (the precision texts come from `amounts.ts`)
  side: fixed("precision", "Order side must be BUY or SELL"),
  priceRange: fixed("precision", "Price must be between 0 and 1"),
  sizeRequired: fixed("precision", "Size must be positive"),
  amountRequired: fixed("precision", "Amount must be positive"),
  marketableBelow1: fixed("precision", "Marketable BUY below $1"),
  wholeCents: fixed("precision", "FOK/FAK BUY notional must be whole cents"),
  // 7
  orderType: fixed("tif", "Order type must be LIMIT or MARKET"),
  limitTif: fixed("tif", "LIMIT orders must be GTC or GTD"),
  marketTif: fixed("tif", "MARKET orders must be FOK or FAK"),
  postOnly: fixed("tif", "Post-only requires GTC or GTD"),
  gtdNoExpiry: fixed("tif", "GTD requires expiresAt"),
  gtdTooSoon: fixed("tif", "GTD expiration must be at least 3 minutes ahead"),
  expiryNotGtd: fixed("tif", "expiresAt is only valid for GTD"),
  // 13
  accountCash: fixed("accountCash", "Insufficient account cash (balance mismatch)"),
} as const;

/** 1: a closing SELL in a status that does not allow its action. */
export const R_CLOSE_STATUS = Object.fromEntries(
  BOT_STATUSES.map((s) => [s, fixed("status", `Cannot close positions while the bot is ${s}`)]),
) as Record<BotStatus, Rejection>;

/** 3: the account is not tradable. */
export const R_ACCOUNT_STATUS = Object.fromEntries(
  (Object.keys(ACCOUNT_STATUS_LABELS) as AccountStatus[]).map((s) => [
    s,
    fixed("account", `Account is in ${ACCOUNT_STATUS_LABELS[s]} state`),
  ]),
) as Record<AccountStatus, Rejection>;

/** 4: the market is over. */
export const R_MARKET_STATUS: Record<Exclude<MarketStatus, "open">, Rejection> = {
  closed: fixed("market", "Market closed — awaiting resolution"),
  resolved: fixed("market", "Market is resolved"),
  canceled: fixed("market", "Market is canceled"),
};

/* ---------------------------------------------------------------- reasons with numbers */

/** 6: the venue's own text. */
export const minSizeReason = (size: bigint, min: bigint): Rejection =>
  rejection("precision", `Size (${fmtShares(size)}) lower than the minimum: ${fmtShares(min)}`);
export const maxOrderReason = (limit: bigint): Rejection =>
  rejection("maxOrder", `Exceeds max order size (${fmtUsd(limit)})`);
export const maxPositionsReason = (limit: number): Rejection =>
  rejection("maxPositions", `Exceeds max open positions (${limit})`);
export const exposureReason = (limit: bigint): Rejection =>
  rejection("exposure", `Exceeds max exposure per market (${fmtUsd(limit)})`);
export const botCashReason = (free: bigint): Rejection =>
  rejection("botCash", `Insufficient bot cash (${fmtUsd(free > 0n ? free : 0n)} available)`);
export const botSharesReason = (free: bigint): Rejection =>
  rejection("botShares", `Insufficient shares (${fmtShares(free > 0n ? free : 0n)} available)`);
