import { createRedis, quitAll } from "../bus/redis.js";
import { loadOrExit } from "../config/fatal.js";
import { loadMaintenanceConfig } from "../config/load.js";
import { createDb } from "../db/client.js";
import { resetFailedRedeems, withEngineStopped } from "../engine/maintenance.js";
import { createLogger } from "../observability/logger.js";

/**
 * Retry failed redemptions. Run with the engine stopped:
 *   node dist/scripts/retry-redeem.js [--apply] [--account <id>]
 * Sets `resolved` positions with `redeem_status = 'failed'` back to `pending`; the engine redeems them at its next
 * start. Without `--apply` it only lists them. Logs position ids and counts only.
 */
const argv = process.argv.slice(2);
let apply = false;
let accountId: string | undefined;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--apply") apply = true;
  else if (argv[i] === "--account" && /^[0-9a-f-]{36}$/i.test(argv[i + 1] ?? "")) accountId = argv[++i];
  else {
    process.stderr.write("usage: retry-redeem [--apply] [--account <uuid>]\n");
    process.exit(64);
  }
}
const config = loadOrExit(() => loadMaintenanceConfig(), "retry-redeem");
const log = createLogger(config.LOG_LEVEL, "retry-redeem");
const redis = createRedis(config, "retry-redeem");
redis.on("error", () => {}); // reported by the ping below
const h = createDb({ ...config, DATABASE_POOL_MAX: 2, applicationName: "astra-retry-redeem" });
let code: number;
try {
  await redis.ping(); // an unreachable Redis is its own error, not "the engine is running"
  const r = await withEngineStopped(redis, () =>
    resetFailedRedeems(h.db, { apply, ...(accountId ? { accountId } : {}) }),
  );
  log.info(
    { apply, accountId: accountId ?? null, failed: r.ids.length, reset: r.reset, positions: r.ids },
    "retry-redeem finished",
  );
  code = 0;
} catch (err) {
  log.fatal({ err: err instanceof Error ? err.message : String(err) }, "retry-redeem failed");
  code = 1;
}
await h.close().catch(() => {});
await quitAll(redis);
process.exit(code);
