import type { SimChange, SimObserver, SimWallets } from "../sim/wallets.js";
import { emptyRows, mergeRows, type RowSerializer, type Rows } from "./store.js";

/**
 * Commit queue of the paper venue. The core changes memory synchronously; every operation
 * (`SimWallets.op`) becomes one change-set, serialized when it commits. Change-sets are written in order, adjacent
 * ones merged into one transaction (`maxBatch`). HTTP responses and user-WS events wait for the change-set that
 * produced them:
 * - an event raised inside an operation is released with that operation's change-set (or with the last queued one
 *   when the operation changed nothing); an event outside an operation with the last queued change-set;
 * - trade `CONFIRMED` events go out at once (the trade was committed as MATCHED long before);
 * - `drain()` waits for everything queued so far (responses and reads use it).
 * A failed write is fatal: waiters reject, `onFatal` stops the worker, and the restart reloads from Postgres.
 */

export interface CommitQueueOptions {
  wallets: SimWallets;
  serializer: RowSerializer;
  write(rows: Rows, seqs: { from: number; to: number }): Promise<void>;
  onFatal(err: unknown): void;
  /** Change-sets merged into one transaction at most (default 256). */
  maxBatch?: number;
}

interface ChangeSet {
  seq: number;
  rows: Rows;
  events: (() => void)[];
}

export class CommitQueue implements SimObserver {
  private readonly queued: ChangeSet[] = [];
  private inflight: ChangeSet[] = [];
  /** Events of the operation in progress. */
  private opEvents: (() => void)[] = [];
  private seq = 0;
  private written = 0;
  private flushing = false;
  private failed: unknown = null;
  private readonly waiters: { seq: number; resolve: () => void; reject: (e: unknown) => void }[] = [];
  private stopped = false;

  constructor(private readonly o: CommitQueueOptions) {}

  /** Change-sets queued or being written. */
  get depth(): number {
    return this.queued.length + this.inflight.length;
  }

  get lastSeq(): number {
    return this.seq;
  }

  get writtenSeq(): number {
    return this.written;
  }

  change(c: SimChange): void {
    this.o.serializer.add(c);
  }

  commit(_op: string): void {
    const events = this.opEvents;
    this.opEvents = [];
    if (this.o.serializer.empty) {
      this.attach(events);
      return;
    }
    this.queued.push({ seq: ++this.seq, rows: this.o.serializer.take(), events });
    this.schedule();
  }

  /** Extra rows (heartbeat, close, market params): joins the operation in progress, else commits alone. */
  extra(fn: (s: RowSerializer) => void): void {
    fn(this.o.serializer);
    if (!this.o.wallets.inOp) this.commit("extra");
  }

  /** `SimExchangeOptions.userEventGate`. */
  gate = (msg: Record<string, unknown>, deliver: () => void): void => {
    if (msg.event_type === "trade" && msg.status === "CONFIRMED") return deliver();
    if (this.o.wallets.inOp) this.opEvents.push(deliver);
    else this.attach([deliver]);
  };

  /** Resolves once every change-set queued so far is written. */
  drain(): Promise<void> {
    return this.waitFor(this.seq);
  }

  waitFor(seq: number): Promise<void> {
    if (this.failed) return Promise.reject(this.failed);
    if (this.written >= seq) return Promise.resolve();
    return new Promise((resolve, reject) => this.waiters.push({ seq, resolve, reject }));
  }

  /** Stops writing (worker shutdown); pending waiters reject. */
  stop(): void {
    this.stopped = true;
    this.fail(new Error("paper commit queue stopped"));
  }

  private attach(events: (() => void)[]): void {
    if (events.length === 0) return;
    const last = this.queued.at(-1) ?? this.inflight.at(-1);
    if (last) last.events.push(...events);
    else for (const e of events) e();
  }

  private schedule(): void {
    if (this.flushing || this.failed || this.stopped) return;
    this.flushing = true;
    setImmediate(() => void this.flush());
  }

  private async flush(): Promise<void> {
    try {
      while (this.queued.length > 0 && !this.failed && !this.stopped) {
        this.inflight = this.queued.splice(0, this.o.maxBatch ?? 256);
        const rows = emptyRows();
        for (const set of this.inflight) mergeRows(rows, set.rows);
        const from = this.inflight[0]!.seq;
        const to = this.inflight.at(-1)!.seq;
        await this.o.write(rows, { from, to });
        this.written = to;
        const done = this.inflight;
        this.inflight = [];
        for (const set of done) for (const e of set.events) e();
        this.release();
      }
    } catch (err) {
      this.fail(err);
      this.o.onFatal(err);
    } finally {
      this.flushing = false;
    }
  }

  private release(): void {
    const ready = this.waiters.filter((w) => w.seq <= this.written);
    if (ready.length === 0) return;
    const rest = this.waiters.filter((w) => w.seq > this.written);
    this.waiters.length = 0;
    this.waiters.push(...rest);
    for (const w of ready) w.resolve();
  }

  private fail(err: unknown): void {
    this.failed ??= err;
    for (const w of this.waiters.splice(0)) w.reject(this.failed);
  }
}
