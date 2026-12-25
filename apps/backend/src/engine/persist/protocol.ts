/**
 * Messages between the engine thread (`Persister`, `writer.ts`) and the io worker (`io-worker.ts`). Records cross the
 * thread boundary by structured clone, so bigint and Date survive.
 */
import type { PersistRecord, PersistRecordKind } from "../ports.js";
import type { PendingHalt } from "./deadletter.js";

export interface IoWorkerData {
  databaseUrl: string;
  databasePassword?: string | undefined;
  /** `${JOURNAL_DIR}`: `deadletter.ndjson` and `pending_halts.json` live here. */
  journalDir: string;
  /** Per-transaction `statement_timeout`; a hung statement becomes a transient error. */
  statementTimeoutMs: number;
  /** Transient-error backoff: `min(max, base · 2^attempt)`. */
  retryBaseMs: number;
  retryMaxMs: number;
  /** Tests only: the worker exits right after committing its n-th batch, before the ack (crash → resend). */
  exitAfterCommit?: number | undefined;
}

export interface DeadRecord {
  /** Index in `BatchMsg.records`. */
  index: number;
  kind: PersistRecordKind;
  error: PersistErrorInfo;
}

export interface PersistErrorInfo {
  /** SQLSTATE, a postgres.js / Node error code, or `RECORD` for a record the worker refused before SQL. */
  code: string;
  message: string;
  constraint?: string | undefined;
  detail?: string | undefined;
}

/** engine → worker */
export type ToWorker =
  | { type: "batch"; id: number; records: PersistRecord[]; groups: (string[] | null)[] }
  | { type: "clearHalts"; req: number; halts: Pick<PendingHalt, "botId" | "ts">[] }
  | { type: "close" };

/** worker → engine */
export type FromWorker =
  | {
      type: "ack";
      id: number;
      dead: DeadRecord[];
      /** Bots whose risk-reducing status was dead-lettered and written to `pending_halts.json`. */
      halted: string[];
      /** `false` when the dead-letter file could not be written: the writer logs the records in full instead. */
      deadletterWritten: boolean;
      /** Worker time from receiving the batch to its commit, retries included. */
      ms: number;
      attempts: number;
    }
  | { type: "done"; req: number; error?: string }
  | {
      type: "log";
      level: "info" | "warn" | "error";
      msg: string;
      fields?: Record<string, unknown>;
    };
