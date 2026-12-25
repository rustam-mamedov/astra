import { Redis, type RedisOptions } from "ioredis";

export interface RedisConnOptions {
  REDIS_URL: string;
  REDIS_PASSWORD?: string | undefined;
}

/**
 * One connection per role (commands, blocking reads, pub/sub subscriber): blocking `XREADGROUP` and
 * `SUBSCRIBE` monopolise a connection.
 */
export function createRedis(opts: RedisConnOptions, name: string, extra: RedisOptions = {}): Redis {
  return new Redis(opts.REDIS_URL, {
    connectionName: `astra:${name}`,
    ...(opts.REDIS_PASSWORD ? { password: opts.REDIS_PASSWORD } : {}),
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    retryStrategy: (times) => Math.min(times * 200, 2_000),
    ...extra,
  });
}

export async function quitAll(...conns: (Redis | undefined)[]): Promise<void> {
  await Promise.all(
    conns.map(async (c) => {
      if (!c) return;
      try {
        await c.quit();
      } catch {
        c.disconnect();
      }
    }),
  );
}
