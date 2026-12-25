CREATE TABLE "account_reconciliations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"ts" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"summary" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "accounts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"platform" text DEFAULT 'polymarket' NOT NULL,
	"wallet_address" text NOT NULL,
	"wallet_type" text NOT NULL,
	"signer_address" text NOT NULL,
	"secrets" "bytea" NOT NULL,
	"secrets_mask" jsonb NOT NULL,
	"approvals_ok" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'connected' NOT NULL,
	"status_message" text,
	"real_cash_micros" bigint DEFAULT 0 NOT NULL,
	"positions_value_micros" bigint DEFAULT 0 NOT NULL,
	"last_synced_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp (6) with time zone,
	CONSTRAINT "accounts_platform_ck" CHECK ("accounts"."platform" in ('polymarket')),
	CONSTRAINT "accounts_wallet_type_ck" CHECK ("accounts"."wallet_type" in ('EOA', 'POLY_PROXY', 'GNOSIS_SAFE', 'DEPOSIT_WALLET')),
	CONSTRAINT "accounts_status_ck" CHECK ("accounts"."status" in ('connected', 'error', 'balance_mismatch', 'approvals_required'))
);
--> statement-breakpoint
CREATE TABLE "bot_config_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bot_id" uuid NOT NULL,
	"ts" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"params" jsonb NOT NULL,
	"market_selection" text[] NOT NULL,
	"risk" jsonb NOT NULL,
	"changed_by" text NOT NULL,
	CONSTRAINT "bot_config_versions_changed_by_ck" CHECK ("bot_config_versions"."changed_by" in ('create', 'user'))
);
--> statement-breakpoint
CREATE TABLE "bots" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"account_id" uuid NOT NULL,
	"strategy_id" text NOT NULL,
	"strategy_version" text NOT NULL,
	"mode" text DEFAULT 'live' NOT NULL,
	"market_selection" text[] DEFAULT '{}'::text[] NOT NULL,
	"params" jsonb NOT NULL,
	"risk" jsonb NOT NULL,
	"status" text DEFAULT 'idle' NOT NULL,
	"status_reason" text,
	"error_message" text,
	"archived" boolean DEFAULT false NOT NULL,
	"cash_micros" bigint DEFAULT 0 NOT NULL,
	"capital_micros" bigint DEFAULT 0 NOT NULL,
	"peak_capital_micros" bigint DEFAULT 0 NOT NULL,
	"realized_pnl_micros" bigint DEFAULT 0 NOT NULL,
	"pending_redemption_micros" bigint DEFAULT 0 NOT NULL,
	"fees_paid_micros" bigint DEFAULT 0 NOT NULL,
	"trades_count" bigint DEFAULT 0 NOT NULL,
	"closed_positions_count" bigint DEFAULT 0 NOT NULL,
	"wins_count" bigint DEFAULT 0 NOT NULL,
	"sum_closed_pnl_micros" bigint DEFAULT 0 NOT NULL,
	"max_dd_usd_micros" bigint DEFAULT 0 NOT NULL,
	"max_dd_ratio_micros" bigint DEFAULT 0 NOT NULL,
	"pnl_peak_micros" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp (6) with time zone,
	"last_active_at" timestamp (6) with time zone,
	"runtime_ms" bigint DEFAULT 0 NOT NULL,
	"running_since" timestamp (6) with time zone,
	"updated_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bots_mode_ck" CHECK ("bots"."mode" = 'live'),
	CONSTRAINT "bots_status_ck" CHECK ("bots"."status" in ('idle', 'running', 'paused', 'stopping', 'stopped', 'error')),
	CONSTRAINT "bots_status_reason_ck" CHECK ("bots"."status_reason" is null or "bots"."status_reason" in ('manual', 'stop_loss', 'kill_switch'))
);
--> statement-breakpoint
CREATE TABLE "budget_ledger" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bot_id" uuid NOT NULL,
	"type" text NOT NULL,
	"amount_micros" bigint NOT NULL,
	"capital_after_micros" bigint NOT NULL,
	"ts" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"command_id" uuid NOT NULL,
	CONSTRAINT "budget_ledger_type_ck" CHECK ("budget_ledger"."type" in ('initial', 'top_up', 'withdraw'))
);
--> statement-breakpoint
CREATE TABLE "command_log" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"result" jsonb,
	"error" jsonb,
	"issued_at" timestamp (6) with time zone NOT NULL,
	"finished_at" timestamp (6) with time zone
);
--> statement-breakpoint
CREATE TABLE "markets" (
	"id" text PRIMARY KEY NOT NULL,
	"series_id" text,
	"event_slug" text,
	"title" text NOT NULL,
	"category" text NOT NULL,
	"outcomes" jsonb NOT NULL,
	"token_ids" jsonb NOT NULL,
	"neg_risk" boolean DEFAULT false NOT NULL,
	"tick_size_micros" bigint NOT NULL,
	"min_order_size_micros" bigint NOT NULL,
	"fee_schedule" jsonb,
	"taker_delay_ms" integer,
	"end_date" timestamp (6) with time zone NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"accepting_orders" boolean DEFAULT true NOT NULL,
	"winning_outcome" text,
	"payout_numerators" jsonb,
	"resolved_at" timestamp (6) with time zone,
	"liquidity_micros" bigint,
	"volume24h_micros" bigint,
	"last_prices" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "markets_status_ck" CHECK ("markets"."status" in ('open', 'closed', 'resolved', 'canceled'))
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ts" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"severity" text NOT NULL,
	"title" text NOT NULL,
	"message" text NOT NULL,
	"link" text,
	"read_at" timestamp (6) with time zone,
	"dedupe_key" text NOT NULL,
	"day_local" date NOT NULL,
	CONSTRAINT "notifications_severity_ck" CHECK ("notifications"."severity" in ('info', 'warning', 'error'))
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"client_seq" bigint NOT NULL,
	"bot_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"market_id" text NOT NULL,
	"token_id" text NOT NULL,
	"outcome" text NOT NULL,
	"side" text NOT NULL,
	"type" text NOT NULL,
	"time_in_force" text NOT NULL,
	"post_only" boolean DEFAULT false NOT NULL,
	"price_micros" bigint NOT NULL,
	"size_micros" bigint NOT NULL,
	"filled_micros" bigint DEFAULT 0 NOT NULL,
	"amount_micros" bigint,
	"status" text NOT NULL,
	"reject_reason" text,
	"exchange_order_id" text,
	"salt" bigint,
	"signed_timestamp_ms" bigint,
	"expiration" bigint,
	"created_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp (6) with time zone,
	"acked_at" timestamp (6) with time zone,
	"updated_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp (6) with time zone,
	"t_decision_ns" bigint,
	"t_sent_ns" bigint,
	"t_ack_ns" bigint,
	CONSTRAINT "orders_side_ck" CHECK ("orders"."side" in ('BUY', 'SELL')),
	CONSTRAINT "orders_type_ck" CHECK ("orders"."type" in ('LIMIT', 'MARKET')),
	CONSTRAINT "orders_tif_ck" CHECK ("orders"."time_in_force" in ('GTC', 'GTD', 'FOK', 'FAK')),
	CONSTRAINT "orders_status_ck" CHECK ("orders"."status" in ('open', 'partially_filled', 'filled', 'cancelled', 'rejected', 'pending_submit', 'unknown', 'reconciling'))
);
--> statement-breakpoint
CREATE TABLE "positions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bot_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"market_id" text NOT NULL,
	"token_id" text NOT NULL,
	"outcome" text NOT NULL,
	"shares_micros" bigint DEFAULT 0 NOT NULL,
	"cost_basis_micros" bigint DEFAULT 0 NOT NULL,
	"realized_pnl_micros" bigint DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"payout_micros" bigint,
	"redeem_status" text DEFAULT 'none' NOT NULL,
	"redemption_id" uuid,
	"redeemed_at" timestamp (6) with time zone,
	"opened_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp (6) with time zone,
	"updated_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "positions_status_ck" CHECK ("positions"."status" in ('open', 'closed', 'resolved')),
	CONSTRAINT "positions_redeem_status_ck" CHECK ("positions"."redeem_status" in ('none', 'pending', 'submitted', 'redeemed', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "redemptions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"condition_ids" text[] NOT NULL,
	"relayer_tx_id" text,
	"state" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"payout_total_micros" bigint,
	"error" text,
	"created_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "redemptions_state_ck" CHECK ("redemptions"."state" in ('submitted', 'confirmed', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "series" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"category" text NOT NULL,
	"recurrence" text,
	"event_slug_prefix" text,
	"interval_sec" integer,
	"asset_symbol" text,
	"updated_at" timestamp (6) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"default_risk" jsonb NOT NULL,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"updated_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settings_singleton_ck" CHECK ("settings"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "system_state" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"kill_switch_activated_at" timestamp (6) with time zone,
	"kill_switch_close_positions" boolean,
	"updated_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "system_state_singleton_ck" CHECK ("system_state"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "trades" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bot_id" uuid,
	"account_id" uuid NOT NULL,
	"order_id" uuid,
	"market_id" text NOT NULL,
	"token_id" text NOT NULL,
	"outcome" text NOT NULL,
	"exchange_trade_id" text,
	"exchange_order_id" text,
	"position_id" uuid,
	"redemption_id" uuid,
	"kind" text NOT NULL,
	"side" text,
	"liquidity_role" text,
	"price_micros" bigint NOT NULL,
	"shares_micros" bigint NOT NULL,
	"amount_micros" bigint NOT NULL,
	"fee_micros" bigint DEFAULT 0 NOT NULL,
	"realized_pnl_micros" bigint,
	"settlement_status" text,
	"tx_hash" text,
	"ts" timestamp (6) with time zone NOT NULL,
	CONSTRAINT "trades_kind_ck" CHECK ("trades"."kind" in ('fill', 'resolution', 'redeem')),
	CONSTRAINT "trades_side_ck" CHECK ("trades"."side" is null or "trades"."side" in ('BUY', 'SELL')),
	CONSTRAINT "trades_liquidity_role_ck" CHECK ("trades"."liquidity_role" is null or "trades"."liquidity_role" in ('maker', 'taker')),
	CONSTRAINT "trades_settlement_status_ck" CHECK ("trades"."settlement_status" is null or "trades"."settlement_status" in ('matched', 'mined', 'confirmed', 'failed')),
	CONSTRAINT "trades_fill_ids_ck" CHECK ("trades"."kind" <> 'fill' or ("trades"."exchange_trade_id" is not null and "trades"."exchange_order_id" is not null)),
	CONSTRAINT "trades_position_ck" CHECK ("trades"."kind" = 'fill' or "trades"."position_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "account_reconciliations" ADD CONSTRAINT "account_reconciliations_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_config_versions" ADD CONSTRAINT "bot_config_versions_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_ledger" ADD CONSTRAINT "budget_ledger_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_series_id_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."series"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "positions" ADD CONSTRAINT "positions_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "positions" ADD CONSTRAINT "positions_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "redemptions" ADD CONSTRAINT "redemptions_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trades" ADD CONSTRAINT "trades_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trades" ADD CONSTRAINT "trades_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_reconciliations_account_ts_idx" ON "account_reconciliations" USING btree ("account_id","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_name_active_uq" ON "accounts" USING btree ("name") WHERE "accounts"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "bot_config_versions_bot_idx" ON "bot_config_versions" USING btree ("bot_id","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "bots_name_uq" ON "bots" USING btree ("name");--> statement-breakpoint
CREATE INDEX "bots_account_idx" ON "bots" USING btree ("account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_ledger_command_uq" ON "budget_ledger" USING btree ("command_id");--> statement-breakpoint
CREATE INDEX "budget_ledger_bot_ts_idx" ON "budget_ledger" USING btree ("bot_id","ts");--> statement-breakpoint
CREATE INDEX "command_log_issued_idx" ON "command_log" USING btree ("issued_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "markets_series_idx" ON "markets" USING btree ("series_id","end_date");--> statement-breakpoint
CREATE INDEX "markets_status_idx" ON "markets" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_dedupe_uq" ON "notifications" USING btree ("dedupe_key","day_local");--> statement-breakpoint
CREATE INDEX "notifications_ts_idx" ON "notifications" USING btree ("ts" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "orders_bot_created_idx" ON "orders" USING btree ("bot_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "orders_account_open_idx" ON "orders" USING btree ("account_id","status") WHERE "orders"."status" in ('open', 'partially_filled');--> statement-breakpoint
CREATE UNIQUE INDEX "orders_exchange_order_uq" ON "orders" USING btree ("exchange_order_id") WHERE "orders"."exchange_order_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "positions_bot_token_open_uq" ON "positions" USING btree ("bot_id","token_id") WHERE "positions"."status" = 'open';--> statement-breakpoint
CREATE INDEX "positions_bot_idx" ON "positions" USING btree ("bot_id","opened_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "positions_account_idx" ON "positions" USING btree ("account_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "trades_fill_uq" ON "trades" USING btree ("account_id","exchange_trade_id","exchange_order_id") WHERE "trades"."kind" = 'fill';--> statement-breakpoint
CREATE UNIQUE INDEX "trades_position_kind_uq" ON "trades" USING btree ("position_id","kind") WHERE "trades"."kind" in ('resolution', 'redeem');--> statement-breakpoint
CREATE INDEX "trades_bot_ts_idx" ON "trades" USING btree ("bot_id","ts" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "trades_account_ts_idx" ON "trades" USING btree ("account_id","ts" DESC NULLS LAST);