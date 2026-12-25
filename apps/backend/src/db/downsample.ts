import { sql } from "drizzle-orm";
import type { Db } from "./client.js";

const MINUTE_MS = 60_000;
/** 5 s points older than this collapse to one per minute. */
const COLLAPSE_1M_AFTER_MS = 2 * 3_600_000;
/** 5 s / 1 m points older than this collapse to one per 15 minutes. */
const COLLAPSE_15M_AFTER_MS = 7 * 86_400_000;

export interface DownsampleResult {
  deleted1m: number;
  deleted15m: number;
}

/** `t` rounded down to a whole `stepMs` since the epoch (the bucket grid of `date_bin` from 2000-01-01 is the same). */
const floorTo = (t: number, stepMs: number) => new Date(Math.floor(t / stepMs) * stepMs);

/**
 * Equity downsampling: 5 s points older than 2 h keep the last point of each minute, points older than 7 d the
 * last of each 15 minutes; the survivors are relabelled `1m` / `15m`. The cut-offs are bucket-aligned, so a bucket is
 * collapsed once and whole. Points of ledger rows (same bot and `ts`) are never deleted. One transaction per
 * step; idempotent.
 */
export async function downsampleEquity(db: Db, now: Date = new Date()): Promise<DownsampleResult> {
  const cut1m = floorTo(now.getTime() - COLLAPSE_1M_AFTER_MS, MINUTE_MS);
  const cut15m = floorTo(now.getTime() - COLLAPSE_15M_AFTER_MS, 15 * MINUTE_MS);
  const deleted15m = await collapse(db, ["5s", "1m"], "15m", "15 minutes", cut15m);
  const deleted1m = await collapse(db, ["5s"], "1m", "1 minute", cut1m);
  return { deleted1m, deleted15m };
}

async function collapse(db: Db, from: string[], to: string, bucket: string, before: Date): Promise<number> {
  const cut = sql`${before.toISOString()}::timestamptz`;
  const resolutions = sql.join(
    from.map((r) => sql`${r}`),
    sql`, `,
  );
  return db.transaction(async (tx) => {
    const deleted = await tx.execute(sql`
      delete from equity_points e
      using (
        select bot_id, ts, row_number() over (
          partition by bot_id, date_bin(${bucket}::interval, ts, '2000-01-01'::timestamptz) order by ts desc
        ) as rn
        from equity_points
        where resolution in (${resolutions}) and ts < ${cut}
      ) r
      where e.bot_id = r.bot_id and e.ts = r.ts and r.rn > 1 and e.ts < ${cut}
        and not exists (select 1 from budget_ledger l where l.bot_id = e.bot_id and l.ts = e.ts)`);
    await tx.execute(
      sql`update equity_points set resolution = ${to} where resolution in (${resolutions}) and ts < ${cut}`,
    );
    return deleted.count;
  });
}
