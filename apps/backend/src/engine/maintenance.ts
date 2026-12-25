import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { EngineLock, type LockRedis } from "../bus/engine-lock.js";
import { LOCK_TTL_MS } from "../bus/keys.js";
import type { Db } from "../db/client.js";
import { positions } from "../db/schema.js";

/**
 * Maintenance with the engine stopped. The scripts hold the engine's own single-instance lock
 * (`astra:engine:lock`) for the whole run: a running engine makes them fail at once, and an engine started
 * meanwhile waits for the lock and does not load state the script is still changing.
 */
export async function withEngineStopped<T>(
  redis: LockRedis,
  fn: (guard: () => void) => Promise<T>,
  // Longer than the lock's TTL: the key of an engine killed after its grace period expires first.
  acquireTimeoutMs = LOCK_TTL_MS + 2_000,
): Promise<T> {
  let lost = false;
  const lock = new EngineLock(redis, `maintenance-${randomUUID()}`, {
    acquireTimeoutMs,
    onLost: () => {
      lost = true;
    },
  });
  try {
    await lock.acquire();
  } catch {
    throw new Error("The engine is running (astra:engine:lock is held): stop it first");
  }
  // `guard` lets the run stop between steps as soon as the lock is lost, not only at the end.
  const guard = () => {
    if (lost) throw new Error("The engine lock was taken over during the run: check the engine before starting it");
  };
  try {
    const out = await fn(guard);
    guard();
    return out;
  } finally {
    await lock.release();
  }
}

export interface RetryRedeemResult {
  /** Positions `resolved` with `redeem_status = 'failed'` (of the account, if given). */
  ids: string[];
  /** How many were set back to `pending` (0 in a dry run). */
  reset: number;
}

/**
 * `scripts/retry-redeem.ts`: failed redemptions back to `pending`. At its next start the
 * engine redeems `pending` positions at once — after the venue confirms the balance is redeemable — instead of
 * waiting `REDEEM_FAILED_RETRY_MS` after the start for each `failed` one.
 */
export async function resetFailedRedeems(
  db: Db,
  opts: { apply: boolean; accountId?: string },
): Promise<RetryRedeemResult> {
  const where = and(
    eq(positions.status, "resolved"),
    eq(positions.redeemStatus, "failed"),
    opts.accountId ? eq(positions.accountId, opts.accountId) : undefined,
  );
  const ids = (await db.select({ id: positions.id }).from(positions).where(where)).map((r) => r.id);
  if (!opts.apply || ids.length === 0) return { ids, reset: 0 };
  const done = await db
    .update(positions)
    .set({ redeemStatus: "pending", updatedAt: sql`now()` })
    .where(and(where, inArray(positions.id, ids)))
    .returning({ id: positions.id });
  return { ids, reset: done.length };
}
