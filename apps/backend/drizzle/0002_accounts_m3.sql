DROP INDEX "accounts_name_active_uq";--> statement-breakpoint
ALTER TABLE "accounts" ALTER COLUMN "secrets" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_wallet_active_uq" ON "accounts" USING btree (lower("wallet_address")) WHERE "accounts"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_name_active_uq" ON "accounts" USING btree (lower("name")) WHERE "accounts"."deleted_at" is null;