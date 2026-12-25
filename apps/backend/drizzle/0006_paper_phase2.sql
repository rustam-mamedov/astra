-- What the paper venue restores after a restart: additive only, like 0005 (the previous release never reads these columns).
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "paper_markets" (
	"condition_id" text PRIMARY KEY NOT NULL,
	"market" jsonb NOT NULL,
	"updated_at" timestamp (6) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "paper_orders" ADD COLUMN "condition_id" text;--> statement-breakpoint
ALTER TABLE "paper_orders" ADD COLUMN "associate_trades" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "paper_resolutions" ADD COLUMN "voided" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "paper_trades" ADD COLUMN "state" jsonb;