import { parentPort, workerData } from "node:worker_threads";
import type { SubmitOutcome } from "../ports.js";
import { Executor, type ExecLog, type SubmitSink } from "./executor.js";
import { HotLoop } from "./hot-loop.js";
import { JANITOR_INTERVAL_MS, JournalJanitor, JournalWriter, workerDir } from "./journal.js";
import {
  toWireCancel,
  toWireError,
  toWireOutcomes,
  type MainToWorker,
  type WorkerConfig,
  type WorkerToMain,
} from "./protocol.js";
import { VenueError } from "../../venues/errors.js";

/**
 * Execution worker entry, spawned by `WorkerExecutionPool` via `spawnWorker`. Holds its own
 * `Executor` (undici pool to the CLOB, per-account signers from `setAccount`) and its own journal dir
 * `${JOURNAL_DIR}/worker-<n>`. The janitor runs here, next to the files; the ack check is a round trip to
 * the engine thread (`ackCheck` → `ack`). Keys arrive only in `setAccount` and never leave the executor.
 */

const port = parentPort;
if (!port) throw new Error("execution worker: no parent port");
const cfg = workerData as WorkerConfig;

const post = (m: WorkerToMain): void => port.postMessage(m);
const log: ExecLog = (level, msg, ctx) => post({ t: "log", level, msg, ctx: { ...ctx, worker: cfg.index } });

const acks = new Map<number, (acked: Set<string>) => void>();
let ackSeq = 0;
let janitor: JournalJanitor | undefined;

const journal = new JournalWriter({
  dir: workerDir(cfg.journalRoot, cfg.index),
  rotateLines: cfg.rotateLines,
  rotateAgeMs: cfg.rotateAgeMs,
  onRotate: (path, hashes) => {
    if (!janitor) return;
    janitor.closed(path, hashes);
    void janitor.run();
  },
});

if (cfg.janitor) {
  janitor = new JournalJanitor({
    root: cfg.journalRoot,
    index: cfg.index,
    workers: cfg.workers,
    writer: journal,
    check: (hashes) =>
      new Promise((resolve) => {
        const reqId = ++ackSeq;
        acks.set(reqId, resolve);
        post({ t: "ackCheck", reqId, hashes });
      }),
    onError: (err) =>
      log("warn", "Journal janitor failed", { error: err instanceof Error ? err.message : String(err) }),
  });
}

const exec = new Executor({
  clobUrl: cfg.clobUrl,
  journal,
  journalRoot: cfg.journalRoot,
  paperOnly: cfg.paperOnly,
  builder: cfg.builder,
  chainId: cfg.chainId,
  connections: cfg.connections,
  allowH2: cfg.allowH2,
  keepAliveMs: cfg.keepAliveMs,
  prepareTtlMs: cfg.prepareTtlMs,
  log,
});

const hot = new HotLoop(cfg.spinMs ?? 0);

const tick = setInterval(() => {
  journal.tick();
  void janitor?.run();
}, cfg.janitorIntervalMs ?? JANITOR_INTERVAL_MS).unref();

/** Sink of one request: `signed` strictly before `result` (one port, FIFO). */
function sink(id: number): SubmitSink & { done: boolean; signedSent: boolean } {
  const s = {
    done: false,
    signedSent: false,
    signed(msgs: Parameters<SubmitSink["signed"]>[0]) {
      s.signedSent = true;
      post({ t: "signed", id, msgs });
    },
    result(
      outcomes: SubmitOutcome[],
      timings: Parameters<SubmitSink["result"]>[1],
      rateLimit: Parameters<SubmitSink["result"]>[2],
    ) {
      s.done = true;
      post({ t: "result", id, outcomes: toWireOutcomes(outcomes), timings, rateLimit });
    },
  };
  return s;
}

/** A bug in the executor must still answer the request, or the engine would wait forever. */
function guard(id: number, ids: string[], s: ReturnType<typeof sink>, p: Promise<void>): void {
  p.catch((err: unknown) => {
    log("error", "Execution request failed unexpectedly", { error: err instanceof Error ? err.message : String(err) });
    if (s.done) return;
    const error = toWireError(new VenueError("unknown", err instanceof Error ? err.message : String(err)));
    post({
      t: "result",
      id,
      outcomes: ids.map((clientOrderId) => ({ clientOrderId, ok: false, error, lost: s.signedSent })),
      timings: { tSignedNs: 0n, tSentNs: 0n, tRespNs: 0n },
      rateLimit: null,
    });
  });
}

let closing = false;

port.on("message", (m: MainToWorker) => {
  if (m.t === "submit" || m.t === "resend" || m.t === "submitPrepared" || m.t === "cancel" || m.t === "prepare")
    hot.touch();
  switch (m.t) {
    case "setAccount":
      exec.setAccount(m.keys);
      break;
    case "removeAccount":
      exec.removeAccount(m.accountId);
      break;
    case "submit": {
      const s = sink(m.id);
      guard(
        m.id,
        m.intents.map((i) => i.clientOrderId),
        s,
        exec.submit(m.intents, s),
      );
      break;
    }
    case "resend": {
      const s = sink(m.id);
      guard(m.id, [m.clientOrderId], s, exec.resend(m.accountId, m.clientOrderId, s));
      break;
    }
    case "submitPrepared": {
      const s = sink(m.id);
      guard(m.id, [m.intent.clientOrderId], s, exec.submitPrepared(m.handle, m.intent, s));
      break;
    }
    case "cancel":
      void exec
        .cancel(m.accountId, m.orderIds)
        .then((o) => post({ t: "cancelResult", id: m.id, outcome: toWireCancel(o) }));
      break;
    case "prepare":
      exec.prepare(m.handle, m.intent).then(
        (msg) => post({ t: "prepared", id: m.id, handle: m.handle, msg }),
        (err: unknown) =>
          post({
            t: "prepareError",
            id: m.id,
            handle: m.handle,
            message: err instanceof Error ? err.message : String(err),
          }),
      );
      break;
    case "ack": {
      const resolve = acks.get(m.reqId);
      acks.delete(m.reqId);
      resolve?.(new Set(m.acked));
      break;
    }
    case "close":
      if (closing) break;
      closing = true;
      clearInterval(tick);
      hot.stop();
      for (const resolve of acks.values()) resolve(new Set());
      acks.clear();
      void exec
        .close()
        .catch(() => {})
        .finally(() => {
          post({ t: "closed" });
          port.close();
        });
      break;
  }
});

void exec.start().finally(() => post({ t: "ready" }));
