import { sql } from "drizzle-orm";
import type { Db } from "./client.js";

export type PartitionStep = "day" | "month";

const PARTITION_PLAN: { table: "bot_logs" | "equity_points" | "activity"; step: PartitionStep }[] = [
  { table: "bot_logs", step: "day" },
  { table: "equity_points", step: "month" },
  { table: "activity", step: "month" },
];

/** Creates missing partitions: logs 7 days ahead (+1 spare), monthly tables 2 months ahead. */
export async function ensurePartitions(db: Db, now: Date = new Date()): Promise<number> {
  let created = 0;
  for (const { table, step } of PARTITION_PLAN) {
    const from = new Date(now.getTime() - 86_400_000);
    const to = step === "day" ? new Date(now.getTime() + 8 * 86_400_000) : addMonths(now, 2);
    const rows = await db.execute<{ n: number }>(
      sql`select astra_ensure_partitions(${table}, ${from.toISOString()}::timestamptz, ${to.toISOString()}::timestamptz, ${step}) as n`,
    );
    created += Number(rows[0]?.n ?? 0);
  }
  return created;
}

/** Drops whole partitions older than the retention window. */
export async function dropPartitionsBefore(db: Db, table: string, before: Date): Promise<number> {
  const rows = await db.execute<{ n: number }>(
    sql`select astra_drop_partitions_before(${table}, ${before.toISOString()}::timestamptz) as n`,
  );
  return Number(rows[0]?.n ?? 0);
}

function addMonths(d: Date, n: number): Date {
  const r = new Date(d);
  r.setUTCMonth(r.getUTCMonth() + n);
  return r;
}
