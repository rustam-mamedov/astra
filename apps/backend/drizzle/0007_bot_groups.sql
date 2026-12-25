-- Bot groups: additive only (the previous release never reads these tables); written by the api only.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "bot_group_members" (
	"bot_id" uuid PRIMARY KEY NOT NULL,
	"group_id" uuid NOT NULL,
	"created_at" timestamp (6) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bot_groups" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_groups_name_ck" CHECK (char_length("bot_groups"."name") between 1 and 32 and "bot_groups"."name" = btrim("bot_groups"."name"))
);
--> statement-breakpoint
ALTER TABLE "bot_group_members" ADD CONSTRAINT "bot_group_members_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_group_members" ADD CONSTRAINT "bot_group_members_group_id_bot_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."bot_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_group_members_group_idx" ON "bot_group_members" USING btree ("group_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bot_groups_name_uq" ON "bot_groups" USING btree (lower("name"));