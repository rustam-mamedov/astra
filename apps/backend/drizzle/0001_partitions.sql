-- Custom migration: pg_trgm, partitioned tables, partition maintenance functions,
-- initial partitions and the singleton rows. Partitions are UTC-aligned: daily `<table>_pYYYYMMDD`,
-- monthly `<table>_pYYYYMM`. No DEFAULT partitions: a write outside the maintained window must fail loudly.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE TABLE "equity_points" (
	"bot_id" uuid NOT NULL,
	"ts" timestamp (6) with time zone NOT NULL,
	"equity_micros" bigint NOT NULL,
	"capital_micros" bigint NOT NULL,
	"resolution" text NOT NULL,
	CONSTRAINT "equity_points_pk" PRIMARY KEY ("bot_id", "ts"),
	CONSTRAINT "equity_points_resolution_ck" CHECK ("resolution" in ('5s', '1m', '15m'))
) PARTITION BY RANGE ("ts");
--> statement-breakpoint
CREATE INDEX "equity_points_ts_idx" ON "equity_points" USING btree ("ts");
--> statement-breakpoint
CREATE TABLE "bot_logs" (
	"id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"ts" timestamp (6) with time zone NOT NULL,
	"level" text NOT NULL,
	"category" text NOT NULL,
	"message" text NOT NULL,
	"context" jsonb,
	"event" text,
	CONSTRAINT "bot_logs_pk" PRIMARY KEY ("id", "ts"),
	CONSTRAINT "bot_logs_level_ck" CHECK ("level" in ('DEBUG', 'INFO', 'WARN', 'ERROR')),
	CONSTRAINT "bot_logs_category_ck" CHECK ("category" in ('SYSTEM', 'STRATEGY', 'ORDER', 'TRADE', 'RISK', 'BALANCE', 'CONFIG', 'MARKET')),
	CONSTRAINT "bot_logs_event_ck" CHECK ("event" is null or "event" in ('started', 'resumed', 'restart_resumed', 'paused', 'stopped', 'stop_loss', 'top_up', 'withdraw', 'config', 'error'))
) PARTITION BY RANGE ("ts");
--> statement-breakpoint
CREATE INDEX "bot_logs_bot_ts_idx" ON "bot_logs" USING btree ("bot_id", "ts" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "bot_logs_event_ts_idx" ON "bot_logs" USING btree ("event", "ts") WHERE "event" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "bot_logs_debug_ts_idx" ON "bot_logs" USING btree ("ts") WHERE "level" = 'DEBUG';
--> statement-breakpoint
CREATE INDEX "bot_logs_message_trgm_idx" ON "bot_logs" USING gin ("message" gin_trgm_ops);
--> statement-breakpoint
CREATE TABLE "activity" (
	"id" uuid NOT NULL,
	"ts" timestamp (6) with time zone NOT NULL,
	"bot_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"message" text NOT NULL,
	CONSTRAINT "activity_pk" PRIMARY KEY ("id", "ts"),
	CONSTRAINT "activity_kind_ck" CHECK ("kind" in ('system', 'trade', 'risk', 'config', 'balance', 'ledger', 'error'))
) PARTITION BY RANGE ("ts");
--> statement-breakpoint
CREATE INDEX "activity_ts_idx" ON "activity" USING btree ("ts" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "activity_bot_ts_idx" ON "activity" USING btree ("bot_id", "ts" DESC);
--> statement-breakpoint
-- Creates the missing partitions of `tbl` covering [from_ts, to_ts). `step` is 'day' or 'month'.
-- Returns the number of partitions created. Idempotent; safe to call concurrently with inserts.
CREATE OR REPLACE FUNCTION astra_ensure_partitions(tbl text, from_ts timestamptz, to_ts timestamptz, step text)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
	cur timestamp;
	nxt timestamp;
	part text;
	created integer := 0;
BEGIN
	IF step NOT IN ('day', 'month') THEN
		RAISE EXCEPTION 'astra_ensure_partitions: unsupported step %', step;
	END IF;
	cur := date_trunc(step, from_ts AT TIME ZONE 'UTC');
	WHILE cur < (to_ts AT TIME ZONE 'UTC') LOOP
		nxt := cur + ('1 ' || step)::interval;
		part := tbl || '_p' || to_char(cur, CASE step WHEN 'day' THEN 'YYYYMMDD' ELSE 'YYYYMM' END);
		IF to_regclass(quote_ident(part)) IS NULL THEN
			EXECUTE format(
				'CREATE TABLE IF NOT EXISTS %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
				part, tbl, cur AT TIME ZONE 'UTC', nxt AT TIME ZONE 'UTC'
			);
			created := created + 1;
		END IF;
		cur := nxt;
	END LOOP;
	RETURN created;
END;
$$;
--> statement-breakpoint
-- Drops the partitions of `tbl` whose whole range ends at or before `before_ts` (retention by dropping
-- partitions). Returns the number of dropped partitions.
CREATE OR REPLACE FUNCTION astra_drop_partitions_before(tbl text, before_ts timestamptz)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
	r record;
	suffix text;
	upper_ts timestamptz;
	dropped integer := 0;
BEGIN
	FOR r IN
		SELECT c.relname
		FROM pg_inherits i
		JOIN pg_class c ON c.oid = i.inhrelid
		JOIN pg_class p ON p.oid = i.inhparent
		WHERE p.relname = tbl
	LOOP
		suffix := substring(r.relname FROM '_p([0-9]+)$');
		IF suffix IS NULL THEN
			CONTINUE;
		ELSIF length(suffix) = 8 THEN
			upper_ts := (to_date(suffix, 'YYYYMMDD') + 1)::timestamp AT TIME ZONE 'UTC';
		ELSIF length(suffix) = 6 THEN
			upper_ts := (to_date(suffix || '01', 'YYYYMMDD') + interval '1 month')::timestamp AT TIME ZONE 'UTC';
		ELSE
			CONTINUE;
		END IF;
		IF upper_ts <= before_ts THEN
			EXECUTE format('DROP TABLE IF EXISTS %I', r.relname);
			dropped := dropped + 1;
		END IF;
	END LOOP;
	RETURN dropped;
END;
$$;
--> statement-breakpoint
SELECT astra_ensure_partitions('bot_logs', now() - interval '1 day', now() + interval '8 days', 'day');
--> statement-breakpoint
SELECT astra_ensure_partitions('equity_points', now(), now() + interval '2 months', 'month');
--> statement-breakpoint
SELECT astra_ensure_partitions('activity', now(), now() + interval '2 months', 'month');
--> statement-breakpoint
INSERT INTO "system_state" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
INSERT INTO "settings" ("id", "default_risk", "timezone")
VALUES (
	1,
	'{"stopLoss":{"type":"percent","value":"20","action":"stop_close"},"maxOrderUsd":"25","maxOpenPositions":5,"maxExposurePerMarket":{"type":"percent","value":"30"}}'::jsonb,
	'UTC'
)
ON CONFLICT ("id") DO NOTHING;
