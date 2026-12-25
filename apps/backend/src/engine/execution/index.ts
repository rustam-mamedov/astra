import type { EngineConfig } from "../../config/env.js";
import type { Hex } from "../../venues/types.js";
import type { ExecutionPool } from "../ports.js";
import { InlineExecutionPool } from "./inline.js";
import type { AckCheck } from "./journal.js";
import {
  executionSpinMs,
  executionWorkers,
  WorkerExecutionPool,
  type ExecLogger,
  type WorkerPoolOptions,
} from "./pool.js";

/**
 * Execution entry point: `EXECUTION_MODE=workers` → `WorkerExecutionPool` with
 * `EXECUTION_WORKERS` threads, `inline` → `InlineExecutionPool` on the engine thread.
 */

export type ExecutionEnv = Pick<
  EngineConfig,
  | "EXECUTION_MODE"
  | "EXECUTION_WORKERS"
  | "EXECUTION_SPIN_MS"
  | "EXECUTION_CONNECTIONS"
  | "POLYMARKET_CLOB_URL"
  | "JOURNAL_DIR"
  | "BUILDER_CODE"
>;

export interface ExecutionDeps {
  /** Janitor ack check (`orders` rows with `exchange_order_id`); without it journal segments are kept. */
  ackCheck?: AckCheck;
  logger?: ExecLogger;
  /** The paper venue runs — its accounts get `PAPER_EXECUTION_WORKERS` workers of their own. */
  paper?: boolean;
  /** Overrides for tests and the benchmark (connections, timers, rotation). */
  overrides?: Partial<Omit<WorkerPoolOptions, "workers" | "clobUrl" | "journalRoot" | "builder">>;
}

/** One paper worker signs ≈ 1 000 orders/s, far above the paper bots' order rate. */
const PAPER_EXECUTION_WORKERS = 1;

export type StartedExecutionPool = ExecutionPool & { start(): Promise<void>; readonly healthy: boolean };

/** Builds the pool for the configured mode and waits for its warm-up (clock sync, open connections). */
export async function createExecutionPool(env: ExecutionEnv, deps: ExecutionDeps = {}): Promise<StartedExecutionPool> {
  const base = {
    spinMs: executionSpinMs(env.EXECUTION_SPIN_MS),
    connections: env.EXECUTION_CONNECTIONS,
    paperWorkers: deps.paper ? PAPER_EXECUTION_WORKERS : 0,
    ...deps.overrides,
    clobUrl: env.POLYMARKET_CLOB_URL,
    journalRoot: env.JOURNAL_DIR,
    builder: env.BUILDER_CODE === "" ? null : (env.BUILDER_CODE as Hex),
    ackCheck: deps.ackCheck,
    logger: deps.logger,
  };
  const pool: StartedExecutionPool =
    env.EXECUTION_MODE === "inline"
      ? new InlineExecutionPool(base)
      : new WorkerExecutionPool({ ...base, workers: executionWorkers(env.EXECUTION_WORKERS) });
  await pool.start();
  return pool;
}
