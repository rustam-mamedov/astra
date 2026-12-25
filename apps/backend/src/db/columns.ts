import { sql, type SQL } from "drizzle-orm";
import { bigint, customType, timestamp, type AnyPgColumn } from "drizzle-orm/pg-core";

/** `bytea` as a Node `Buffer`. */
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

/** `int8` as `bigint` (money in micros, ns timestamps, counters that may exceed 2^53). */
export const int8 = (name: string) => bigint(name, { mode: "bigint" });

/** `timestamptz` as `Date`. */
export const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: "date", precision: 6 });

/** `CHECK (col IN (...))` — enums are text + CHECK. */
export function inList(col: AnyPgColumn, values: readonly string[]): SQL {
  return sql`${col} in (${sql.join(
    values.map((v) => sql.raw(`'${v.replaceAll("'", "''")}'`)),
    sql`, `,
  )})`;
}
