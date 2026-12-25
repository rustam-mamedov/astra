import postgres, { type Sql } from "postgres";
import { withPassword } from "../config/load.js";

export interface DbOptions {
  DATABASE_URL: string;
  DATABASE_PASSWORD?: string | undefined;
  DATABASE_POOL_MAX?: number;
  applicationName?: string;
}

/** Date / time types (timestamptz, date, time, timestamp, their arrays, interval) and json / jsonb: passed through as text. */
const TRANSPARENT_PARSED = [1184, 1082, 1083, 1114, 1182, 1185, 1115, 1231];
const TRANSPARENT_SERIALIZED = [...TRANSPARENT_PARSED, 114, 3802];

/**
 * The postgres.js client of `createDb` (`int8` → `bigint`), usable without drizzle: for a thread that only runs raw
 * SQL (the paper worker: drizzle and the schema are most of its start-up import time). It already has
 * the wire formats drizzle's driver sets on the client it wraps (the same types passed through as text), so raw
 * queries behave the same with or without drizzle.
 */
export function createSql(opts: DbOptions): Sql {
  const client = postgres(withPassword(opts.DATABASE_URL, opts.DATABASE_PASSWORD), {
    max: opts.DATABASE_POOL_MAX ?? 10,
    types: { bigint: postgres.BigInt },
    connection: { application_name: opts.applicationName ?? "astra" },
    onnotice: () => {},
    idle_timeout: 60,
    connect_timeout: 10,
  });
  const same = (v: unknown) => v;
  for (const t of TRANSPARENT_PARSED) client.options.parsers[t] = same;
  for (const t of TRANSPARENT_SERIALIZED) client.options.serializers[t] = same;
  return client;
}
