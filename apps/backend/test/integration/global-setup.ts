import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import type { TestProject } from "vitest/node";
import { createDb } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";

declare module "vitest" {
  export interface ProvidedContext {
    databaseUrl: string;
    redisUrl: string;
  }
}

let pg: StartedPostgreSqlContainer | undefined;
let redis: StartedRedisContainer | undefined;

/** Postgres 18 + Redis 8 in throwaway containers (credentials are testcontainers' ephemeral defaults). */
export async function setup(project: TestProject): Promise<void> {
  [pg, redis] = await Promise.all([
    new PostgreSqlContainer("postgres:18").withDatabase("astra").start(),
    new RedisContainer("redis:8").start(),
  ]);
  const databaseUrl = pg.getConnectionUri();
  const h = createDb({ DATABASE_URL: databaseUrl, DATABASE_POOL_MAX: 2 });
  try {
    await runMigrations(h);
  } finally {
    await h.close();
  }
  project.provide("databaseUrl", databaseUrl);
  project.provide("redisUrl", redis.getConnectionUrl());
}

export async function teardown(): Promise<void> {
  await Promise.all([pg?.stop(), redis?.stop()]);
}
