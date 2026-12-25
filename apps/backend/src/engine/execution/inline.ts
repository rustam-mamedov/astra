import { VenueError } from "../../venues/errors.js";
import type {
  CancelOutcome,
  ExecutionAccountKeys,
  ExecutionPool,
  PrepareCallbacks,
  SubmitCallbacks,
  SubmitIntent,
  SubmitOutcome,
} from "../ports.js";
import { Executor, type SubmitSink } from "./executor.js";
import { HotLoop } from "./hot-loop.js";
import { JANITOR_INTERVAL_MS, JournalJanitor, JournalWriter, workerDir } from "./journal.js";
import type { WorkerPoolOptions } from "./pool.js";

/**
 * `EXECUTION_MODE=inline`: the same `Executor` on the engine thread — for the benchmark comparison and debugging.
 * Signing and the journal `writeSync` then block the engine thread, which no other mode allows. Journal dir
 * `worker-0`; there is no worker to lose, so `onWorkerLost` never fires.
 */

export type InlinePoolOptions = Omit<WorkerPoolOptions, "workers">;

export class InlineExecutionPool implements ExecutionPool {
  private readonly exec: Executor;
  private readonly journal: JournalWriter;
  private readonly janitor: JournalJanitor | undefined;
  private readonly tick: NodeJS.Timeout;
  /** Here the hot loop is the engine thread's own. */
  private readonly hot: HotLoop;
  private pending = 0;
  private closed = false;

  constructor(private readonly opts: InlinePoolOptions) {
    const log = (level: "info" | "warn" | "error", msg: string, ctx?: Record<string, unknown>): void =>
      opts.logger?.[level]({ ...ctx }, msg);
    let janitor: JournalJanitor | undefined;
    this.journal = new JournalWriter({
      dir: workerDir(opts.journalRoot, 0),
      rotateLines: opts.rotateLines,
      rotateAgeMs: opts.rotateAgeMs,
      onRotate: (path, hashes) => {
        if (!janitor) return;
        janitor.closed(path, hashes);
        void janitor.run();
      },
    });
    if (opts.ackCheck) {
      janitor = new JournalJanitor({
        root: opts.journalRoot,
        index: 0,
        workers: 1,
        writer: this.journal,
        check: opts.ackCheck,
        onError: (err) =>
          log("warn", "Journal janitor failed", { error: err instanceof Error ? err.message : String(err) }),
      });
    }
    this.janitor = janitor;
    this.exec = new Executor({
      clobUrl: opts.clobUrl,
      journal: this.journal,
      journalRoot: opts.journalRoot,
      builder: opts.builder,
      chainId: opts.chainId,
      connections: opts.connections,
      allowH2: opts.allowH2,
      keepAliveMs: opts.keepAliveMs,
      prepareTtlMs: opts.prepareTtlMs,
      log,
    });
    this.hot = new HotLoop(opts.spinMs ?? 0);
    this.tick = setInterval(() => {
      this.journal.tick();
      void this.janitor?.run();
    }, opts.janitorIntervalMs ?? JANITOR_INTERVAL_MS).unref();
  }

  /** The executor runs on this thread: nothing to crash-loop. */
  get healthy(): boolean {
    return true;
  }

  start(): Promise<void> {
    return this.exec.start();
  }

  setAccount(keys: ExecutionAccountKeys): void {
    this.exec.setAccount(keys);
  }

  removeAccount(accountId: string): void {
    this.exec.removeAccount(accountId);
  }

  private sink(cb: SubmitCallbacks): SubmitSink {
    return {
      signed: (msgs) => {
        for (const m of msgs) this.call(() => cb.onSigned(m));
      },
      result: (outcomes, timings, rateLimit) => this.call(() => cb.onResult(outcomes, timings, rateLimit)),
    };
  }

  private run(ids: string[], cb: SubmitCallbacks, work: (sink: SubmitSink) => Promise<void>): void {
    this.pending++;
    let done = false;
    let signed = false;
    const inner = this.sink(cb);
    const sink: SubmitSink = {
      signed: (m) => {
        signed = true;
        inner.signed(m);
      },
      result: (o, t, r) => {
        done = true;
        inner.result(o, t, r);
      },
    };
    // Deferred to a microtask like a worker round trip: callbacks never run inside the caller's frame.
    void Promise.resolve()
      .then(() => work(sink))
      .catch((err: unknown) => {
        if (done) return;
        const error = new VenueError("unknown", err instanceof Error ? err.message : String(err));
        const outcomes: SubmitOutcome[] = ids.map((clientOrderId) => ({
          clientOrderId,
          ok: false,
          error,
          lost: signed,
        }));
        inner.result(outcomes, { tSignedNs: 0n, tSentNs: 0n, tRespNs: 0n }, null);
      })
      .finally(() => this.pending--);
  }

  submit(intents: readonly SubmitIntent[], cb: SubmitCallbacks): void {
    this.hot.touch();
    if (intents.length === 0) return;
    this.run(
      intents.map((i) => i.clientOrderId),
      cb,
      (sink) => this.exec.submit(intents, sink),
    );
  }

  cancel(accountId: string, _botId: string, orderIds: readonly string[], cb: (o: CancelOutcome) => void): void {
    this.hot.touch();
    this.pending++;
    void this.exec
      .cancel(accountId, orderIds)
      .then((o) => this.call(() => cb(o)))
      .finally(() => this.pending--);
  }

  resend(accountId: string, _botId: string, clientOrderId: string, cb: SubmitCallbacks): void {
    this.hot.touch();
    this.run([clientOrderId], cb, (sink) => this.exec.resend(accountId, clientOrderId, sink));
  }

  prepare(handle: string, intent: SubmitIntent, cb: PrepareCallbacks): void {
    this.hot.touch();
    this.pending++;
    this.exec
      .prepare(handle, intent)
      .then(
        (msg) => this.call(() => cb.onPrepared(handle, msg)),
        (err: unknown) => this.call(() => cb.onError(handle, err instanceof Error ? err : new Error(String(err)))),
      )
      .finally(() => this.pending--);
  }

  submitPrepared(handle: string, intent: SubmitIntent, cb: SubmitCallbacks): boolean {
    this.hot.touch();
    const prepared = this.exec.claimPrepared(handle, intent);
    if (!prepared) return false;
    this.run([intent.clientOrderId], cb, (sink) => this.exec.sendPrepared(prepared, handle, intent, sink));
    return true;
  }

  onWorkerLost(_cb: (clientOrderIds: string[]) => void): void {}

  inFlight(): number {
    return this.pending;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.hot.stop();
    const deadline = Date.now() + 5_000;
    while (this.pending > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    clearInterval(this.tick);
    await this.exec.close();
  }

  private call(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.opts.logger?.error({ error: err instanceof Error ? err.message : String(err) }, "Execution callback threw");
    }
  }

  toJSON(): { mode: "inline"; inFlight: number } {
    return { mode: "inline", inFlight: this.pending };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `InlineExecutionPool(${this.pending} in flight)`;
  }
}
