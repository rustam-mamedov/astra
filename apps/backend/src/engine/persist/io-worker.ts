/**
 * Io worker thread of the persister: SQL building and batch writes happen here, off the engine thread, on the
 * worker's own postgres.js pool. Batches are processed one at a time, in arrival order; each is ONE transaction:
 * - transient error → the whole batch is retried with exponential backoff, forever (critical data is never
 *   dropped; the engine's critical backlog grows and the risk gate refuses BUYs above 100k);
 * - row outside every partition → partitions near `now` are created once, then the batch is retried;
 * - deterministic error → the batch is bisected inside one transaction with savepoints: good records commit
 *   together, each bad one goes to `deadletter.ndjson` (risk-reducing bot statuses also to
 *   `pending_halts.json`) and is reported in the ack.
 * All writes are idempotent (upserts / `ON CONFLICT`), so a batch re-sent after a worker crash is harmless.
 */
import { performance } from "node:perf_hooks";
import { parentPort, workerData } from "node:worker_threads";
import { sql } from "drizzle-orm";
import { sleep } from "../../common/sleep.js";
import { createDb } from "../../db/client.js";
import { ensurePartitions } from "../../db/partitions.js";
import {
  applyPrepared,
  classifyError,
  ensurePartitionsFor,
  errorInfo,
  prepare,
  type Exec,
  type Prepared,
} from "./apply.js";
import { appendDeadletter, haltOf, updatePendingHalts, type DeadletterLine, type PendingHalt } from "./deadletter.js";
import type { DeadRecord, FromWorker, IoWorkerData, PersistErrorInfo, ToWorker } from "./protocol.js";

if (!parentPort) throw new Error("io-worker must run in a worker thread");
const port = parentPort;
const cfg = workerData as IoWorkerData;

const h = createDb({
  DATABASE_URL: cfg.databaseUrl,
  DATABASE_PASSWORD: cfg.databasePassword,
  DATABASE_POOL_MAX: 2,
  applicationName: "astra-persister",
});
const db = h.db as unknown as Exec;

const post = (m: FromWorker) => port.postMessage(m);
const log = (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) =>
  post({ type: "log", level, msg, ...(fields ? { fields } : {}) });

let committed = 0;
let chain: Promise<void> = Promise.resolve();

// Same maintenance as the api's hourly job: the engine may run while the api is down.
ensurePartitions(h.db).catch(() => {});

port.on("message", (m: ToWorker) => {
  // The writer closes after its flush finished or timed out: a batch still retrying (database down) is already
  // given up and must not hold the shutdown.
  if (m.type === "close") setTimeout(() => process.exit(0), 1_000).unref();
  chain = chain
    .then(() => handle(m))
    .catch((err: unknown) => log("error", "persister worker: unexpected error", { err: String(err) }));
});

async function handle(m: ToWorker): Promise<void> {
  switch (m.type) {
    case "batch":
      return processBatch(m);
    case "clearHalts":
      try {
        await updatePendingHalts(cfg.journalDir, [], m.halts);
        post({ type: "done", req: m.req });
      } catch (err) {
        post({ type: "done", req: m.req, error: String(err) });
      }
      return;
    case "close":
      await h.close().catch(() => {});
      port.close();
      return;
  }
}

async function processBatch(m: Extract<ToWorker, { type: "batch" }>): Promise<void> {
  const t0 = performance.now();
  const { ok, bad } = prepare(m.records);
  let attempts = 0;
  let partitionsEnsured = false;
  let dead: { item: Prepared; error: PersistErrorInfo }[];
  for (;;) {
    attempts++;
    try {
      dead = await commit(ok, partitionsEnsured);
      break;
    } catch (err) {
      if (classifyError(err) === "partition" && !partitionsEnsured) {
        try {
          const n = await ensurePartitionsFor(db, ok);
          log("warn", "persister: created missing partitions", { created: n, batch: m.id });
          partitionsEnsured = true;
        } catch (e) {
          // Refused for good: the next attempt dead-letters the rows. Transient: both are tried again after the pause.
          partitionsEnsured = classifyError(e) !== "transient";
        }
        if (partitionsEnsured) continue;
      }
      const wait = Math.min(cfg.retryMaxMs, cfg.retryBaseMs * 2 ** Math.min(attempts - 1, 16));
      log("warn", "persister: transient error, retrying batch", {
        batch: m.id,
        attempt: attempts,
        retryInMs: wait,
        error: errorInfo(err),
      });
      await sleep(wait);
    }
  }

  const all: DeadRecord[] = [...bad, ...dead.map((d) => ({ index: d.item.index, kind: d.item.kind, error: d.error }))];
  let deadletterWritten = true;
  const halted: string[] = [];
  if (all.length > 0) {
    const now = Date.now();
    const lines: DeadletterLine[] = all.map((d) => ({
      ts: new Date(now).toISOString(),
      batch: m.id,
      kind: d.kind,
      groups: m.groups[d.index] ?? null,
      error: d.error,
      record: m.records[d.index] as DeadletterLine["record"],
    }));
    const halts: PendingHalt[] = [];
    for (const d of all) {
      const halt = haltOf(m.records[d.index] as DeadletterLine["record"], `${d.error.code}: ${d.error.message}`, now);
      if (halt) halts.push(halt);
    }
    try {
      appendDeadletter(cfg.journalDir, lines);
    } catch (err) {
      deadletterWritten = false;
      log("error", "persister: cannot write the dead-letter file", { err: String(err) });
    }
    if (halts.length > 0) {
      try {
        await updatePendingHalts(cfg.journalDir, halts);
        halted.push(...halts.map((x) => x.botId));
      } catch (err) {
        log("error", "persister: cannot write pending_halts.json", { err: String(err) });
      }
    }
  }

  committed++;
  if (cfg.exitAfterCommit !== undefined && committed === cfg.exitAfterCommit) process.exit(1);
  post({
    type: "ack",
    id: m.id,
    dead: all,
    halted,
    deadletterWritten,
    ms: performance.now() - t0,
    attempts,
  });
}

/**
 * One transaction for the batch. A deterministic failure rolls it back and the batch is bisected in a fresh
 * transaction, each half under a savepoint: the good records still commit atomically together. A transient
 * error anywhere is thrown to the retry loop (the whole batch starts over).
 */
async function commit(
  items: Prepared[],
  partitionsEnsured: boolean,
): Promise<{ item: Prepared; error: PersistErrorInfo }[]> {
  if (items.length === 0) return [];
  const deterministic = (err: unknown) => {
    const c = classifyError(err);
    return c === "deterministic" || (c === "partition" && partitionsEnsured);
  };
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local statement_timeout = ${Math.trunc(cfg.statementTimeoutMs)}`));
      await applyPrepared(tx as unknown as Exec, items);
    });
    return [];
  } catch (err) {
    if (!deterministic(err)) throw err;
    if (items.length === 1) return [{ item: items[0] as Prepared, error: errorInfo(err) }];
  }
  const dead: { item: Prepared; error: PersistErrorInfo }[] = [];
  await db.transaction(async (tx) => {
    dead.length = 0;
    await tx.execute(sql.raw(`set local statement_timeout = ${Math.trunc(cfg.statementTimeoutMs)}`));
    const mid = items.length >>> 1;
    await isolate(tx as unknown as Exec, items.slice(0, mid), dead, deterministic);
    await isolate(tx as unknown as Exec, items.slice(mid), dead, deterministic);
  });
  return dead;
}

/** Applies `items` under a savepoint; on a deterministic error splits them until the bad records are single. */
async function isolate(
  tx: Exec,
  items: Prepared[],
  dead: { item: Prepared; error: PersistErrorInfo }[],
  deterministic: (err: unknown) => boolean,
): Promise<void> {
  if (items.length === 0) return;
  try {
    await tx.transaction((sp) => applyPrepared(sp as unknown as Exec, items));
  } catch (err) {
    if (!deterministic(err)) throw err;
    if (items.length === 1) {
      dead.push({ item: items[0] as Prepared, error: errorInfo(err) });
      return;
    }
    const mid = items.length >>> 1;
    await isolate(tx, items.slice(0, mid), dead, deterministic);
    await isolate(tx, items.slice(mid), dead, deterministic);
  }
}
