import { z } from "zod";

export const PLATFORMS = ["polymarket"] as const;
export const PlatformSchema = z.enum(PLATFORMS);
export type Platform = z.infer<typeof PlatformSchema>;

export const PLATFORM_LABELS: Record<Platform, string> = { polymarket: "Polymarket" };

export const WALLET_TYPES = ["EOA", "POLY_PROXY", "GNOSIS_SAFE", "DEPOSIT_WALLET"] as const;
export const WalletTypeSchema = z.enum(WALLET_TYPES);
export type WalletType = z.infer<typeof WalletTypeSchema>;
export const WALLET_TYPE_LABELS: Record<WalletType, string> = {
  EOA: "EOA",
  POLY_PROXY: "Proxy Wallet",
  GNOSIS_SAFE: "Safe Wallet",
  DEPOSIT_WALLET: "Deposit Wallet",
};

/** Account kind (DEC-047): `paper` accounts trade virtual money on the paper venue. */
export const ACCOUNT_KINDS = ["live", "paper"] as const;
export const AccountKindSchema = z.enum(ACCOUNT_KINDS);
export type AccountKind = z.infer<typeof AccountKindSchema>;

/** Bot trading mode = the kind of its account. */
export const BOT_MODES = ["live", "paper"] as const;
export const BotModeSchema = z.enum(BOT_MODES);
export type BotMode = z.infer<typeof BotModeSchema>;

/** Scope of the aggregates (overview, leaderboard, strategies): bots of one mode, `live` by default. */
export const SCOPES = BOT_MODES;
export const ScopeSchema = BotModeSchema;
export type Scope = BotMode;
export const DEFAULT_SCOPE: Scope = "live";

export const ACCOUNT_STATUSES = ["connected", "error", "balance_mismatch", "approvals_required"] as const;
export const AccountStatusSchema = z.enum(ACCOUNT_STATUSES);
export type AccountStatus = z.infer<typeof AccountStatusSchema>;
export const ACCOUNT_STATUS_LABELS: Record<AccountStatus, string> = {
  connected: "Connected",
  error: "Error",
  balance_mismatch: "Balance mismatch",
  approvals_required: "Approvals required",
};
/** Priority when several statuses apply: lower index wins. */
export const ACCOUNT_STATUS_PRIORITY: AccountStatus[] = [
  "error",
  "approvals_required",
  "balance_mismatch",
  "connected",
];
/** Statuses in which exchange-touching actions are allowed. */
export const TRADABLE_ACCOUNT_STATUSES: AccountStatus[] = ["connected", "balance_mismatch"];

export const BOT_STATUSES = ["idle", "running", "paused", "stopping", "stopped", "error"] as const;
export const BotStatusSchema = z.enum(BOT_STATUSES);
export type BotStatus = z.infer<typeof BotStatusSchema>;
export const BOT_STATUS_LABELS: Record<BotStatus, string> = {
  idle: "Idle",
  running: "Running",
  paused: "Paused",
  stopping: "Stopping…",
  stopped: "Stopped",
  error: "Error",
};
/** Active = running, paused, stopping or error. */
export const ACTIVE_BOT_STATUSES: BotStatus[] = ["running", "paused", "stopping", "error"];

export const STATUS_REASONS = ["manual", "stop_loss", "kill_switch"] as const;
export const StatusReasonSchema = z.enum(STATUS_REASONS);
export type StatusReason = z.infer<typeof StatusReasonSchema>;
export const STATUS_REASON_LABELS: Record<StatusReason, string> = {
  manual: "Manual",
  stop_loss: "Stop-loss",
  kill_switch: "Kill switch",
};

export const MARKET_STATUSES = ["open", "closed", "resolved", "canceled"] as const;
export const MarketStatusSchema = z.enum(MARKET_STATUSES);
export type MarketStatus = z.infer<typeof MarketStatusSchema>;

export const POSITION_STATUSES = ["open", "closed", "resolved"] as const;
export const PositionStatusSchema = z.enum(POSITION_STATUSES);
export type PositionStatus = z.infer<typeof PositionStatusSchema>;

export const ORDER_SIDES = ["BUY", "SELL"] as const;
export const OrderSideSchema = z.enum(ORDER_SIDES);
export type OrderSide = z.infer<typeof OrderSideSchema>;
export const ORDER_TYPES = ["LIMIT", "MARKET"] as const;
export const OrderTypeSchema = z.enum(ORDER_TYPES);
export const TIME_IN_FORCE = ["GTC", "GTD", "FOK", "FAK"] as const;
export const TimeInForceSchema = z.enum(TIME_IN_FORCE);
export const ORDER_STATUSES = ["open", "partially_filled", "filled", "cancelled", "rejected"] as const;
export const OrderStatusSchema = z.enum(ORDER_STATUSES);
export type OrderStatus = z.infer<typeof OrderStatusSchema>;
export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  open: "Open",
  partially_filled: "Partially filled",
  filled: "Filled",
  cancelled: "Cancelled",
  rejected: "Rejected",
};

export const TRADE_KINDS = ["fill", "resolution", "redeem"] as const;
export const TradeKindSchema = z.enum(TRADE_KINDS);

export const LEDGER_TYPES = ["initial", "top_up", "withdraw"] as const;
export const LedgerTypeSchema = z.enum(LEDGER_TYPES);
export type LedgerType = z.infer<typeof LedgerTypeSchema>;
export const LEDGER_TYPE_LABELS: Record<LedgerType, string> = {
  initial: "Initial",
  top_up: "Top up",
  withdraw: "Withdraw",
};

export const LOG_LEVELS = ["DEBUG", "INFO", "WARN", "ERROR"] as const;
export const LogLevelSchema = z.enum(LOG_LEVELS);
export type LogLevel = z.infer<typeof LogLevelSchema>;
export const LOG_CATEGORIES = ["SYSTEM", "STRATEGY", "ORDER", "TRADE", "RISK", "BALANCE", "CONFIG", "MARKET"] as const;
export const LogCategorySchema = z.enum(LOG_CATEGORIES);
export type LogCategory = z.infer<typeof LogCategorySchema>;

/** Structured bot-log event types used for chart markers (`bot_logs.event`). */
export const BOT_LOG_EVENTS = [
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
export const BotLogEventSchema = z.enum(BOT_LOG_EVENTS);
export type BotLogEvent = z.infer<typeof BotLogEventSchema>;

/** Client-side only (`useConnectionStore`); not part of the server contract. */
export const CONNECTION_STATES = ["live", "reconnecting", "offline"] as const;
export const ConnectionStateSchema = z.enum(CONNECTION_STATES);
export type ConnectionState = z.infer<typeof ConnectionStateSchema>;

export const SEVERITIES = ["info", "warning", "error"] as const;
export const SeveritySchema = z.enum(SEVERITIES);
export type Severity = z.infer<typeof SeveritySchema>;

/** Period switchers. `1h` only on the bot page and in logs. */
export const PERIODS = ["1h", "24h", "7d", "30d", "all"] as const;
export type Period = (typeof PERIODS)[number];
export const PERIOD_LABELS: Record<Period, string> = { "1h": "1h", "24h": "24h", "7d": "7d", "30d": "30d", all: "All" };
export const PERIOD_MS: Record<Period, number> = {
  "1h": 3_600_000,
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
  all: Number.POSITIVE_INFINITY,
};
