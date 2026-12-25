-- Paper accounts: additive only. SET LOCAL: scoped to the migrator's single transaction (drizzle runs every
-- pending migration in one), so it is not left on the pooled connection afterwards.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "paper_claims" (
	"address" text NOT NULL,
	"token_id" text NOT NULL,
	"book_side" text NOT NULL,
	"price_micros" bigint NOT NULL,
	"claimed_micros" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "paper_claims_pk" PRIMARY KEY("address","token_id","book_side","price_micros"),
	CONSTRAINT "paper_claims_book_side_ck" CHECK ("paper_claims"."book_side" in ('bids', 'asks')),
	CONSTRAINT "paper_claims_money_ck" CHECK ("paper_claims"."claimed_micros" >= 0)
);
--> statement-breakpoint
CREATE TABLE "paper_ledger" (
	"id" uuid PRIMARY KEY NOT NULL,
	"address" text NOT NULL,
	"kind" text NOT NULL,
	"amount_micros" bigint NOT NULL,
	"op_id" text,
	"request_hash" text,
	"result" jsonb,
	"ts" timestamp (6) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "paper_ledger_op_uq" UNIQUE("op_id"),
	CONSTRAINT "paper_ledger_kind_ck" CHECK ("paper_ledger"."kind" in ('init', 'deposit', 'withdraw', 'redeem'))
);
--> statement-breakpoint
CREATE TABLE "paper_meta" (
	"id" integer PRIMARY KEY NOT NULL,
	"epoch" bigint NOT NULL,
	CONSTRAINT "paper_meta_singleton_ck" CHECK ("paper_meta"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "paper_orders" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigint NOT NULL,
	"address" text NOT NULL,
	"api_key" text NOT NULL,
	"token_id" text NOT NULL,
	"side" text NOT NULL,
	"price_micros" bigint NOT NULL,
	"original_size" bigint NOT NULL,
	"size_matched" bigint DEFAULT 0 NOT NULL,
	"maker_amount" bigint NOT NULL,
	"taker_amount" bigint NOT NULL,
	"type" text NOT NULL,
	"expiration" bigint DEFAULT 0 NOT NULL,
	"post_only" boolean DEFAULT false NOT NULL,
	"status" text NOT NULL,
	"queue_ahead" bigint DEFAULT 0 NOT NULL,
	"t_match" timestamp (6) with time zone,
	"delayed_until" timestamp (6) with time zone,
	"created_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "paper_orders_side_ck" CHECK ("paper_orders"."side" in ('BUY', 'SELL')),
	CONSTRAINT "paper_orders_type_ck" CHECK ("paper_orders"."type" in ('GTC', 'GTD', 'FOK', 'FAK')),
	CONSTRAINT "paper_orders_status_ck" CHECK ("paper_orders"."status" in ('LIVE', 'DELAYED', 'MATCHED', 'CANCELED', 'CANCELED_MARKET_RESOLVED')),
	CONSTRAINT "paper_orders_money_ck" CHECK ("paper_orders"."price_micros" between 0 and 1000000 and "paper_orders"."original_size" >= 0 and "paper_orders"."size_matched" >= 0 and "paper_orders"."maker_amount" >= 0 and "paper_orders"."taker_amount" >= 0 and "paper_orders"."queue_ahead" >= 0)
);
--> statement-breakpoint
CREATE TABLE "paper_positions" (
	"address" text NOT NULL,
	"token_id" text NOT NULL,
	"condition_id" text NOT NULL,
	"outcome" text NOT NULL,
	"outcome_index" smallint NOT NULL,
	"neg_risk" boolean DEFAULT false NOT NULL,
	"slug" text,
	"end_date" timestamp (6) with time zone,
	"size_micros" bigint DEFAULT 0 NOT NULL,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "paper_positions_pk" PRIMARY KEY("address","token_id"),
	CONSTRAINT "paper_positions_money_ck" CHECK ("paper_positions"."size_micros" >= 0 and "paper_positions"."cost_micros" >= 0)
);
--> statement-breakpoint
CREATE TABLE "paper_resolutions" (
	"condition_id" text PRIMARY KEY NOT NULL,
	"payouts" jsonb NOT NULL,
	"token_ids" text[] NOT NULL,
	"resolved_at" timestamp (6) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "paper_trades" (
	"id" text PRIMARY KEY NOT NULL,
	"taker_order_id" text NOT NULL,
	"address" text NOT NULL,
	"token_id" text NOT NULL,
	"side" text NOT NULL,
	"price" text NOT NULL,
	"size" bigint NOT NULL,
	"fee_micros" bigint DEFAULT 0 NOT NULL,
	"cash_delta_micros" bigint NOT NULL,
	"trader_side" text NOT NULL,
	"status" text NOT NULL,
	"match_time" timestamp (6) with time zone NOT NULL,
	"confirmed_at" timestamp (6) with time zone,
	"maker_orders" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"condition_id" text,
	"transaction_hash" text,
	CONSTRAINT "paper_trades_side_ck" CHECK ("paper_trades"."side" in ('BUY', 'SELL')),
	CONSTRAINT "paper_trades_trader_side_ck" CHECK ("paper_trades"."trader_side" in ('TAKER', 'MAKER')),
	CONSTRAINT "paper_trades_status_ck" CHECK ("paper_trades"."status" in ('MATCHED', 'MINED', 'CONFIRMED', 'RETRYING', 'FAILED')),
	CONSTRAINT "paper_trades_money_ck" CHECK ("paper_trades"."size" >= 0 and "paper_trades"."fee_micros" >= 0)
);
--> statement-breakpoint
CREATE TABLE "paper_wallets" (
	"address" text PRIMARY KEY NOT NULL,
	"account_id" uuid,
	"cash_micros" bigint DEFAULT 0 NOT NULL,
	"pending_micros" bigint DEFAULT 0 NOT NULL,
	"deposited_micros" bigint DEFAULT 0 NOT NULL,
	"withdrawn_micros" bigint DEFAULT 0 NOT NULL,
	"last_heartbeat_at" timestamp (6) with time zone,
	"closed_at" timestamp (6) with time zone,
	"created_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "paper_wallets_account_uq" UNIQUE("account_id"),
	CONSTRAINT "paper_wallets_money_ck" CHECK ("paper_wallets"."cash_micros" >= 0 and "paper_wallets"."deposited_micros" >= 0 and "paper_wallets"."withdrawn_micros" >= 0)
);
--> statement-breakpoint
ALTER TABLE "bots" DROP CONSTRAINT "bots_mode_ck";--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "kind" text DEFAULT 'live' NOT NULL;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "promoted_from" uuid;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "taker_delay_mode" text;--> statement-breakpoint
ALTER TABLE "paper_claims" ADD CONSTRAINT "paper_claims_address_paper_wallets_address_fk" FOREIGN KEY ("address") REFERENCES "public"."paper_wallets"("address") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paper_ledger" ADD CONSTRAINT "paper_ledger_address_paper_wallets_address_fk" FOREIGN KEY ("address") REFERENCES "public"."paper_wallets"("address") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paper_orders" ADD CONSTRAINT "paper_orders_address_paper_wallets_address_fk" FOREIGN KEY ("address") REFERENCES "public"."paper_wallets"("address") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paper_positions" ADD CONSTRAINT "paper_positions_address_paper_wallets_address_fk" FOREIGN KEY ("address") REFERENCES "public"."paper_wallets"("address") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paper_trades" ADD CONSTRAINT "paper_trades_address_paper_wallets_address_fk" FOREIGN KEY ("address") REFERENCES "public"."paper_wallets"("address") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paper_wallets" ADD CONSTRAINT "paper_wallets_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "paper_ledger_address_ts_idx" ON "paper_ledger" USING btree ("address","ts");--> statement-breakpoint
CREATE INDEX "paper_orders_address_status_idx" ON "paper_orders" USING btree ("address","status");--> statement-breakpoint
CREATE INDEX "paper_orders_token_status_idx" ON "paper_orders" USING btree ("token_id","status");--> statement-breakpoint
CREATE INDEX "paper_trades_address_match_time_idx" ON "paper_trades" USING btree ("address","match_time");--> statement-breakpoint
CREATE INDEX "paper_trades_unsettled_idx" ON "paper_trades" USING btree ("address") WHERE "paper_trades"."status" in ('MATCHED', 'MINED');--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_promoted_from_bots_id_fk" FOREIGN KEY ("promoted_from") REFERENCES "public"."bots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_kind_ck" CHECK ("accounts"."kind" in ('live', 'paper'));--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_mode_ck" CHECK ("bots"."mode" in ('live', 'paper'));--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_taker_delay_mode_ck" CHECK ("markets"."taker_delay_mode" is null or "markets"."taker_delay_mode" in ('sync', 'async'));--> statement-breakpoint
-- Fencing row the paper worker bumps on start.
INSERT INTO "paper_meta" ("id", "epoch") VALUES (1, 0) ON CONFLICT DO NOTHING;