import { readFileSync, writeFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { loadOrExit } from "../config/fatal.js";
import { loadMigrateConfig } from "../config/load.js";
import { createDb } from "../db/client.js";
import { bots } from "../db/schema.js";
import { compareVersions, registeredVersions } from "../strategies/registry.js";

/**
 * Regenerates `src/strategies/pinned-versions.json`: every `strategyId@strategyVersion` a
 * non-archived bot is pinned to, plus the registered versions of this build. The unit test
 * `strategies/registry.test.ts` fails when a pinned version is no longer registered, so a version directory
 * cannot be removed while a bot uses it. Run against the production database before removing a version:
 *   node --env-file-if-exists=.env --conditions=development --import @swc-node/register/esm-register \
 *     src/scripts/pin-strategy-versions.ts [--prune]
 * Without `--prune` the versions already in the file are kept (a dev database never unpins production bots).
 */
const FILE = new URL("../strategies/pinned-versions.json", import.meta.url);
const prune = process.argv.includes("--prune");

const config = loadOrExit(() => loadMigrateConfig(), "pin-strategy-versions");
const h = createDb({ ...config, DATABASE_POOL_MAX: 1, applicationName: "astra-pin-strategy-versions" });
try {
  const rows = await h.db
    .selectDistinct({ id: bots.strategyId, version: bots.strategyVersion })
    .from(bots)
    .where(eq(bots.archived, false));
  const pins = new Map<string, Set<string>>();
  const add = (id: string, version: string) => pins.set(id, (pins.get(id) ?? new Set()).add(version));
  if (!prune) {
    const current = JSON.parse(readFileSync(FILE, "utf8")) as Record<string, string[]>;
    for (const [id, versions] of Object.entries(current)) for (const v of versions) add(id, v);
  }
  for (const r of rows) add(r.id, r.version);
  for (const r of registeredVersions()) add(r.id, r.version);
  const out = Object.fromEntries(
    [...pins].sort(([a], [b]) => a.localeCompare(b)).map(([id, v]) => [id, [...v].sort(compareVersions)]),
  );
  writeFileSync(FILE, `${JSON.stringify(out, null, 2)}\n`);
  process.stdout.write(`pinned-versions.json: ${rows.length} bot pin(s), ${Object.keys(out).length} strategies\n`);
  await h.close();
} catch (err) {
  process.stderr.write(`pin-strategy-versions failed: ${err instanceof Error ? err.message : String(err)}\n`);
  await h.close().catch(() => {});
  process.exit(1);
}
