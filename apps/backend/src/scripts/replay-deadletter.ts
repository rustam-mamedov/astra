import { createRedis, quitAll } from "../bus/redis.js";
import { loadOrExit } from "../config/fatal.js";
import { loadMaintenanceConfig } from "../config/load.js";
import { createDb } from "../db/client.js";
import { withEngineStopped } from "../engine/maintenance.js";
import { replayDeadletter } from "../engine/persist/replay.js";
import { createLogger } from "../observability/logger.js";

/**
 * Dead-letter replay. Run with the engine stopped, after the cause of the refusals is fixed:
 *   node dist/scripts/replay-deadletter.js [--apply] [--bot-updates] [--command-records]
 * Without `--apply` it only reports what would be applied. One line per record: line, kind, id, outcome, reason —
 * never the record's values. Exits 1 when a record is refused again or a line is unreadable.
 */
const args = new Set(process.argv.slice(2));
for (const a of args) {
  if (a !== "--apply" && a !== "--bot-updates" && a !== "--command-records") {
    process.stderr.write(
      `unknown argument ${a}; usage: replay-deadletter [--apply] [--bot-updates] [--command-records]\n`,
    );
    process.exit(64);
  }
}
const config = loadOrExit(() => loadMaintenanceConfig(), "replay-deadletter");
const log = createLogger(config.LOG_LEVEL, "replay-deadletter");
const redis = createRedis(config, "replay-deadletter");
redis.on("error", () => {}); // reported by the ping below
const h = createDb({ ...config, DATABASE_POOL_MAX: 2, applicationName: "astra-replay-deadletter" });
let code: number;
try {
  const opts = {
    apply: args.has("--apply"),
    botUpdates: args.has("--bot-updates"),
    commandRecords: args.has("--command-records"),
  };
  await redis.ping(); // an unreachable Redis is its own error, not "the engine is running"
  const results = await withEngineStopped(redis, (guard) =>
    replayDeadletter(h.db, config.JOURNAL_DIR, { ...opts, guard }),
  );
  for (const r of results) log.info(r, "dead-letter record");
  const count = (o: string) => results.filter((r) => r.outcome === o).length;
  const failed = count("failed") + count("unreadable");
  log.info(
    {
      apply: opts.apply,
      records: results.length,
      applied: count("applied"),
      wouldApply: count("would-apply"),
      skipped: count("skipped"),
      failed,
    },
    "dead-letter replay finished",
  );
  code = failed > 0 ? 1 : 0;
} catch (err) {
  log.fatal({ err: err instanceof Error ? err.message : String(err) }, "dead-letter replay failed");
  code = 1;
}
await h.close().catch(() => {});
await quitAll(redis);
process.exit(code);
