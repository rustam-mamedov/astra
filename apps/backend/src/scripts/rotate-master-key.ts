import { loadOrExit } from "../config/fatal.js";
import { loadRotateConfig } from "../config/load.js";
import { EnvKeyProvider, SecretBox } from "../crypto/envelope.js";
import { rewrapAllSecrets } from "../crypto/rewrap.js";
import { createDb } from "../db/client.js";
import { createLogger } from "../observability/logger.js";

/**
 * Master key rotation. Stop the engine first: unlike the other maintenance scripts, this one does not hold the engine
 * lock, and a running engine could store new credentials under the old key meanwhile.
 *   ASTRA_MASTER_KEY_FILE=<new key file> ASTRA_MASTER_KEY_PREVIOUS_FILE=<old key file> node dist/scripts/rotate-master-key.js
 * Rewraps every account's data key under the new key; exits 1 when a record opens with none of the keys. Safe to run
 * again after an interruption: a record already under the new key is skipped.
 * Only key ids are logged.
 */
const config = loadOrExit(() => loadRotateConfig(), "rotate-master-key");
const log = createLogger(config.LOG_LEVEL, "rotate-master-key");
const box = new SecretBox(new EnvKeyProvider(config.ASTRA_MASTER_KEY, config.ASTRA_MASTER_KEY_PREVIOUS));
const h = createDb({ ...config, DATABASE_POOL_MAX: 2, applicationName: "astra-rotate-master-key" });
try {
  const r = await rewrapAllSecrets(h.db, box);
  log.info(
    { currentKeyId: box.currentKeyId, rewrapped: r.rewrapped, alreadyCurrent: r.current, failed: r.failed },
    "master key rotation finished",
  );
  await h.close();
  process.exit(r.failed.length > 0 ? 1 : 0);
} catch (err) {
  log.fatal({ err: err instanceof Error ? err.message : String(err) }, "master key rotation failed");
  await h.close().catch(() => {});
  process.exit(1);
}
