import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { DbHandle } from "./client.js";

/** `apps/backend/drizzle`, both from `src/db` (dev) and `dist/db` (image). */
export const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle");

/**
 * Applies pending migrations under a Postgres advisory lock, so concurrent `migrate` runs (CD retries)
 * never interleave. drizzle's migrator runs all pending migrations in one transaction. The lock holds one
 * connection and the migrator needs another: the pool must allow at least 2.
 */
export async function runMigrations(h: DbHandle, migrationsFolder = MIGRATIONS_DIR): Promise<void> {
  const reserved = await h.sql.reserve();
  try {
    await reserved`select pg_advisory_lock(hashtext('astra:migrate'))`;
    await migrate(h.db, { migrationsFolder, migrationsSchema: "drizzle", migrationsTable: "__drizzle_migrations" });
  } finally {
    await reserved`select pg_advisory_unlock(hashtext('astra:migrate'))`.catch(() => {});
    reserved.release();
  }
}
