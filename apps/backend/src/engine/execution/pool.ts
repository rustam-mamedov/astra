import { availableParallelism } from "node:os";
import type { Worker } from "node:worker_threads";
import { spawnWorker } from "../../common/worker.js";
import { VenueError } from "../../venues/errors.js";
import type { Hex } from "../../venues/types.js";
import type {
  CancelOutcome,
  ExecTimings,
  ExecutionAccountKeys,
  ExecutionPool,
  PrepareCallbacks,
  SignedMsg,
  SubmitCallbacks,
  SubmitIntent,
  SubmitOutcome,
} from "../ports.js";
import { intentFingerprint, PREPARE_TTL_MS } from "./executor.js";
import { HotLoop } from "./hot-loop.js";
import { paperJournalRoot, readTail, workerDir, type AckCheck, type JournalEntry } from "./journal.js";
import {
  fromWireCancel,
  fromWireOutcomes,
  type MainToWorker,
  type WorkerConfig,
  type WorkerToMain,
} from "./protocol.js";

/**
 * Execution worker pool. `N = EXECUTION_WORKERS` (auto: `cpus / 2` within 2…4) worker threads, each with its own
 * executor, CLOB connection pool, journal dir and copies of the account keys (`setAccount` / `removeAccount` are
 * broadcast to the workers of the account's venue; the pool keeps the keys in memory to re-seed a respawned worker).
 *
 * Routing: the worker with the fewest requests waiting for its CPU (dispatched, not yet signed), ties to the
 * most recently used one — the load concentrates on the fewest workers, which stay hot (`HotLoop`),
 * and spills over only while they are busy signing. A bot sticks to its worker while it has requests in
 * flight, so the orders and cancels of one bot are sent in order. A prepared order is sent by the worker that
 * holds its signature.
 *
 * The engine thread keeps its own loop hot too (`HotLoop`, touched on every dispatch and worker message): a
 * worker's `postMessage` to a sleeping main thread costs a cold wake-up on the path response → strategy event
 * (8-vCPU dedicated VM: p99 2 ms without the hot loop, 0.6 ms with it).
 *
 * With `paperWorkers > 0` the paper accounts get their own workers (indices after the live ones, journal
 * dirs under `<journalRoot>/paper`, no `HotLoop`, the live origin never warmed): their keys, signatures and loopback
 * sockets never reach a live worker, so a paper flood cannot queue behind — or ahead of — a live order's signature.
 * Routing picks among the workers of the account's venue only. Without them paper orders share the live workers.
 *
 * Crash: the worker is respawned at the same index (same journal dir) and re-seeded; the tail of its
 * journal decides what happened to its in-flight submits — journaled ones may have been sent: their missing
 * `onSigned` is delivered from the journal and they are reported through `onWorkerLost` (→ `unknown`);
 * the rest never left the process and get `onResult` with `lost: false`. When the journal cannot be read nothing proves
 * that, so every in-flight submit goes through `onWorkerLost`. Exactly one of the two per order. In-flight cancels fail with a network error, pending prepares with `onError`, prepared handles of
 * the dead worker are dropped.
 *
 * A worker that dies twice in a row within `STABLE_MS` of its spawn is respawned after a backoff (250 ms doubling, ≤ 5 s,
 * like the persister's `io` worker); meanwhile its slot is dead: routing skips it, and a request that reaches it
 * (every slot dead) fails at once as if the worker had crashed before sending. `CRASH_LOOP` quick deaths in a
 * row turn `healthy` false (`/healthz`) until a respawned worker survives `STABLE_MS`.
 */

/** Structural pino subset (`logger.warn({ ... }, "msg")`). */
export interface ExecLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface WorkerPoolOptions {
  workers: number;
  clobUrl: string;
  journalRoot: string;
  builder?: Hex | null;
  chainId?: number;
  connections?: number;
  allowH2?: boolean;
  keepAliveMs?: number;
  prepareTtlMs?: number;
  rotateLines?: number;
  rotateAgeMs?: number;
  janitorIntervalMs?: number;
  /** `EXECUTION_SPIN_MS`: a worker (and the engine thread) keeps its loop hot this long after a request (`HotLoop`); 0 = off. */
  spinMs?: number;
  /** Workers for the paper accounts only (0 or absent: paper orders share the live workers). */
  paperWorkers?: number;
  /** Janitor ack check (engine → Postgres); the janitor is off without it. */
  ackCheck?: AckCheck;
  logger?: ExecLogger;
}

/**
 * `auto`: 2000 ms on ≥ 8 cores, else 0 — a hot thread holds a core, and on a small host (CI runner, laptop
 * VM) the spinning engine thread and workers would starve the rest (Postgres, the venue, each other).
 */
export function executionSpinMs(setting: "auto" | number): number {
  return setting === "auto" ? (availableParallelism() >= 8 ? 2000 : 0) : setting;
}

/**
 * `auto`: half the cores, 2…4. The hot workers spin (`HotLoop`), so more of them than
 * cores left beside the engine thread, the `io` worker, Postgres and Redis would compete for the CPU.
 */
export function executionWorkers(setting: "auto" | number): number {
  return setting === "auto" ? Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2))) : setting;
}

const ZERO_TIMINGS: ExecTimings = { tSignedNs: 0n, tSentNs: 0n, tRespNs: 0n };
/** In-flight requests get this long on shutdown, then the workers get as much to close. */
const CLOSE_TIMEOUT_MS = 3_000;
/** A worker that lived this long is stable: its next death respawns it at once. */
const STABLE_MS = 60_000;
const RESPAWN_BASE_MS = 250;
const RESPAWN_MAX_MS = 5_000;
const CRASH_LOOP = 5;
/** Bounded memory of which worker sent an order (resend goes to the same one; others read the files). */
const ORDER_WORKER_CAP = 100_000;

type Pending =
  | { kind: "submit"; botId: string; ids: string[]; signed: Set<string>; resend: boolean; cb: SubmitCallbacks }
  | { kind: "cancel"; botId: string; cb: (o: CancelOutcome) => void }
  | { kind: "prepare"; botId: string; handle: string; cb: PrepareCallbacks };

/** `cpu` is set while the request is counted in its slot's `unsigned`. */
type Tracked = Pending & { cpu?: boolean };

interface Slot {
  index: number;
  /** A paper worker (`paperWorkers`): paper accounts only. */
  paper: boolean;
  worker: Worker;
  alive: boolean;
  pending: Map<number, Tracked>;
  /** Submits / prepares not yet signed: the worker's CPU queue (a request waiting on the venue costs nothing). */
  unsigned: number;
  /** `nextId` of the last dispatch: the most recently used worker is the hot one (`HotLoop`). */
  lastUsed: number;
  ready: Promise<void>;
  closed: Promise<void>;
  spawnedAt: number;
}

interface Handle {
  slot: Slot;
  fingerprint: string;
  deadline: number;
  failed: boolean;
}

export class WorkerExecutionPool implements ExecutionPool {
  /** Account keys, only to re-seed a respawned worker. Private field: invisible to inspect / JSON. */
  readonly #accounts = new Map<string, ExecutionAccountKeys>();
  private readonly slots: Slot[] = [];
  private readonly bots = new Map<string, { slot: Slot; n: number }>();
  private readonly handles = new Map<string, Handle>();
  private readonly orderWorker = new Map<string, number>();
  private readonly lostListeners: ((ids: string[]) => void)[] = [];
  private readonly prepareTtlMs: number;
  private readonly sweep: NodeJS.Timeout;
  private nextId = 1;
  private closing = false;
  private readonly hot: HotLoop;
  /** Quick deaths in a row per index (reset when a worker survives `STABLE_MS`). */
  private readonly crashes: number[] = [];
  private readonly respawnTimers = new Set<NodeJS.Timeout>();

  constructor(private readonly opts: WorkerPoolOptions) {
    if (!Number.isInteger(opts.workers) || opts.workers < 1) throw new Error(`Invalid worker count: ${opts.workers}`);
    this.prepareTtlMs = opts.prepareTtlMs ?? PREPARE_TTL_MS;
    this.hot = new HotLoop(opts.spinMs ?? 0);
    const paper = opts.paperWorkers ?? 0;
    if (!Number.isInteger(paper) || paper < 0) throw new Error(`Invalid paper worker count: ${paper}`);
    for (let i = 0; i < opts.workers + paper; i++) {
      this.slots.push(this.spawn(i));
      this.crashes.push(0);
    }
    this.sweep = setInterval(() => this.sweepHandles(), 60_000).unref();
  }

  /** Resolves when every worker has synced the clock and warmed its connections (errors are only logged). */
  async start(): Promise<void> {
    await Promise.all(this.slots.map((s) => s.ready));
  }

  get size(): number {
    return this.slots.length;
  }

  /** False while a worker is crash-looping (`CRASH_LOOP` quick deaths in a row). */
  get healthy(): boolean {
    return this.crashes.every((n) => n < CRASH_LOOP);
  }

  private isPaper(index: number): boolean {
    return index >= this.opts.workers;
  }

  /** The journal dir of the worker at `index`. */
  private dirOf(index: number): string {
    return this.isPaper(index)
      ? workerDir(paperJournalRoot(this.opts.journalRoot), index - this.opts.workers)
      : workerDir(this.opts.journalRoot, index);
  }

  /** The workers of `accountId`'s venue are the paper ones (there are some, and the account is a paper one). */
  private paperAccount(accountId: string): boolean {
    return (this.opts.paperWorkers ?? 0) > 0 && this.#accounts.get(accountId)?.venue === "paper";
  }

  private config(index: number): WorkerConfig {
    const o = this.opts;
    const paper = this.isPaper(index);
    return {
      index: paper ? index - o.workers : index,
      workers: paper ? o.paperWorkers! : o.workers,
      clobUrl: o.clobUrl,
      journalRoot: paper ? paperJournalRoot(o.journalRoot) : o.journalRoot,
      paperOnly: paper,
      builder: o.builder ?? null,
      chainId: o.chainId,
      connections: o.connections,
      allowH2: o.allowH2,
      keepAliveMs: o.keepAliveMs,
      prepareTtlMs: o.prepareTtlMs,
      rotateLines: o.rotateLines,
      rotateAgeMs: o.rotateAgeMs,
      janitor: o.ackCheck !== undefined,
      janitorIntervalMs: o.janitorIntervalMs,
      // The paper venue answers after a modelled RTT of tens of ms: a cold sign (≈ +1 ms) is noise there, a spinning
      // core is not (it would compete with the live workers and the engine thread).
      spinMs: paper ? 0 : o.spinMs,
    };
  }

  private spawn(index: number): Slot {
    const worker = spawnWorker(import.meta.url, "worker", {
      workerData: this.config(index),
      name: `astra-exec-${index}`,
    });
    let onReady!: () => void;
    let onClosed!: () => void;
    const slot: Slot = {
      index,
      paper: this.isPaper(index),
      worker,
      alive: true,
      pending: new Map(),
      unsigned: 0,
      lastUsed: 0,
      ready: new Promise((r) => (onReady = r)),
      closed: new Promise((r) => (onClosed = r)),
      spawnedAt: Date.now(),
    };
    worker.on("message", (m: WorkerToMain) => {
      if (m.t === "ready") onReady();
      else if (m.t === "closed") onClosed();
      else this.onMessage(slot, m);
    });
    worker.on("error", (err) =>
      this.opts.logger?.error({ worker: index, error: err.message }, "Execution worker error"),
    );
    worker.on("exit", (code) => {
      onReady();
      onClosed();
      if (!slot.alive) return;
      slot.alive = false;
      if (this.closing) return;
      void this.recover(slot, code);
    });
    for (const keys of this.#accounts.values())
      if (this.paperAccount(keys.accountId) === slot.paper)
        worker.postMessage({ t: "setAccount", keys } satisfies MainToWorker);
    return slot;
  }

  /* ---------------------------------------------------------------- routing */

  private route(botId: string, accountId: string): Slot {
    const sticky = this.bots.get(botId);
    if (sticky && sticky.slot.alive) return sticky.slot;
    const paper = this.paperAccount(accountId);
    let best: Slot | undefined;
    for (const s of this.slots) {
      if (!s.alive || s.paper !== paper) continue;
      if (!best || s.unsigned < best.unsigned || (s.unsigned === best.unsigned && s.lastUsed > best.lastUsed)) best = s;
    }
    return best ?? (paper ? this.slots[this.opts.workers]! : this.slots[0]!);
  }

  private track(slot: Slot, botId: string): void {
    const b = this.bots.get(botId);
    if (b && b.slot === slot) b.n++;
    else this.bots.set(botId, { slot, n: 1 });
  }

  private untrack(slot: Slot, botId: string): void {
    const b = this.bots.get(botId);
    if (!b || b.slot !== slot) return;
    if (--b.n <= 0) this.bots.delete(botId);
  }

  private dispatch(slot: Slot, p: Pending, msg: (id: number) => MainToWorker): void {
    if (!slot.alive) {
      // Every worker is dead (a respawn backoff): nothing was sent.
      this.settle(slot.index, [p], []);
      return;
    }
    const id = this.nextId++;
    slot.pending.set(id, p);
    slot.lastUsed = id;
    this.hot.touch();
    if (p.kind !== "cancel") {
      (p as Tracked).cpu = true;
      slot.unsigned++;
    }
    this.track(slot, p.botId);
    slot.worker.postMessage(msg(id));
  }

  private remember(clientOrderId: string, slot: Slot): void {
    if (this.orderWorker.size >= ORDER_WORKER_CAP) this.orderWorker.delete(this.orderWorker.keys().next().value!);
    this.orderWorker.set(clientOrderId, slot.index);
  }

  /* ---------------------------------------------------------------- ExecutionPool */

  setAccount(keys: ExecutionAccountKeys): void {
    this.#accounts.set(keys.accountId, keys);
    const paper = this.paperAccount(keys.accountId);
    for (const s of this.slots)
      if (s.alive && s.paper === paper) s.worker.postMessage({ t: "setAccount", keys } satisfies MainToWorker);
  }

  removeAccount(accountId: string): void {
    this.#accounts.delete(accountId);
    for (const s of this.slots)
      if (s.alive) s.worker.postMessage({ t: "removeAccount", accountId } satisfies MainToWorker);
  }

  submit(intents: readonly SubmitIntent[], cb: SubmitCallbacks): void {
    if (intents.length === 0) return;
    const botId = intents[0]!.botId;
    const slot = this.route(botId, intents[0]!.accountId);
    const ids = intents.map((i) => i.clientOrderId);
    for (const id of ids) this.remember(id, slot);
    this.dispatch(slot, { kind: "submit", botId, ids, signed: new Set(), resend: false, cb }, (id) => ({
      t: "submit",
      id,
      intents: [...intents],
    }));
  }

  cancel(accountId: string, botId: string, orderIds: readonly string[], cb: (o: CancelOutcome) => void): void {
    this.dispatch(this.route(botId, accountId), { kind: "cancel", botId, cb }, (id) => ({
      t: "cancel",
      id,
      accountId,
      orderIds: [...orderIds],
    }));
  }

  resend(accountId: string, botId: string, clientOrderId: string, cb: SubmitCallbacks): void {
    const known = this.orderWorker.get(clientOrderId);
    const slot =
      known !== undefined && this.slots[known]?.alive && !this.bots.has(botId)
        ? this.slots[known]!
        : this.route(botId, accountId);
    this.dispatch(slot, { kind: "submit", botId, ids: [clientOrderId], signed: new Set(), resend: true, cb }, (id) => ({
      t: "resend",
      id,
      accountId,
      botId,
      clientOrderId,
    }));
  }

  prepare(handle: string, intent: SubmitIntent, cb: PrepareCallbacks): void {
    const slot = this.route(intent.botId, intent.accountId);
    // The worker's own deadline starts when it signs (later), so this one expires first.
    this.handles.set(handle, {
      slot,
      fingerprint: intentFingerprint(intent),
      deadline: Date.now() + this.prepareTtlMs - 1_000,
      failed: false,
    });
    this.dispatch(slot, { kind: "prepare", botId: intent.botId, handle, cb }, (id) => ({
      t: "prepare",
      id,
      handle,
      intent,
    }));
  }

  submitPrepared(handle: string, intent: SubmitIntent, cb: SubmitCallbacks): boolean {
    const h = this.handles.get(handle);
    if (!h) return false;
    if (h.failed || !h.slot.alive || Date.now() >= h.deadline) {
      this.handles.delete(handle);
      return false;
    }
    if (h.fingerprint !== intentFingerprint(intent)) return false;
    this.handles.delete(handle);
    this.remember(intent.clientOrderId, h.slot);
    this.dispatch(
      h.slot,
      { kind: "submit", botId: intent.botId, ids: [intent.clientOrderId], signed: new Set(), resend: false, cb },
      (id) => ({
        t: "submitPrepared",
        id,
        handle,
        intent,
      }),
    );
    return true;
  }

  onWorkerLost(cb: (clientOrderIds: string[]) => void): void {
    this.lostListeners.push(cb);
  }

  inFlight(): number {
    let n = 0;
    for (const s of this.slots) n += s.pending.size;
    return n;
  }

  /** Waits (≤ 3 s) for in-flight requests, then closes every worker (≤ 3 s more): journal segments closed, sockets drained. */
  async close(): Promise<void> {
    if (this.closing) return;
    const deadline = Date.now() + CLOSE_TIMEOUT_MS;
    while (this.inFlight() > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    this.closing = true;
    this.hot.stop();
    clearInterval(this.sweep);
    for (const t of this.respawnTimers) clearTimeout(t);
    this.respawnTimers.clear();
    await Promise.all(
      this.slots.map(async (s) => {
        if (s.alive) s.worker.postMessage({ t: "close" } satisfies MainToWorker);
        const timer = setTimeout(() => void s.worker.terminate(), CLOSE_TIMEOUT_MS);
        await s.closed;
        clearTimeout(timer);
        s.alive = false;
        await s.worker.terminate();
      }),
    );
    this.#accounts.clear();
  }

  /** Kills a worker as a crash would (tests, chaos drills); the pool recovers it. */
  async terminateWorker(index: number): Promise<void> {
    await this.slots[index]?.worker.terminate();
  }

  toJSON(): { workers: number; inFlight: number } {
    return { workers: this.slots.length, inFlight: this.inFlight() };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `WorkerExecutionPool(${this.slots.length} workers, ${this.inFlight()} in flight)`;
  }

  /* ---------------------------------------------------------------- worker messages */

  private onMessage(slot: Slot, m: WorkerToMain): void {
    this.hot.touch();
    switch (m.t) {
      case "signed": {
        const p = slot.pending.get(m.id);
        if (p?.kind !== "submit") return;
        this.signedOff(slot, p);
        for (const msg of m.msgs) {
          p.signed.add(msg.clientOrderId);
          this.call(() => p.cb.onSigned(msg));
        }
        return;
      }
      case "result": {
        const p = this.finish(slot, m.id);
        if (p?.kind === "submit") this.call(() => p.cb.onResult(fromWireOutcomes(m.outcomes), m.timings, m.rateLimit));
        return;
      }
      case "cancelResult": {
        const p = this.finish(slot, m.id);
        if (p?.kind === "cancel") this.call(() => p.cb(fromWireCancel(m.outcome)));
        return;
      }
      case "prepared": {
        const p = this.finish(slot, m.id);
        if (p?.kind === "prepare") this.call(() => p.cb.onPrepared(m.handle, m.msg));
        return;
      }
      case "prepareError": {
        const p = this.finish(slot, m.id);
        const h = this.handles.get(m.handle);
        if (h && h.slot === slot) this.handles.delete(m.handle);
        if (p?.kind === "prepare") this.call(() => p.cb.onError(m.handle, new Error(m.message)));
        return;
      }
      case "ackCheck": {
        const check = this.opts.ackCheck;
        const reply = (acked: string[]): void => {
          if (slot.alive) slot.worker.postMessage({ t: "ack", reqId: m.reqId, acked } satisfies MainToWorker);
        };
        if (!check) return reply([]);
        check(m.hashes).then(
          (set) => reply([...set]),
          (err: unknown) => {
            this.opts.logger?.warn(
              { error: err instanceof Error ? err.message : String(err) },
              "Journal ack check failed",
            );
            reply([]);
          },
        );
        return;
      }
      case "log":
        this.opts.logger?.[m.level]({ ...m.ctx }, m.msg);
        return;
    }
  }

  private finish(slot: Slot, id: number): Pending | undefined {
    const p = slot.pending.get(id);
    if (!p) return undefined;
    slot.pending.delete(id);
    this.untrack(slot, p.botId);
    this.signedOff(slot, p);
    return p;
  }

  private signedOff(slot: Slot, p: Tracked): void {
    if (!p.cpu) return;
    p.cpu = false;
    slot.unsigned--;
  }

  /** Engine callbacks must not break the pool's bookkeeping. */
  private call(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.opts.logger?.error({ error: err instanceof Error ? err.message : String(err) }, "Execution callback threw");
    }
  }

  private sweepHandles(): void {
    const now = Date.now();
    for (const [k, h] of this.handles) if (now >= h.deadline || !h.slot.alive) this.handles.delete(k);
  }

  /* ---------------------------------------------------------------- crash recovery */

  private async recover(dead: Slot, code: number): Promise<void> {
    const i = dead.index;
    this.crashes[i] = Date.now() - dead.spawnedAt >= STABLE_MS ? 0 : this.crashes[i]! + 1;
    const n = this.crashes[i]!;
    const delay = n <= 1 ? 0 : Math.min(RESPAWN_MAX_MS, RESPAWN_BASE_MS * 2 ** (n - 2));
    this.opts.logger?.error(
      { worker: i, code, quickDeaths: n, respawnInMs: delay },
      n >= CRASH_LOOP ? "Execution worker is crash-looping" : "Execution worker died, respawning",
    );
    if (delay === 0) this.slots[i] = this.spawn(i);
    else {
      const t = setTimeout(() => {
        this.respawnTimers.delete(t);
        if (!this.closing) this.slots[i] = this.spawn(i);
      }, delay);
      this.respawnTimers.add(t);
    }
    for (const [bot, b] of this.bots) if (b.slot === dead) this.bots.delete(bot);
    for (const [k, h] of this.handles) if (h.slot === dead) this.handles.delete(k);
    const pending = [...dead.pending.values()];
    dead.pending.clear();

    let tail: JournalEntry[] | null = null;
    try {
      tail = await readTail(this.dirOf(i), 2);
    } catch (err) {
      this.opts.logger?.error(
        { worker: i, error: err instanceof Error ? err.message : String(err) },
        "Journal tail unreadable: every in-flight order of the worker goes unknown",
      );
    }
    this.settle(i, pending, tail);
  }

  /**
   * Callbacks of the requests of a dead worker, by its journal tail: `[]` = nothing was journaled, so nothing was sent;
   * `null` = the journal cannot be read, so nothing is known.
   */
  private settle(index: number, pending: Pending[], tail: JournalEntry[] | null): void {
    const byId = new Map(tail?.map((e) => [e.clientOrderId, e]));
    const lost: string[] = [];
    const crashed = (): VenueError => new VenueError("network", "Execution worker crashed", null, null, null);
    for (const p of pending) {
      if (p.kind === "cancel") {
        this.call(() => p.cb({ ok: false, result: null, error: crashed(), rateLimit: null, timings: ZERO_TIMINGS }));
      } else if (p.kind === "prepare") {
        this.call(() => p.cb.onError(p.handle, new Error("Execution worker crashed")));
      } else {
        const notSent: SubmitOutcome[] = [];
        for (const cid of p.ids) {
          const e = byId.get(cid);
          // "Not sent" needs proof: a readable journal without the order. Even then a reported signature means the line
          // was written and the POST followed, and a resent order was journaled before its first send, maybe by another
          // worker.
          if (tail && !e && !p.resend && !p.signed.has(cid)) {
            notSent.push({
              clientOrderId: cid,
              ok: false,
              error: new VenueError("network", "Execution worker crashed before sending"),
              lost: false,
            });
            continue;
          }
          if (e && !p.signed.has(cid)) {
            const msg = signedOfEntry(e);
            if (msg) this.call(() => p.cb.onSigned(msg));
          }
          lost.push(cid);
        }
        if (notSent.length > 0) this.call(() => p.cb.onResult(notSent, ZERO_TIMINGS, null));
      }
    }
    if (lost.length > 0) {
      this.opts.logger?.warn(
        { worker: index, orders: lost.length },
        "In-flight orders of a crashed execution worker go unknown",
      );
      for (const l of this.lostListeners) this.call(() => l(lost));
    }
  }
}

function signedOfEntry(e: JournalEntry): SignedMsg | null {
  const o = (e.body as { order?: { salt?: unknown; makerAmount?: unknown; takerAmount?: unknown } }).order;
  if (!o || typeof o.salt !== "number" || typeof o.makerAmount !== "string" || typeof o.takerAmount !== "string")
    return null;
  return {
    clientOrderId: e.clientOrderId,
    orderHash: e.orderHash,
    salt: o.salt,
    signedTs: e.signedTs,
    makerAmount: BigInt(o.makerAmount),
    takerAmount: BigInt(o.takerAmount),
  };
}
