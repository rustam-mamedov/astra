/**
 * Relational tables. Money is `*_micros int8` → `bigint`; ids are app-generated uuid v7
 * (`markets.id` is the conditionId). Partitioned tables (`equity_points`, `bot_logs`, `activity`) live in
 * `schema-partitioned.ts` and are created by custom SQL, because drizzle-kit does not manage partitions.
 */
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  type AnyPgColumn,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { bytea, inList, int8, tstz } from "./columns.js";
import {
  DB_ACCOUNT_KINDS,
  DB_ACCOUNT_STATUSES,
  DB_BOT_MODES,
  DB_BOT_STATUSES,
  DB_COMMAND_OUTCOMES,
  DB_CONFIG_CHANGED_BY,
  DB_LEDGER_TYPES,
  DB_LIQUIDITY_ROLES,
  DB_MARKET_STATUSES,
  DB_ORDER_SIDES,
  DB_ORDER_STATUSES,
  DB_ORDER_TYPES,
  DB_PAPER_BOOK_SIDES,
  DB_PAPER_LEDGER_KINDS,
  DB_PAPER_ORDER_STATUSES,
  DB_PAPER_ORDER_TYPES,
  DB_PAPER_TRADE_STATUSES,
  DB_PAPER_TRADER_SIDES,
  DB_PLATFORMS,
  DB_POSITION_STATUSES,
  DB_REDEEM_STATUSES,
  DB_REDEMPTION_STATES,
  DB_SETTLEMENT_STATUSES,
  DB_SEVERITIES,
  DB_STATUS_REASONS,
  DB_TAKER_DELAY_MODES,
  DB_TIME_IN_FORCE,
  DB_TRADE_KINDS,
  DB_WALLET_TYPES,
} from "./enums.js";

const now = () => sql`now()`;
// drizzle-kit cannot serialise bigint literals in defaults.
const zero = sql`0`;
/** Numeric sanity bounds (defense in depth under the engine's own checks): never violated by a valid state. */
const nonNegative = (c: AnyPgColumn) => sql`${c} >= 0`;
const probability = (c: AnyPgColumn) => sql`${c} between 0 and 1000000`;

/* ---------------------------------------------------------------- accounts */

export const accounts = pgTable(
  "accounts",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    platform: text("platform").notNull().default("polymarket"),
    /** `paper` accounts belong to the paper venue and never touch the real one. */
    kind: text("kind").notNull().default("live"),
    walletAddress: text("wallet_address").notNull(),
    walletType: text("wallet_type").notNull(),
    signerAddress: text("signer_address").notNull(),
    /**
     * Envelope `{ v, keyId, wrappedDek, fields: { <name>: { iv, tag, ct } } }`; never leaves the
     * engine decrypted. `null` once the account is deleted (its secrets are wiped).
     */
    secrets: bytea("secrets"),
    /** `{ privateKey: "••••a3f9", relayerApiKey: "••••0c1e" }`. */
    secretsMask: jsonb("secrets_mask").$type<{ privateKey: string; relayerApiKey: string }>().notNull(),
    approvalsOk: boolean("approvals_ok").notNull().default(false),
    status: text("status").notNull().default("connected"),
    statusMessage: text("status_message"),
    realCashMicros: int8("real_cash_micros").notNull().default(zero),
    positionsValueMicros: int8("positions_value_micros").notNull().default(zero),
    lastSyncedAt: tstz("last_synced_at").notNull().default(now()),
    createdAt: tstz("created_at").notNull().default(now()),
    updatedAt: tstz("updated_at").notNull().default(now()),
    deletedAt: tstz("deleted_at"),
  },
  (t) => [
    uniqueIndex("accounts_name_active_uq")
      .on(sql`lower(${t.name})`)
      .where(sql`${t.deletedAt} is null`),
    uniqueIndex("accounts_wallet_active_uq")
      .on(sql`lower(${t.walletAddress})`)
      .where(sql`${t.deletedAt} is null`),
    check("accounts_platform_ck", inList(t.platform, DB_PLATFORMS)),
    check("accounts_kind_ck", inList(t.kind, DB_ACCOUNT_KINDS)),
    check("accounts_wallet_type_ck", inList(t.walletType, DB_WALLET_TYPES)),
    check("accounts_status_ck", inList(t.status, DB_ACCOUNT_STATUSES)),
    check("accounts_money_ck", sql`${nonNegative(t.realCashMicros)} and ${nonNegative(t.positionsValueMicros)}`),
  ],
);

/* ---------------------------------------------------------------- markets */

export const series = pgTable("series", {
  /** Gamma series id. */
  id: text("id").primaryKey(),
  slug: text("slug").notNull(),
  title: text("title").notNull(),
  category: text("category").notNull(),
  recurrence: text("recurrence"),
  eventSlugPrefix: text("event_slug_prefix"),
  intervalSec: integer("interval_sec"),
  assetSymbol: text("asset_symbol"),
  updatedAt: tstz("updated_at").notNull().default(now()),
});

export const markets = pgTable(
  "markets",
  {
    /** conditionId. */
    id: text("id").primaryKey(),
    seriesId: text("series_id").references(() => series.id),
    eventSlug: text("event_slug"),
    title: text("title").notNull(),
    category: text("category").notNull(),
    outcomes: jsonb("outcomes").$type<string[]>().notNull(),
    tokenIds: jsonb("token_ids").$type<Record<string, string>>().notNull(),
    negRisk: boolean("neg_risk").notNull().default(false),
    tickSizeMicros: int8("tick_size_micros").notNull(),
    minOrderSizeMicros: int8("min_order_size_micros").notNull(),
    /** `{ rate, exponent, takerOnly, rebateRate }` as strings. */
    feeSchedule: jsonb("fee_schedule").$type<Record<string, string | boolean>>(),
    takerDelayMs: integer("taker_delay_ms"),
    /** How the venue applies `taker_delay_ms` (`null` = unknown). */
    takerDelayMode: text("taker_delay_mode"),
    endDate: tstz("end_date").notNull(),
    status: text("status").notNull().default("open"),
    acceptingOrders: boolean("accepting_orders").notNull().default(true),
    winningOutcome: text("winning_outcome"),
    payoutNumerators: jsonb("payout_numerators").$type<string[]>(),
    resolvedAt: tstz("resolved_at"),
    liquidityMicros: int8("liquidity_micros"),
    volume24hMicros: int8("volume24h_micros"),
    /** Mark price snapshot per outcome, `Dec` strings. */
    lastPrices: jsonb("last_prices").$type<Record<string, string>>().notNull().default({}),
    updatedAt: tstz("updated_at").notNull().default(now()),
  },
  (t) => [
    index("markets_series_idx").on(t.seriesId, t.endDate),
    index("markets_status_idx").on(t.status),
    check("markets_status_ck", inList(t.status, DB_MARKET_STATUSES)),
    check(
      "markets_taker_delay_mode_ck",
      sql`${t.takerDelayMode} is null or ${inList(t.takerDelayMode, DB_TAKER_DELAY_MODES)}`,
    ),
    check(
      "markets_tick_ck",
      sql`${t.tickSizeMicros} > 0 and ${t.tickSizeMicros} < 1000000 and ${nonNegative(t.minOrderSizeMicros)}`,
    ),
  ],
);

/* ---------------------------------------------------------------- bots */

export const bots = pgTable(
  "bots",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id),
    strategyId: text("strategy_id").notNull(),
    strategyVersion: text("strategy_version").notNull(),
    mode: text("mode").notNull().default("live"),
    /** "Promote to live": the paper bot this one was created from. */
    promotedFrom: uuid("promoted_from").references((): AnyPgColumn => bots.id, { onDelete: "set null" }),
    marketSelection: text("market_selection")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    params: jsonb("params").$type<Record<string, unknown>>().notNull(),
    risk: jsonb("risk").$type<Record<string, unknown>>().notNull(),
    status: text("status").notNull().default("idle"),
    statusReason: text("status_reason"),
    errorMessage: text("error_message"),
    archived: boolean("archived").notNull().default(false),
    // Accounting aggregates — written only by the engine Persister.
    cashMicros: int8("cash_micros").notNull().default(zero),
    capitalMicros: int8("capital_micros").notNull().default(zero),
    peakCapitalMicros: int8("peak_capital_micros").notNull().default(zero),
    realizedPnlMicros: int8("realized_pnl_micros").notNull().default(zero),
    pendingRedemptionMicros: int8("pending_redemption_micros").notNull().default(zero),
    feesPaidMicros: int8("fees_paid_micros").notNull().default(zero),
    tradesCount: int8("trades_count").notNull().default(zero),
    closedPositionsCount: int8("closed_positions_count").notNull().default(zero),
    winsCount: int8("wins_count").notNull().default(zero),
    sumClosedPnlMicros: int8("sum_closed_pnl_micros").notNull().default(zero),
    maxDdUsdMicros: int8("max_dd_usd_micros").notNull().default(zero),
    maxDdRatioMicros: int8("max_dd_ratio_micros").notNull().default(zero),
    pnlPeakMicros: int8("pnl_peak_micros").notNull().default(zero),
    createdAt: tstz("created_at").notNull().default(now()),
    startedAt: tstz("started_at"),
    lastActiveAt: tstz("last_active_at"),
    runtimeMs: int8("runtime_ms").notNull().default(zero),
    runningSince: tstz("running_since"),
    updatedAt: tstz("updated_at").notNull().default(now()),
  },
  (t) => [
    uniqueIndex("bots_name_uq").on(t.name),
    index("bots_account_idx").on(t.accountId),
    check("bots_mode_ck", inList(t.mode, DB_BOT_MODES)),
    check("bots_status_ck", inList(t.status, DB_BOT_STATUSES)),
    check("bots_status_reason_ck", sql`${t.statusReason} is null or ${inList(t.statusReason, DB_STATUS_REASONS)}`),
    check(
      "bots_money_ck",
      sql`${nonNegative(t.peakCapitalMicros)} and ${nonNegative(t.pendingRedemptionMicros)} and ${nonNegative(t.feesPaidMicros)} and ${nonNegative(t.maxDdUsdMicros)}`,
    ),
  ],
);

/** Bot groups: written by the api only; the engine never reads them. */
export const botGroups = pgTable(
  "bot_groups",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    createdAt: tstz("created_at").notNull().default(now()),
    updatedAt: tstz("updated_at").notNull().default(now()),
  },
  (t) => [
    uniqueIndex("bot_groups_name_uq").on(sql`lower(${t.name})`),
    check("bot_groups_name_ck", sql`char_length(${t.name}) between 1 and 32 and ${t.name} = btrim(${t.name})`),
  ],
);

/** A bot's group: one row per bot at most (the primary key), none = no group. */
export const botGroupMembers = pgTable(
  "bot_group_members",
  {
    botId: uuid("bot_id")
      .primaryKey()
      .references(() => bots.id, { onDelete: "cascade" }),
    groupId: uuid("group_id")
      .notNull()
      .references(() => botGroups.id, { onDelete: "cascade" }),
    createdAt: tstz("created_at").notNull().default(now()),
  },
  (t) => [index("bot_group_members_group_idx").on(t.groupId)],
);

export const botConfigVersions = pgTable(
  "bot_config_versions",
  {
    id: uuid("id").primaryKey(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    ts: tstz("ts").notNull().default(now()),
    params: jsonb("params").$type<Record<string, unknown>>().notNull(),
    marketSelection: text("market_selection").array().notNull(),
    risk: jsonb("risk").$type<Record<string, unknown>>().notNull(),
    changedBy: text("changed_by").notNull(),
  },
  (t) => [
    index("bot_config_versions_bot_idx").on(t.botId, t.ts.desc()),
    check("bot_config_versions_changed_by_ck", inList(t.changedBy, DB_CONFIG_CHANGED_BY)),
  ],
);

/* ---------------------------------------------------------------- trading */

export const orders = pgTable(
  "orders",
  {
    /** Internal uuid = clientOrderId. */
    id: uuid("id").primaryKey(),
    clientSeq: int8("client_seq").notNull(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id),
    marketId: text("market_id").notNull(),
    tokenId: text("token_id").notNull(),
    outcome: text("outcome").notNull(),
    side: text("side").notNull(),
    type: text("type").notNull(),
    timeInForce: text("time_in_force").notNull(),
    postOnly: boolean("post_only").notNull().default(false),
    priceMicros: int8("price_micros").notNull(),
    sizeMicros: int8("size_micros").notNull(),
    filledMicros: int8("filled_micros").notNull().default(zero),
    amountMicros: int8("amount_micros"),
    status: text("status").notNull(),
    rejectReason: text("reject_reason"),
    exchangeOrderId: text("exchange_order_id"),
    salt: int8("salt"),
    signedTimestampMs: int8("signed_timestamp_ms"),
    expiration: int8("expiration"),
    createdAt: tstz("created_at").notNull().default(now()),
    submittedAt: tstz("submitted_at"),
    ackedAt: tstz("acked_at"),
    updatedAt: tstz("updated_at").notNull().default(now()),
    closedAt: tstz("closed_at"),
    tDecisionNs: int8("t_decision_ns"),
    tSentNs: int8("t_sent_ns"),
    tAckNs: int8("t_ack_ns"),
  },
  (t) => [
    index("orders_bot_created_idx").on(t.botId, t.createdAt.desc(), t.id.desc()),
    index("orders_account_open_idx")
      .on(t.accountId, t.status)
      .where(sql`${t.status} in ('open', 'partially_filled')`),
    uniqueIndex("orders_exchange_order_uq")
      .on(t.exchangeOrderId)
      .where(sql`${t.exchangeOrderId} is not null`),
    check("orders_side_ck", inList(t.side, DB_ORDER_SIDES)),
    check("orders_type_ck", inList(t.type, DB_ORDER_TYPES)),
    check("orders_tif_ck", inList(t.timeInForce, DB_TIME_IN_FORCE)),
    check("orders_status_ck", inList(t.status, DB_ORDER_STATUSES)),
    check(
      "orders_money_ck",
      sql`${probability(t.priceMicros)} and ${nonNegative(t.sizeMicros)} and ${nonNegative(t.filledMicros)} and (${t.amountMicros} is null or ${nonNegative(t.amountMicros)})`,
    ),
  ],
);

export const positions = pgTable(
  "positions",
  {
    id: uuid("id").primaryKey(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id),
    marketId: text("market_id").notNull(),
    tokenId: text("token_id").notNull(),
    outcome: text("outcome").notNull(),
    sharesMicros: int8("shares_micros").notNull().default(zero),
    /** Includes buy fees. */
    costBasisMicros: int8("cost_basis_micros").notNull().default(zero),
    realizedPnlMicros: int8("realized_pnl_micros").notNull().default(zero),
    status: text("status").notNull().default("open"),
    payoutMicros: int8("payout_micros"),
    redeemStatus: text("redeem_status").notNull().default("none"),
    redemptionId: uuid("redemption_id"),
    redeemedAt: tstz("redeemed_at"),
    openedAt: tstz("opened_at").notNull().default(now()),
    closedAt: tstz("closed_at"),
    updatedAt: tstz("updated_at").notNull().default(now()),
  },
  (t) => [
    uniqueIndex("positions_bot_token_open_uq")
      .on(t.botId, t.tokenId)
      .where(sql`${t.status} = 'open'`),
    index("positions_bot_idx").on(t.botId, t.openedAt.desc()),
    index("positions_account_idx").on(t.accountId, t.status),
    check("positions_status_ck", inList(t.status, DB_POSITION_STATUSES)),
    check("positions_redeem_status_ck", inList(t.redeemStatus, DB_REDEEM_STATUSES)),
    // Shares / cost basis are not bounded: a BUY whose settlement FAILED after its shares were sold leaves a
    // shortfall (negative) position on purpose.
    check("positions_money_ck", sql`${t.payoutMicros} is null or ${nonNegative(t.payoutMicros)}`),
  ],
);

export const redemptions = pgTable(
  "redemptions",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id),
    conditionIds: text("condition_ids").array().notNull(),
    relayerTxId: text("relayer_tx_id"),
    state: text("state").notNull(),
    attempts: integer("attempts").notNull().default(0),
    payoutTotalMicros: int8("payout_total_micros"),
    error: text("error"),
    createdAt: tstz("created_at").notNull().default(now()),
    updatedAt: tstz("updated_at").notNull().default(now()),
  },
  (t) => [check("redemptions_state_ck", inList(t.state, DB_REDEMPTION_STATES))],
);

export const trades = pgTable(
  "trades",
  {
    id: uuid("id").primaryKey(),
    /** Null for unattributed fills. */
    botId: uuid("bot_id").references(() => bots.id),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id),
    orderId: uuid("order_id"),
    marketId: text("market_id").notNull(),
    tokenId: text("token_id").notNull(),
    outcome: text("outcome").notNull(),
    exchangeTradeId: text("exchange_trade_id"),
    exchangeOrderId: text("exchange_order_id"),
    positionId: uuid("position_id"),
    redemptionId: uuid("redemption_id"),
    kind: text("kind").notNull(),
    side: text("side"),
    liquidityRole: text("liquidity_role"),
    priceMicros: int8("price_micros").notNull(),
    sharesMicros: int8("shares_micros").notNull(),
    amountMicros: int8("amount_micros").notNull(),
    feeMicros: int8("fee_micros").notNull().default(zero),
    realizedPnlMicros: int8("realized_pnl_micros"),
    settlementStatus: text("settlement_status"),
    txHash: text("tx_hash"),
    ts: tstz("ts").notNull(),
  },
  (t) => [
    uniqueIndex("trades_fill_uq")
      .on(t.accountId, t.exchangeTradeId, t.exchangeOrderId)
      .where(sql`${t.kind} = 'fill'`),
    uniqueIndex("trades_position_kind_uq")
      .on(t.positionId, t.kind)
      .where(sql`${t.kind} in ('resolution', 'redeem')`),
    index("trades_bot_ts_idx").on(t.botId, t.ts.desc(), t.id.desc()),
    index("trades_account_ts_idx").on(t.accountId, t.ts.desc()),
    check("trades_kind_ck", inList(t.kind, DB_TRADE_KINDS)),
    check("trades_side_ck", sql`${t.side} is null or ${inList(t.side, DB_ORDER_SIDES)}`),
    check(
      "trades_liquidity_role_ck",
      sql`${t.liquidityRole} is null or ${inList(t.liquidityRole, DB_LIQUIDITY_ROLES)}`,
    ),
    check(
      "trades_settlement_status_ck",
      sql`${t.settlementStatus} is null or ${inList(t.settlementStatus, DB_SETTLEMENT_STATUSES)}`,
    ),
    check(
      "trades_fill_ids_ck",
      sql`${t.kind} <> 'fill' or (${t.exchangeTradeId} is not null and ${t.exchangeOrderId} is not null)`,
    ),
    check("trades_position_ck", sql`${t.kind} = 'fill' or ${t.positionId} is not null`),
    check(
      "trades_money_ck",
      sql`${probability(t.priceMicros)} and ${nonNegative(t.sharesMicros)} and ${nonNegative(t.amountMicros)} and ${nonNegative(t.feeMicros)}`,
    ),
  ],
);

export const budgetLedger = pgTable(
  "budget_ledger",
  {
    id: uuid("id").primaryKey(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    type: text("type").notNull(),
    amountMicros: int8("amount_micros").notNull(),
    capitalAfterMicros: int8("capital_after_micros").notNull(),
    ts: tstz("ts").notNull().default(now()),
    /** Client `Idempotency-Key` (= command id). */
    commandId: uuid("command_id").notNull(),
  },
  (t) => [
    uniqueIndex("budget_ledger_command_uq").on(t.commandId),
    index("budget_ledger_bot_ts_idx").on(t.botId, t.ts),
    check("budget_ledger_type_ck", inList(t.type, DB_LEDGER_TYPES)),
    check("budget_ledger_amount_ck", nonNegative(t.amountMicros)),
  ],
);

/* ---------------------------------------------------------------- system */

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey(),
    ts: tstz("ts").notNull().default(now()),
    severity: text("severity").notNull(),
    title: text("title").notNull(),
    message: text("message").notNull(),
    link: text("link"),
    /** Written by the api only (column-level ownership). */
    readAt: tstz("read_at"),
    dedupeKey: text("dedupe_key").notNull(),
    /** Date in `settings.timezone`: the same alert at most once per local day. */
    dayLocal: date("day_local", { mode: "string" }).notNull(),
  },
  (t) => [
    uniqueIndex("notifications_dedupe_uq").on(t.dedupeKey, t.dayLocal),
    index("notifications_ts_idx").on(t.ts.desc(), t.id.desc()),
    check("notifications_severity_ck", inList(t.severity, DB_SEVERITIES)),
  ],
);

/** Single row (`id = 1`), written by the engine. */
export const systemState = pgTable(
  "system_state",
  {
    id: smallint("id").primaryKey().default(1),
    killSwitchActivatedAt: tstz("kill_switch_activated_at"),
    killSwitchClosePositions: boolean("kill_switch_close_positions"),
    updatedAt: tstz("updated_at").notNull().default(now()),
  },
  (t) => [check("system_state_singleton_ck", sql`${t.id} = 1`)],
);

/** Single row (`id = 1`), written by the api. */
export const settings = pgTable(
  "settings",
  {
    id: smallint("id").primaryKey().default(1),
    defaultRisk: jsonb("default_risk").$type<Record<string, unknown>>().notNull(),
    timezone: text("timezone").notNull().default("UTC"),
    updatedAt: tstz("updated_at").notNull().default(now()),
  },
  (t) => [check("settings_singleton_ck", sql`${t.id} = 1`)],
);

/**
 * Audit of user commands and their idempotency store (`CommandJournal`). Payload never contains secrets
 * (a secret command stores `{}`). The start row (`outcome` null) commits with the command's effect; the finish row
 * sets `outcome`: `ok` / `failed` are final replies, `rejected` (a rejection before any effect) is re-run on retry.
 */
export const commandLog = pgTable(
  "command_log",
  {
    id: uuid("id").primaryKey(),
    type: text("type").notNull(),
    payload: jsonb("payload").$type<unknown>().notNull(),
    /** Keyed fingerprint of type + payload (`commandFingerprint`): a reused id with another payload is a conflict. */
    fingerprint: text("fingerprint").notNull(),
    outcome: text("outcome"),
    result: jsonb("result").$type<unknown>(),
    error: jsonb("error").$type<{ code: string; message: string; details?: unknown }>(),
    issuedAt: tstz("issued_at").notNull(),
    finishedAt: tstz("finished_at"),
  },
  (t) => [
    index("command_log_issued_idx").on(t.issuedAt.desc()),
    check("command_log_outcome_ck", sql`${t.outcome} is null or ${inList(t.outcome, DB_COMMAND_OUTCOMES)}`),
  ],
);

export const accountReconciliations = pgTable(
  "account_reconciliations",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id),
    ts: tstz("ts").notNull().default(now()),
    summary: jsonb("summary").$type<Record<string, unknown>>().notNull(),
  },
  (t) => [index("account_reconciliations_account_ts_idx").on(t.accountId, t.ts.desc())],
);

/* ---------------------------------------------------------------- paper venue */
// State of the paper venue worker. Later migrations may only add to these tables, so that the previous release keeps
// working on the new schema.

/** Singleton: the worker's fencing epoch. */
export const paperMeta = pgTable(
  "paper_meta",
  {
    id: integer("id").primaryKey(),
    epoch: int8("epoch").notNull(),
  },
  (t) => [check("paper_meta_singleton_ck", sql`${t.id} = 1`)],
);

export const paperWallets = pgTable(
  "paper_wallets",
  {
    address: text("address").primaryKey(),
    accountId: uuid("account_id")
      .unique("paper_wallets_account_uq")
      .references(() => accounts.id),
    cashMicros: int8("cash_micros").notNull().default(zero),
    /** Signed: Σ cash deltas of MATCHED/MINED trades; `cash − pending` is the on-chain view. */
    pendingMicros: int8("pending_micros").notNull().default(zero),
    depositedMicros: int8("deposited_micros").notNull().default(zero),
    withdrawnMicros: int8("withdrawn_micros").notNull().default(zero),
    lastHeartbeatAt: tstz("last_heartbeat_at"),
    closedAt: tstz("closed_at"),
    createdAt: tstz("created_at").notNull().default(now()),
    updatedAt: tstz("updated_at").notNull().default(now()),
  },
  (t) => [
    check(
      "paper_wallets_money_ck",
      sql`${nonNegative(t.cashMicros)} and ${nonNegative(t.depositedMicros)} and ${nonNegative(t.withdrawnMicros)}`,
    ),
  ],
);

export const paperPositions = pgTable(
  "paper_positions",
  {
    address: text("address")
      .notNull()
      .references(() => paperWallets.address),
    tokenId: text("token_id").notNull(),
    conditionId: text("condition_id").notNull(),
    outcome: text("outcome").notNull(),
    outcomeIndex: smallint("outcome_index").notNull(),
    negRisk: boolean("neg_risk").notNull().default(false),
    slug: text("slug"),
    endDate: tstz("end_date"),
    sizeMicros: int8("size_micros").notNull().default(zero),
    costMicros: int8("cost_micros").notNull().default(zero),
  },
  (t) => [
    primaryKey({ name: "paper_positions_pk", columns: [t.address, t.tokenId] }),
    check("paper_positions_money_ck", sql`${nonNegative(t.sizeMicros)} and ${nonNegative(t.costMicros)}`),
  ],
);

export const paperOrders = pgTable(
  "paper_orders",
  {
    /** Order hash. */
    id: text("id").primaryKey(),
    /** Book arrival sequence (price-time priority). */
    seq: int8("seq").notNull(),
    address: text("address")
      .notNull()
      .references(() => paperWallets.address),
    apiKey: text("api_key").notNull(),
    tokenId: text("token_id").notNull(),
    side: text("side").notNull(),
    priceMicros: int8("price_micros").notNull(),
    /** Micros, like every size and amount below. No `size_matched <= original_size` check: a FOK/FAK BUY raises it. */
    originalSize: int8("original_size").notNull(),
    sizeMatched: int8("size_matched").notNull().default(zero),
    makerAmount: int8("maker_amount").notNull(),
    takerAmount: int8("taker_amount").notNull(),
    type: text("type").notNull(),
    /** Unix seconds; 0 = none. */
    expiration: int8("expiration").notNull().default(zero),
    postOnly: boolean("post_only").notNull().default(false),
    status: text("status").notNull(),
    /** Size resting ahead of the order at its price level. */
    queueAhead: int8("queue_ahead").notNull().default(zero),
    tMatch: tstz("t_match"),
    delayedUntil: tstz("delayed_until"),
    createdAt: tstz("created_at").notNull().default(now()),
    updatedAt: tstz("updated_at").notNull().default(now()),
    /** The order's market and its trade ids, for the restore. */
    conditionId: text("condition_id"),
    associateTrades: jsonb("associate_trades").$type<string[]>().notNull().default([]),
  },
  (t) => [
    index("paper_orders_address_status_idx").on(t.address, t.status),
    index("paper_orders_token_status_idx").on(t.tokenId, t.status),
    check("paper_orders_side_ck", inList(t.side, DB_ORDER_SIDES)),
    check("paper_orders_type_ck", inList(t.type, DB_PAPER_ORDER_TYPES)),
    check("paper_orders_status_ck", inList(t.status, DB_PAPER_ORDER_STATUSES)),
    check(
      "paper_orders_money_ck",
      sql`${probability(t.priceMicros)} and ${nonNegative(t.originalSize)} and ${nonNegative(t.sizeMatched)} and ${nonNegative(t.makerAmount)} and ${nonNegative(t.takerAmount)} and ${nonNegative(t.queueAhead)}`,
    ),
  ],
);

/** Visible book size an account's fills already consumed at a level (not filled again by the same prints). */
export const paperClaims = pgTable(
  "paper_claims",
  {
    address: text("address")
      .notNull()
      .references(() => paperWallets.address),
    tokenId: text("token_id").notNull(),
    bookSide: text("book_side").notNull(),
    priceMicros: int8("price_micros").notNull(),
    claimedMicros: int8("claimed_micros").notNull().default(zero),
  },
  (t) => [
    primaryKey({ name: "paper_claims_pk", columns: [t.address, t.tokenId, t.bookSide, t.priceMicros] }),
    check("paper_claims_book_side_ck", inList(t.bookSide, DB_PAPER_BOOK_SIDES)),
    check("paper_claims_money_ck", nonNegative(t.claimedMicros)),
  ],
);

export const paperTrades = pgTable(
  "paper_trades",
  {
    id: text("id").primaryKey(),
    takerOrderId: text("taker_order_id").notNull(),
    address: text("address")
      .notNull()
      .references(() => paperWallets.address),
    tokenId: text("token_id").notNull(),
    side: text("side").notNull(),
    /** VWAP as the venue reports it (decimal string). */
    price: text("price").notNull(),
    /** Micros. */
    size: int8("size").notNull(),
    feeMicros: int8("fee_micros").notNull().default(zero),
    /** Signed. */
    cashDeltaMicros: int8("cash_delta_micros").notNull(),
    traderSide: text("trader_side").notNull(),
    status: text("status").notNull(),
    matchTime: tstz("match_time").notNull(),
    confirmedAt: tstz("confirmed_at"),
    makerOrders: jsonb("maker_orders").$type<unknown[]>().notNull().default([]),
    conditionId: text("condition_id"),
    transactionHash: text("transaction_hash"),
    /** The whole sim trade (makers, wallet deltas; bigints as strings), for the restore. */
    state: jsonb("state").$type<Record<string, unknown>>(),
  },
  (t) => [
    index("paper_trades_address_match_time_idx").on(t.address, t.matchTime),
    // Pending recompute on load: only unsettled trades.
    index("paper_trades_unsettled_idx")
      .on(t.address)
      .where(sql`${t.status} in ('MATCHED', 'MINED')`),
    check("paper_trades_side_ck", inList(t.side, DB_ORDER_SIDES)),
    check("paper_trades_trader_side_ck", inList(t.traderSide, DB_PAPER_TRADER_SIDES)),
    check("paper_trades_status_ck", inList(t.status, DB_PAPER_TRADE_STATUSES)),
    check("paper_trades_money_ck", sql`${nonNegative(t.size)} and ${nonNegative(t.feeMicros)}`),
  ],
);

export const paperResolutions = pgTable("paper_resolutions", {
  conditionId: text("condition_id").primaryKey(),
  /** Payout numerators per outcome index, decimal strings. */
  payouts: jsonb("payouts").$type<string[]>().notNull(),
  tokenIds: text("token_ids").array().notNull(),
  resolvedAt: tstz("resolved_at").notNull().default(now()),
  /** A voided market (pays out evenly). */
  voided: boolean("voided").notNull().default(false),
});

/** Markets of persisted orders, trades and positions as the venue knew them (restore). */
export const paperMarkets = pgTable("paper_markets", {
  conditionId: text("condition_id").primaryKey(),
  /** `SimMarket`, bigints as strings. */
  market: jsonb("market").$type<Record<string, unknown>>().notNull(),
  updatedAt: tstz("updated_at").notNull().default(now()),
});

export const paperLedger = pgTable(
  "paper_ledger",
  {
    id: uuid("id").primaryKey(),
    address: text("address")
      .notNull()
      .references(() => paperWallets.address),
    kind: text("kind").notNull(),
    /** Signed: + init/deposit/redeem, − withdraw. */
    amountMicros: int8("amount_micros").notNull(),
    /** Idempotency key of the request. */
    opId: text("op_id").unique("paper_ledger_op_uq"),
    requestHash: text("request_hash"),
    result: jsonb("result").$type<unknown>(),
    ts: tstz("ts").notNull().default(now()),
  },
  (t) => [
    index("paper_ledger_address_ts_idx").on(t.address, t.ts),
    check("paper_ledger_kind_ck", inList(t.kind, DB_PAPER_LEDGER_KINDS)),
  ],
);
