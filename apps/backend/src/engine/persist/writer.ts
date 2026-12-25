/**
 * `Persister` — the single writer of trading state to Postgres, engine-thread side. `enqueue` is O(1) and never
 * throws: records are coalesced in `PersistBuffer` and posted to the io worker (`io-worker.ts`, own PG pool) every
 * 100 ms or once 500 are pending, one batch in flight at a time. The worker acks each batch with its dead-lettered
 * records; the writer settles command groups (`waitGroup`), counts `astra_persister_deadletter_total{kind}` and logs
 * ERROR. A crashed worker is respawned and the unacknowledged batch re-sent (every write is idempotent).
 */
import { once } from "node:events";
import type { Worker } from "node:worker_threads";
import type { Logger } from "pino";
import type { Registry } from "prom-client";
import { sleep } from "../../common/sleep.js";
import { spawnWorker } from "../../common/worker.js";
import type { GroupOutcome, PersistRecord, PersistRecordKind, PersistWriter } from "../ports.js";
import { GroupTracker, PersistBuffer, type Entry } from "./buffer.js";
import { lostHalts, updatePendingHalts, type PendingHalt } from "./deadletter.js";
import { encodeJson } from "./json.js";
import { persisterMetrics, type PersisterMetrics } from "./metrics.js";
import type { DeadRecord, FromWorker, IoWorkerData, PersistErrorInfo, ToWorker } from "./protocol.js";

export interface PersisterOptions {
  databaseUrl: string;
  databasePassword?: string | undefined;
  /** `JOURNAL_DIR`: `deadletter.ndjson`, `pending_halts.json`. */
  journalDir: string;
  log: Logger;
  registry?: Registry;
  /** A batch every 100 ms … */
  flushIntervalMs?: number;
  /** … or as soon as this many records are pending (500). */
  batchRecords?: number;
  /** Droppable records in one batch at most (bot and critical records all go in every batch, `buffer.ts`). */
  maxBatchRecords?: number;
  /** Droppable records kept at most; the oldest are evicted beyond it. */
  droppableCap?: number;
  /** Critical backlog above which the risk gate refuses BUYs; crossing it logs ERROR. */
  criticalLimit?: number;
  statementTimeoutMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** Called for every dead-lettered record (after the metric and the ERROR log). */
  onDeadletter?: (ev: DeadletterEvent) => void;
  /** Tests only: the first worker exits right after committing its n-th batch, before acking it. */
  exitAfterCommit?: number;
}

export interface DeadletterEvent {
  kind: PersistRecordKind;
  record: PersistRecord;
  groups: string[] | null;
  error: PersistErrorInfo;
  /** Set when the record carried a risk-reducing bot status (now in `pending_halts.json`). */
  haltedBotId: string | null;
}

const PERSIST_DEFAULTS = {
  flushIntervalMs: 100,
  batchRecords: 500,
  maxBatchRecords: 5_000,
  droppableCap: 50_000,
  criticalLimit: 100_000,
  statementTimeoutMs: 30_000,
  retryBaseMs: 100,
  retryMaxMs: 5_000,
} as const;

/** Close waits this long for the flush before giving up (SIGTERM path, docker grace 20 s). */
const CLOSE_FLUSH_TIMEOUT_MS = 10_000;
const DROP_WARN_EVERY_MS = 10_000;

interface Inflight {
  id: number;
  entries: Entry[];
  critical: number;
}

export class Persister implements PersistWriter {
  private readonly m: PersisterMetrics;
  private readonly buffer: PersistBuffer;
  private readonly groups = new GroupTracker();
  private readonly o: Required<
    Omit<PersisterOptions, "registry" | "onDeadletter" | "exitAfterCommit" | "databasePassword">
  >;
  private worker: Worker | null = null;
  private generation = 0;
  private inflight: Inflight | null = null;
  private batchSeq = 0;
  private lastPostAt = 0;
  private readonly timer: NodeJS.Timeout;
  private kick: NodeJS.Immediate | null = null;
  private flushWaiters: { need: Set<Entry>; resolve: () => void }[] = [];
  private readonly requests = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();
  private reqSeq = 0;
  private crashStreak = 0;
  private lastSpawnAt = 0;
  private overLimit = false;
  private dropped = 0;
  private lastDropWarnAt = 0;
  private closed = false;
  private warnedClosed = false;
  private closePromise: Promise<void> | undefined;

  constructor(private readonly opts: PersisterOptions) {
    this.o = { ...PERSIST_DEFAULTS, ...stripUndefined(opts) } as typeof this.o;
    this.m = persisterMetrics(opts.registry);
    this.m.backlog = () => this.backlog();
    this.buffer = new PersistBuffer(this.o.droppableCap, (e) => this.onEvict(e));
    this.timer = setInterval(() => this.onTick(), this.o.flushIntervalMs);
    this.timer.unref();
    this.spawn();
  }

  /* ---------------------------------------------------------------- PersistWriter */

  enqueue(rec: PersistRecord, group?: string): void {
    try {
      if (this.closed) {
        if (!this.warnedClosed)
          this.opts.log.error({ kind: rec.kind }, "persister: enqueue after close; record dropped");
        this.warnedClosed = true;
        // Not `committed`: a command that outlived the shutdown grace must not be acknowledged as saved.
        if (group !== undefined) {
          this.groups.join(group);
          this.groups.leave(group, true);
        }
        return;
      }
      if (this.buffer.add(rec, group) && group !== undefined) this.groups.join(group);
      if (this.inflight === null && this.buffer.size >= this.o.batchRecords) this.schedule();
      if (!this.overLimit && this.buffer.criticalSize > this.o.criticalLimit) {
        this.overLimit = true;
        this.opts.log.error(
          { backlog: this.criticalBacklog() },
          "persister: critical backlog above the limit; BUY orders are refused",
        );
      }
    } catch (err) {
      this.opts.log.error(
        { err: String(err), kind: (rec as { kind?: unknown } | null)?.kind },
        "persister: enqueue failed",
      );
    }
  }

  waitGroup(group: string, timeoutMs: number): Promise<GroupOutcome> {
    // A command is waiting: do not sit on its records until the next tick.
    this.schedule();
    return this.groups.wait(group, timeoutMs);
  }

  criticalBacklog(): number {
    return this.buffer.criticalSize + (this.inflight?.critical ?? 0);
  }

  /** Pending records by buffer (critical includes the batch in flight). */
  backlog(): { critical: number; droppable: number } {
    return { critical: this.criticalBacklog(), droppable: this.buffer.droppableSize };
  }

  flush(): Promise<void> {
    const need = new Set<Entry>(this.buffer.entries());
    for (const e of this.inflight?.entries ?? []) need.add(e);
    if (need.size === 0 || this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      this.flushWaiters.push({ need, resolve });
      this.schedule();
    });
  }

  /**
   * Flushes (bounded by `timeoutMs`), then stops the worker. Records enqueued afterwards are dropped. What the flush did
   * not save is lost, except the pauses and stops: those go to `pending_halts.json`.
   */
  close(timeoutMs = CLOSE_FLUSH_TIMEOUT_MS): Promise<void> {
    this.closePromise ??= this.doClose(timeoutMs);
    return this.closePromise;
  }

  /**
   * Stops writing at once and drops what is pending: another engine holds the instance lock, so the database is its
   * now. A flush of this engine's older rows could undo what that one committed (a stopped bot back to running).
   */
  abandon(): void {
    if (this.closed) return;
    this.opts.log.error(this.backlog(), "persister: abandoned; pending records are not written");
    this.stopTaking();
    this.closePromise ??= Promise.resolve();
    void this.worker?.terminate();
    const pending = [...(this.inflight?.entries ?? []), ...this.buffer.entries()];
    for (const e of pending) for (const g of e.groups ?? []) this.groups.leave(g, true);
    this.release(pending);
  }

  /**
   * Removes halts whose status has been written to Postgres from `pending_halts.json` (written by the worker while it
   * runs); one that was refused again since it was loaded stays.
   */
  clearPendingHalts(halts: Iterable<PendingHalt>): Promise<void> {
    const w = this.worker;
    if (!w || this.closed) return Promise.reject(new Error("persister worker is not running"));
    const req = ++this.reqSeq;
    return new Promise((resolve, reject) => {
      this.requests.set(req, { resolve, reject });
      const read = Array.from(halts, ({ botId, ts }) => ({ botId, ts }));
      w.postMessage({ type: "clearHalts", req, halts: read } satisfies ToWorker);
    });
  }

  /* ---------------------------------------------------------------- batching */

  private schedule(): void {
    if (this.kick || this.inflight) return;
    this.kick = setImmediate(() => {
      this.kick = null;
      this.pump();
    });
  }

  private onTick(): void {
    if (this.inflight === null && this.buffer.size > 0) this.pump();
  }

  /** Posts the next batch when nothing is in flight. */
  private pump(): void {
    if (this.closed || this.inflight || !this.worker || this.buffer.size === 0) return;
    const entries = this.buffer.take(this.o.maxBatchRecords);
    let critical = 0;
    for (const e of entries) if (!e.droppable) critical++;
    this.inflight = { id: ++this.batchSeq, entries, critical };
    this.send();
  }

  private send(): void {
    const b = this.inflight;
    const w = this.worker;
    if (!b || !w) return;
    this.lastPostAt = Date.now();
    try {
      w.postMessage(batchMsg(b));
    } catch (err) {
      // Only a record that cannot be structured-cloned (a bug upstream) gets here: drop those, send the rest.
      const bad = b.entries.filter((e) => !cloneable(e.rec));
      const reason = bad.length > 0 ? "record cannot be sent to the io worker" : String(err);
      const drop = bad.length > 0 ? bad : b.entries;
      b.entries = b.entries.filter((e) => !drop.includes(e));
      b.critical = b.entries.filter((e) => !e.droppable).length;
      this.settle(
        drop,
        drop.map((e) => ({ code: "UNCLONEABLE", message: reason, kind: e.rec.kind })),
      );
      if (b.entries.length === 0) {
        this.inflight = null;
        return;
      }
      try {
        w.postMessage(batchMsg(b));
      } catch (err2) {
        this.inflight = null;
        this.settle(
          b.entries,
          b.entries.map((e) => ({ code: "UNCLONEABLE", message: String(err2), kind: e.rec.kind })),
        );
      }
    }
  }

  private onMessage(msg: FromWorker): void {
    switch (msg.type) {
      case "ack":
        this.onAck(msg);
        return;
      case "done": {
        const r = this.requests.get(msg.req);
        this.requests.delete(msg.req);
        if (msg.error) r?.reject(new Error(msg.error));
        else r?.resolve();
        return;
      }
      case "log":
        this.opts.log[msg.level](msg.fields ?? {}, msg.msg);
        return;
    }
  }

  private onAck(msg: Extract<FromWorker, { type: "ack" }>): void {
    const b = this.inflight;
    // A stale ack (the batch was already re-sent to a respawned worker and acked) is ignored.
    if (!b || b.id !== msg.id) return;
    this.inflight = null;
    this.crashStreak = 0;
    this.m.flush.observe(msg.ms / 1000);
    this.m.batchRecords.observe(b.entries.length);
    if (msg.attempts > 1) this.m.retries.inc(msg.attempts - 1);

    const deadAt = new Map<number, DeadRecord>(msg.dead.map((d) => [d.index, d]));
    const halted = new Set(msg.halted);
    const committed: Entry[] = [];
    b.entries.forEach((e, i) => {
      const d = deadAt.get(i);
      if (!d) {
        committed.push(e);
        return;
      }
      this.deadletter(e, d.error, msg.id, msg.deadletterWritten, halted);
    });
    for (const e of committed) if (e.groups) for (const g of e.groups) this.groups.leave(g, false);
    this.release(b.entries);
    if (this.overLimit && this.criticalBacklog() <= this.o.criticalLimit) {
      this.overLimit = false;
      this.opts.log.info({ backlog: this.criticalBacklog() }, "persister: critical backlog back under the limit");
    }

    if (this.buffer.size === 0) return;
    const due =
      this.buffer.size >= this.o.batchRecords ||
      this.flushWaiters.length > 0 ||
      this.closePromise !== undefined ||
      Date.now() - this.lastPostAt >= this.o.flushIntervalMs;
    if (due) this.pump();
  }

  private deadletter(
    e: Entry,
    error: PersistErrorInfo,
    batch: number,
    written: boolean,
    halted: ReadonlySet<string>,
  ): void {
    const kind = e.rec.kind;
    this.m.deadletter.inc({ kind });
    const botId = e.rec.kind === "bot.update" ? e.rec.id : e.rec.kind === "bot.insert" ? String(e.rec.row.id) : null;
    const haltedBotId = botId !== null && halted.has(botId) ? botId : null;
    this.opts.log.error(
      {
        kind,
        batch,
        groups: e.groups,
        error,
        ...(haltedBotId ? { botId: haltedBotId, pendingHalt: true } : {}),
        // The dead-letter file could not be written: the log line is the last copy of the record.
        ...(written ? {} : { record: encodeJson(e.rec) }),
      },
      haltedBotId
        ? "persister: risk-reducing bot status dead-lettered; the bot stays halted"
        : "persister: record dead-lettered",
    );
    if (e.groups) for (const g of e.groups) this.groups.leave(g, true);
    try {
      this.opts.onDeadletter?.({ kind, record: e.rec, groups: e.groups, error, haltedBotId });
    } catch (err) {
      this.opts.log.error({ err: String(err) }, "persister: onDeadletter hook failed");
    }
  }

  /** Records that failed on this side (never reached the worker). */
  private settle(entries: Entry[], errors: (PersistErrorInfo & { kind: PersistRecordKind })[]): void {
    entries.forEach((e, i) => {
      const { kind: _kind, ...error } = errors[i] as PersistErrorInfo & { kind: PersistRecordKind };
      this.deadletter(e, error, this.inflight?.id ?? 0, false, new Set());
    });
    this.release(entries);
  }

  /** Entries that left the pipeline: flush waiters stop waiting for them. */
  private release(entries: readonly Entry[]): void {
    if (this.flushWaiters.length === 0) return;
    for (const w of this.flushWaiters) for (const e of entries) w.need.delete(e);
    this.flushWaiters = this.flushWaiters.filter((w) => {
      if (w.need.size > 0) return true;
      w.resolve();
      return false;
    });
  }

  private onEvict(e: Entry): void {
    this.m.dropped.inc({ kind: e.rec.kind });
    this.dropped++;
    const now = Date.now();
    if (now - this.lastDropWarnAt >= DROP_WARN_EVERY_MS) {
      this.opts.log.warn(
        { dropped: this.dropped, cap: this.o.droppableCap },
        "persister: droppable buffer full; oldest records dropped",
      );
      this.dropped = 0;
      this.lastDropWarnAt = now;
    }
    this.release([e]);
  }

  /* ---------------------------------------------------------------- worker */

  private spawn(): void {
    const data: IoWorkerData = {
      databaseUrl: this.o.databaseUrl,
      databasePassword: this.opts.databasePassword,
      journalDir: this.o.journalDir,
      statementTimeoutMs: this.o.statementTimeoutMs,
      retryBaseMs: this.o.retryBaseMs,
      retryMaxMs: this.o.retryMaxMs,
      // Fault injection applies to the first worker only, or the respawned one would crash in a loop.
      exitAfterCommit: this.generation === 0 ? this.opts.exitAfterCommit : undefined,
    };
    this.generation++;
    this.lastSpawnAt = Date.now();
    const w = spawnWorker(import.meta.url, "io-worker", {
      workerData: data,
      name: "astra-persister",
    });
    w.on("message", (m: FromWorker) => this.onMessage(m));
    w.on("error", (err) => this.opts.log.error({ err: String(err) }, "persister: io worker error"));
    w.on("exit", (code) => this.onExit(w, code));
    this.worker = w;
    // Re-send the unacknowledged batch (idempotent writes: a batch committed before the crash is a no-op).
    if (this.inflight) this.send();
    else this.pump();
  }

  private onExit(w: Worker, code: number): void {
    if (this.worker !== w) return;
    this.worker = null;
    for (const r of this.requests.values()) r.reject(new Error("persister worker exited"));
    this.requests.clear();
    if (this.closed) return;
    this.m.workerRestarts.inc();
    this.crashStreak = Date.now() - this.lastSpawnAt < 1_000 ? this.crashStreak + 1 : 0;
    const delay = this.crashStreak === 0 ? 0 : Math.min(5_000, 100 * 2 ** this.crashStreak);
    this.opts.log.error(
      { code, batch: this.inflight?.id ?? null, respawnInMs: delay },
      "persister: io worker exited; respawning",
    );
    setTimeout(() => {
      if (!this.closed) this.spawn();
    }, delay);
  }

  private stopTaking(): void {
    this.closed = true;
    clearInterval(this.timer);
    if (this.kick) clearImmediate(this.kick);
  }

  private async doClose(timeoutMs: number): Promise<void> {
    const ac = new AbortController();
    const flushed = await Promise.race([this.flush().then(() => true), sleep(timeoutMs, ac.signal).then(() => false)]);
    ac.abort();
    if (!flushed) {
      this.opts.log.error(
        { critical: this.criticalBacklog(), droppable: this.buffer.droppableSize },
        "persister: close timed out before the flush; unflushed records are lost (reconciliation restores fills)",
      );
    }
    if (this.closed) return;
    this.stopTaking();
    const w = this.worker;
    if (w) await stopWorker(w);
    // The worker is gone: this thread is the only writer of the file now.
    if (!flushed) await this.saveHalts();
  }

  /** The database never answered: a bot paused or stopped since then must not resume at the next start. */
  private async saveHalts(): Promise<void> {
    const pending = [...(this.inflight?.entries ?? []), ...this.buffer.entries()].map((e) => e.rec);
    const halts = lostHalts(pending, "not saved: the database did not answer before the shutdown");
    if (halts.length === 0) return;
    try {
      await updatePendingHalts(this.opts.journalDir, halts);
      this.opts.log.warn(
        { bots: halts.map((h) => h.botId) },
        "persister: unsaved pauses and stops kept for the next start",
      );
    } catch (err) {
      this.opts.log.error({ err: String(err) }, "persister: unsaved pauses and stops could not be kept");
    }
  }
}

async function stopWorker(w: Worker): Promise<void> {
  const exited = once(w, "exit").then(() => true);
  w.postMessage({ type: "close" } satisfies ToWorker);
  const ac = new AbortController();
  const clean = await Promise.race([exited, sleep(5_000, ac.signal).then(() => false)]);
  ac.abort();
  if (!clean) await w.terminate();
}

function batchMsg(b: Inflight): ToWorker {
  return {
    type: "batch",
    id: b.id,
    records: b.entries.map((e) => e.rec),
    groups: b.entries.map((e) => e.groups),
  };
}

function cloneable(v: unknown): boolean {
  try {
    structuredClone(v);
    return true;
  } catch {
    return false;
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
