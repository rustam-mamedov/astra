/**
 * Partitioned tables. Created by the custom SQL migration (`drizzle/*_partitions.sql`),
 * NOT by drizzle-kit (it cannot express `PARTITION BY`); these definitions exist for typed queries only and
 * are excluded from `drizzle.config.ts`. No foreign keys: partitions are dropped wholesale by retention.
 */
import { jsonb, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";
import { int8, tstz } from "./columns.js";

/** Monthly partitions, PK `(bot_id, ts)`. */
export const equityPoints = pgTable(
  "equity_points",
  {
    botId: uuid("bot_id").notNull(),
    ts: tstz("ts").notNull(),
    equityMicros: int8("equity_micros").notNull(),
    capitalMicros: int8("capital_micros").notNull(),
    /** `5s` / `1m` / `15m`. */
    resolution: text("resolution").notNull(),
  },
  (t) => [primaryKey({ columns: [t.botId, t.ts] })],
);

/** Daily partitions. */
export const botLogs = pgTable(
  "bot_logs",
  {
    id: uuid("id").notNull(),
    botId: uuid("bot_id").notNull(),
    ts: tstz("ts").notNull(),
    level: text("level").notNull(),
    category: text("category").notNull(),
    message: text("message").notNull(),
    context: jsonb("context").$type<Record<string, unknown>>(),
    event: text("event"),
  },
  (t) => [primaryKey({ columns: [t.id, t.ts] })],
);

/** Monthly partitions, 90 days retention. */
export const activity = pgTable(
  "activity",
  {
    id: uuid("id").notNull(),
    ts: tstz("ts").notNull(),
    botId: uuid("bot_id").notNull(),
    kind: text("kind").notNull(),
    message: text("message").notNull(),
  },
  (t) => [primaryKey({ columns: [t.id, t.ts] })],
);
