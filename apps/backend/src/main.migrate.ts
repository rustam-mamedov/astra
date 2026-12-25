import { loadOrExit } from "./config/fatal.js";
import { loadMigrateConfig } from "./config/load.js";
import { createDb } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { createLogger } from "./observability/logger.js";

/** One-shot `migrate` container: Drizzle migrations + custom partition SQL. */
const config = loadOrExit(() => loadMigrateConfig(), "migrate");
const log = createLogger(config.LOG_LEVEL, "migrate");
const h = createDb({ ...config, DATABASE_POOL_MAX: 2, applicationName: "astra-migrate" });
try {
  await runMigrations(h);
  log.info("migrations applied");
  await h.close();
  process.exit(0);
} catch (err) {
  log.fatal({ err }, "migration failed");
  await h.close().catch(() => {});
  process.exit(1);
}
