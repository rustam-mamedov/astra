import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";
import * as partitioned from "./schema-partitioned.js";
import * as relational from "./schema.js";
import { createSql, type DbOptions } from "./sql.js";

export type { DbOptions } from "./sql.js";

export const schema = { ...relational, ...partitioned };
export type Db = PostgresJsDatabase<typeof schema>;

export interface DbHandle {
  db: Db;
  sql: Sql;
  close(): Promise<void>;
}

/**
 * postgres.js client with `int8` parsed as `bigint`. Note: drizzle's driver makes the client
 * pass timestamps through as strings; typed drizzle queries map them to `Date` (`mode: "date"`), raw
 * `db.execute(sql...)` results contain ISO-ish strings and raw params must be ISO strings, not `Date`.
 */
export function createDb(opts: DbOptions): DbHandle {
  const client = createSql(opts);
  const db = drizzle(client, { schema });
  return { db, sql: client, close: () => client.end({ timeout: 5 }) };
}
