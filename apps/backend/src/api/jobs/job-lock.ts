import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { KEYS } from "../../bus/keys.js";

const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

/**
 * Runs `fn` only if this process takes the Redis lock `astra:job:<name>` (SET NX PX); a job never runs
 * twice at once across api instances / restarts. Returns `undefined` when the lock is held elsewhere.
 */
export async function withJobLock<T>(
  redis: Redis,
  name: string,
  ttlMs: number,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  const token = randomUUID();
  const ok = await redis.set(KEYS.jobLock(name), token, "PX", ttlMs, "NX");
  if (ok !== "OK") return undefined;
  try {
    return await fn();
  } finally {
    await redis.eval(RELEASE, 1, KEYS.jobLock(name), token).catch(() => {});
  }
}
