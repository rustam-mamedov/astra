/**
 * Enum values stored as `text + CHECK`. Kept free of imports so that drizzle-kit can load the schema
 * without resolving workspace packages; `enums.test.ts` asserts they match `@astra/shared`.
 */
export const DB_PLATFORMS = ["polymarket"] as const;
export const DB_WALLET_TYPES = ["EOA", "POLY_PROXY", "GNOSIS_SAFE", "DEPOSIT_WALLET"] as const;
export const DB_ACCOUNT_KINDS = ["live", "paper"] as const;
export const DB_BOT_MODES = ["live", "paper"] as const;
export const DB_ACCOUNT_STATUSES = ["connected", "error", "balance_mismatch", "approvals_required"] as const;
export const DB_BOT_STATUSES = ["idle", "running", "paused", "stopping", "stopped", "error"] as const;
export const DB_STATUS_REASONS = ["manual", "stop_loss", "kill_switch"] as const;
export const DB_MARKET_STATUSES = ["open", "closed", "resolved", "canceled"] as const;
export const DB_POSITION_STATUSES = ["open", "closed", "resolved"] as const;
export const DB_ORDER_SIDES = ["BUY", "SELL"] as const;
export const DB_ORDER_TYPES = ["LIMIT", "MARKET"] as const;
export const DB_TIME_IN_FORCE = ["GTC", "GTD", "FOK", "FAK"] as const;
/** API statuses plus the engine-internal ones; `reconciling` / `pending_submit` / `unknown` show as `open`. */
export const DB_ORDER_STATUSES = [
  "open",
  "partially_filled",
  "filled",
  "cancelled",
  "rejected",
  "pending_submit",
  "unknown",
  "reconciling",
] as const;
export const DB_TRADE_KINDS = ["fill", "resolution", "redeem"] as const;
export const DB_LIQUIDITY_ROLES = ["maker", "taker"] as const;
export const DB_SETTLEMENT_STATUSES = ["matched", "mined", "confirmed", "failed"] as const;
export const DB_REDEEM_STATUSES = ["none", "pending", "submitted", "redeemed", "failed"] as const;
export const DB_REDEMPTION_STATES = ["submitted", "confirmed", "failed"] as const;
export const DB_LEDGER_TYPES = ["initial", "top_up", "withdraw"] as const;
/** `command_log.outcome` (engine-internal, `CommandJournal`). */
export const DB_COMMAND_OUTCOMES = ["ok", "rejected", "failed"] as const;
export const DB_LOG_LEVELS = ["DEBUG", "INFO", "WARN", "ERROR"] as const;
export const DB_LOG_CATEGORIES = [
  "SYSTEM",
  "STRATEGY",
  "ORDER",
  "TRADE",
  "RISK",
  "BALANCE",
  "CONFIG",
  "MARKET",
] as const;
export const DB_BOT_LOG_EVENTS = [
  "started",
  "resumed",
  "restart_resumed",
  "paused",
  "stopped",
  "stop_loss",
  "top_up",
  "withdraw",
  "config",
  "error",
] as const;
export const DB_SEVERITIES = ["info", "warning", "error"] as const;
export const DB_CONFIG_CHANGED_BY = ["create", "user"] as const;
/** `markets.taker_delay_mode`: how the venue applies the taker delay. */
export const DB_TAKER_DELAY_MODES = ["sync", "async"] as const;

/* Paper venue state: the venue's own vocabulary (CLOB statuses), not the engine's. */
export const DB_PAPER_ORDER_STATUSES = ["LIVE", "DELAYED", "MATCHED", "CANCELED", "CANCELED_MARKET_RESOLVED"] as const;
export const DB_PAPER_TRADE_STATUSES = ["MATCHED", "MINED", "CONFIRMED", "RETRYING", "FAILED"] as const;
export const DB_PAPER_ORDER_TYPES = ["GTC", "GTD", "FOK", "FAK"] as const;
export const DB_PAPER_TRADER_SIDES = ["TAKER", "MAKER"] as const;
export const DB_PAPER_BOOK_SIDES = ["bids", "asks"] as const;
export const DB_PAPER_LEDGER_KINDS = ["init", "deposit", "withdraw", "redeem"] as const;
