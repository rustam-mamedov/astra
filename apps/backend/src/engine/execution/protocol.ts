import { VenueError, type VenueErrorKind, type VenueErrorReason } from "../../venues/errors.js";
import type { RateLimitInfo } from "../../venues/transport.js";
import type { Hex, SubmitResult } from "../../venues/types.js";
import type {
  CancelOutcome,
  ExecTimings,
  ExecutionAccountKeys,
  SignedMsg,
  SubmitIntent,
  SubmitOutcome,
} from "../ports.js";

/**
 * Messages between the engine thread and the execution workers. Everything crosses `postMessage` by structured clone: bigint survives, `Error` subclasses do not (they arrive as plain
 * `Error` without their fields), so `VenueError` travels as `WireError` and is rebuilt on the engine side.
 *
 * Keys and L2 credentials cross only in `setAccount` (main → worker) and are never echoed back.
 */

export interface WireError {
  kind: VenueErrorKind;
  message: string;
  httpStatus: number | null;
  retryAfterMs: number | null;
  reason: VenueErrorReason | null;
  body?: unknown;
}

export type WireSubmitResult = Omit<SubmitResult, "error"> & { error: WireError | null };

export type WireOutcome =
  | { clientOrderId: string; ok: true; result: WireSubmitResult }
  | { clientOrderId: string; ok: false; error: WireError; lost: boolean };

export type WireCancelOutcome = Omit<CancelOutcome, "error"> & { error: WireError | null };

/** Static worker configuration (`workerData`). No secrets. */
export interface WorkerConfig {
  index: number;
  /** Pool size: worker `n` also sweeps the orphan journal dirs `worker-m` with `m ≥ workers`, `m % workers = n`. */
  workers: number;
  clobUrl: string;
  journalRoot: string;
  /** A paper worker (paper accounts only): the live origin is neither warmed nor kept alive. */
  paperOnly?: boolean;
  builder: Hex | null;
  chainId?: number;
  connections?: number;
  allowH2?: boolean;
  keepAliveMs?: number;
  prepareTtlMs?: number;
  rotateLines?: number;
  rotateAgeMs?: number;
  /** Janitor enabled (the engine injected an ack check). */
  janitor: boolean;
  janitorIntervalMs?: number;
  /** `HotLoop` window after a request (`EXECUTION_SPIN_MS`); 0 = off. */
  spinMs?: number;
}

export type MainToWorker =
  | { t: "setAccount"; keys: ExecutionAccountKeys }
  | { t: "removeAccount"; accountId: string }
  | { t: "submit"; id: number; intents: SubmitIntent[] }
  | { t: "cancel"; id: number; accountId: string; orderIds: string[] }
  | { t: "resend"; id: number; accountId: string; botId: string; clientOrderId: string }
  | { t: "prepare"; id: number; handle: string; intent: SubmitIntent }
  | { t: "submitPrepared"; id: number; handle: string; intent: SubmitIntent }
  | { t: "ack"; reqId: number; acked: string[] }
  | { t: "close" };

export type WorkerToMain =
  | { t: "ready" }
  | { t: "signed"; id: number; msgs: SignedMsg[] }
  | { t: "result"; id: number; outcomes: WireOutcome[]; timings: ExecTimings; rateLimit: RateLimitInfo | null }
  | { t: "cancelResult"; id: number; outcome: WireCancelOutcome }
  | { t: "prepared"; id: number; handle: string; msg: SignedMsg }
  | { t: "prepareError"; id: number; handle: string; message: string }
  | { t: "ackCheck"; reqId: number; hashes: string[] }
  | { t: "log"; level: "info" | "warn" | "error"; msg: string; ctx?: Record<string, unknown> }
  | { t: "closed" };

export function toWireError(e: VenueError): WireError {
  return {
    kind: e.kind,
    message: e.message,
    httpStatus: e.httpStatus,
    retryAfterMs: e.retryAfterMs,
    reason: e.reason,
    body: e.body,
  };
}

function fromWireError(w: WireError): VenueError {
  return new VenueError(w.kind, w.message, w.httpStatus, w.retryAfterMs, w.reason, w.body);
}

export function toWireOutcomes(outcomes: readonly SubmitOutcome[]): WireOutcome[] {
  return outcomes.map((o) =>
    o.ok
      ? {
          clientOrderId: o.clientOrderId,
          ok: true,
          result: { ...o.result, error: o.result.error ? toWireError(o.result.error) : null },
        }
      : { clientOrderId: o.clientOrderId, ok: false, error: toWireError(o.error), lost: o.lost },
  );
}

export function fromWireOutcomes(outcomes: readonly WireOutcome[]): SubmitOutcome[] {
  return outcomes.map((o) =>
    o.ok
      ? {
          clientOrderId: o.clientOrderId,
          ok: true,
          result: { ...o.result, error: o.result.error ? fromWireError(o.result.error) : null },
        }
      : { clientOrderId: o.clientOrderId, ok: false, error: fromWireError(o.error), lost: o.lost },
  );
}

export function toWireCancel(o: CancelOutcome): WireCancelOutcome {
  return { ...o, error: o.error ? toWireError(o.error) : null };
}

export function fromWireCancel(o: WireCancelOutcome): CancelOutcome {
  return { ...o, error: o.error ? fromWireError(o.error) : null };
}
