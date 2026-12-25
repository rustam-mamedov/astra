import type { Worker } from "node:worker_threads";
import type { Logger } from "pino";
import { Counter, Gauge, type Registry } from "prom-client";
import { spawnWorker } from "../../common/worker.js";
import type { Address, RedeemMarket, RedeemOutcome, VenuePosition } from "../types.js";
import type { LatencyMode } from "./latency.js";
import type { FromWorker, PaperRpcMethod, PaperWorkerData, ToWorker } from "./protocol.js";
import type { PaperRuntimeStats } from "./runtime.js";
import {
  PaperVenueError,
  type PaperBalances,
  type PaperKey,
  type PaperLedgerResult,
  type PaperMarketParams,
  type PaperOp,
  type PaperOrigin,
  type PaperVenue,
  type PaperVenueEvents,
  type PaperVenueHealth,
  type RttCalibration,
} from "./types.js";

/**
 * The paper venue host: runs the venue in a worker thread (heap 512 MiB) and restarts it when it
 * dies (backoff 1 → 30 s) on the port of the first bind.
 *
 * - Keys: the host holds the registry of L2 keys (never in Postgres); every (re)start sends them with `init`, and
 *   the worker listens only once they are loaded. `registerKey` joins the registry on the worker's ack.
 * - Restart: the worker's exit → `down` and `suspended(accountIds)` (once per outage), in-flight RPCs reject
 *   `unavailable`; the next listen → `recovered({ accountIds, listenAt })` (`listenAt` = this host's clock when
 *   the message arrived, after the worker restored everything) and `up`.
 * - Market interest is ref-counted here per condition id; the worker gets the retained markets' parameters with
 *   every `init` and `retain`, plus the last RTT calibration.
 */

export interface WorkerPaperVenueOptions {
  databaseUrl: string;
  databasePassword?: string | undefined;
  /** `PAPER_VENUE_HOST` (default 127.0.0.1). */
  host?: string;
  /** `PAPER_VENUE_PORT` (default 7391; 0 = any, reused by restarts). */
  port?: number;
  latency?: LatencyMode;
  marketWsUrl: string | null;
  clobUrl?: string;
  gammaUrl?: string;
  dataUrl?: string;
  mineMs?: number;
  confirmMs?: number;
  heartbeatWindowMs?: number;
  deadManMs?: number;
  /** Tests: `false` disables the Standard-tier rate limits. */
  rateLimits?: boolean;
  /** Tests: `false` accepts unsigned orders. */
  verifySignatures?: boolean;
  log: Logger;
  registry?: Registry;
  /** An RPC unanswered this long rejects `unavailable` (default 10 s). */
  rpcTimeoutMs?: number;
  backoffMs?: { min: number; max: number };
  maxHeapMb?: number;
  statsIntervalMs?: number;
  /** Clock of `listenAt` (the engine core's `now`). */
  now?: () => number;
}

interface PaperMetrics {
  up: Gauge;
  lag: Gauge;
  latePrints: Counter;
  restarts: Counter;
}

const metricsCache = new WeakMap<Registry, PaperMetrics>();

function paperMetrics(registry: Registry): PaperMetrics {
  const hit = metricsCache.get(registry);
  if (hit) return hit;
  const registers = [registry];
  const m: PaperMetrics = {
    up: new Gauge({
      name: "astra_paper_venue_up",
      help: "The paper venue worker listens with its keys loaded (1) or is down / restarting (0)",
      registers,
    }),
    lag: new Gauge({
      name: "astra_paper_ws_lag_seconds",
      help: "EWMA lag of the paper worker's own market WS (venue timestamp to receipt), seconds",
      registers,
    }),
    latePrints: new Counter({
      name: "astra_paper_late_prints_total",
      help: "Trade prints the paper fill model received later than W_pool",
      registers,
    }),
    restarts: new Counter({ name: "astra_paper_venue_restarts_total", help: "Paper venue worker restarts", registers }),
  };
  metricsCache.set(registry, m);
  return m;
}

type State = "idle" | "starting" | "up" | "down" | "stopped";
type Listeners = { [K in keyof PaperVenueEvents]: Set<PaperVenueEvents[K]> };

interface Pending {
  resolve(v: unknown): void;
  reject(e: unknown): void;
  timer: NodeJS.Timeout;
}

export class WorkerPaperVenue implements PaperVenue {
  origin: PaperOrigin | null = null;
  private worker: Worker | null = null;
  private state: State = "idle";
  private boundPort: number | null = null;
  private readonly keys = new Map<string, PaperKey>();
  private readonly retained = new Map<string, { count: number; params: PaperMarketParams }>();
  private calibration: RttCalibration | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private readonly listeners: Listeners = {
    suspended: new Set(),
    recovered: new Set(),
    down: new Set(),
    up: new Set(),
  };
  private restarts = 0;
  /** An outage is in progress (`suspended` was emitted). */
  private outage = false;
  private backoff: number;
  private restartTimer: NodeJS.Timeout | null = null;
  private readyWaiters: ((ok: boolean) => void)[] = [];
  private startPromise: Promise<void> | null = null;
  private startSettle: (() => void) | null = null;
  private stats: PaperRuntimeStats | null = null;
  private latePrintsSeen = 0;
  private lastListen: { restoredAt: number; listenAt: number; epoch: bigint } | null = null;
  private readonly metrics: PaperMetrics | null;
  private readonly log: Logger;

  constructor(private readonly o: WorkerPaperVenueOptions) {
    this.backoff = o.backoffMs?.min ?? 1_000;
    this.metrics = o.registry ? paperMetrics(o.registry) : null;
    this.metrics?.up.set(0);
    this.log = o.log.child({ component: "paper-venue" });
  }

  /* ------------------------------------------------------------ lifecycle */

  start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise<void>((resolve) => (this.startSettle = resolve));
    this.spawn();
    return this.startPromise;
  }

  ready(timeoutMs: number): Promise<boolean> {
    if (this.state === "up") return Promise.resolve(true);
    if (this.state === "stopped") return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter((w) => w !== done);
        resolve(false);
      }, timeoutMs);
      timer.unref();
      this.readyWaiters.push(done);
    });
  }

  async stop(): Promise<void> {
    if (this.state === "stopped") return;
    const wasUp = this.state === "up";
    this.state = "stopped";
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.startSettle?.();
    for (const r of this.readyWaiters.splice(0)) r(false);
    const w = this.worker;
    if (w) {
      const exited = new Promise<void>((resolve) => w.once("exit", () => resolve()));
      this.post({ type: "stop" });
      const timer = setTimeout(() => void w.terminate(), 5_000);
      await exited;
      clearTimeout(timer);
    }
    this.worker = null;
    this.failPending("the paper venue stopped");
    this.metrics?.up.set(0);
    if (wasUp) this.emit("down");
  }

  health(): PaperVenueHealth {
    return {
      up: this.state === "up",
      restarts: this.restarts,
      details: {
        state: this.state,
        port: this.boundPort,
        ...(this.stats ?? {}),
        ...(this.lastListen
          ? {
              lastListenAt: this.lastListen.listenAt,
              restoredAt: this.lastListen.restoredAt,
              epoch: String(this.lastListen.epoch),
            }
          : {}),
      },
    };
  }

  on<K extends keyof PaperVenueEvents>(event: K, cb: PaperVenueEvents[K]): () => void {
    const set = this.listeners[event] as Set<PaperVenueEvents[K]>;
    set.add(cb);
    return () => void set.delete(cb);
  }

  /* ------------------------------------------------------------ RPCs */

  async registerKey(key: PaperKey): Promise<void> {
    await this.call("registerKey", key);
    this.keys.set(key.apiKey, { ...key });
  }

  createWallet(
    op: PaperOp,
    w: { accountId: string; wallet: Address; initialCash: bigint },
  ): Promise<PaperLedgerResult> {
    return this.call("createWallet", op, w) as Promise<PaperLedgerResult>;
  }

  deposit(op: PaperOp, wallet: Address, amount: bigint): Promise<PaperLedgerResult> {
    return this.call("deposit", op, wallet, amount) as Promise<PaperLedgerResult>;
  }

  withdraw(op: PaperOp, wallet: Address, amount: bigint): Promise<PaperLedgerResult> {
    return this.call("withdraw", op, wallet, amount) as Promise<PaperLedgerResult>;
  }

  async closeWallet(wallet: Address): Promise<void> {
    await this.call("closeWallet", wallet);
    for (const [k, v] of this.keys) if (v.wallet.toLowerCase() === wallet.toLowerCase()) this.keys.delete(k);
  }

  balances(wallet: Address): Promise<PaperBalances> {
    return this.call("balances", wallet) as Promise<PaperBalances>;
  }

  positions(wallet: Address): Promise<VenuePosition[]> {
    return this.call("positions", wallet) as Promise<VenuePosition[]>;
  }

  redeemable(wallet: Address, conditionIds: readonly string[]): Promise<Set<string>> {
    return this.call("redeemable", wallet, [...conditionIds]) as Promise<Set<string>>;
  }

  redeem(wallet: Address, markets: readonly RedeemMarket[]): Promise<RedeemOutcome> {
    return this.call(
      "redeem",
      wallet,
      markets.map((m) => ({ ...m })),
    ) as Promise<RedeemOutcome>;
  }

  tokenBalances(wallet: Address, tokenIds: readonly string[]): Promise<Map<string, bigint>> {
    return this.call("tokenBalances", wallet, [...tokenIds]) as Promise<Map<string, bigint>>;
  }

  /* ------------------------------------------------------------ market interest */

  retain(params: readonly PaperMarketParams[]): void {
    for (const p of params) {
      const k = p.market.conditionId.toLowerCase();
      const cur = this.retained.get(k);
      this.retained.set(k, { count: (cur?.count ?? 0) + 1, params: p });
    }
    if (params.length) this.post({ type: "retain", params: [...params] });
  }

  release(conditionIds: readonly string[]): void {
    const gone: string[] = [];
    for (const id of conditionIds) {
      const k = id.toLowerCase();
      const cur = this.retained.get(k);
      if (!cur) continue;
      if (--cur.count > 0) continue;
      this.retained.delete(k);
      gone.push(k);
    }
    if (gone.length) this.post({ type: "release", ids: gone });
  }

  marketParams(params: readonly PaperMarketParams[]): void {
    for (const p of params) {
      const cur = this.retained.get(p.market.conditionId.toLowerCase());
      if (cur) cur.params = p;
    }
    if (params.length) this.post({ type: "params", params: [...params] });
  }

  rttCalibration(snapshot: RttCalibration): void {
    this.calibration = snapshot;
    this.post({ type: "calibration", calibration: snapshot });
  }

  /* ------------------------------------------------------------ tests */

  /** Tests: kills the worker thread (a crash). */
  async crash(): Promise<void> {
    await this.worker?.terminate();
  }

  /** Tests: the worker exits inside its next commit transaction, or right after the commit. */
  crashOnNextCommit(when: "inCommit" | "afterCommit"): void {
    this.post({ type: "crash", when });
  }

  /** Tests: when the last listen happened and when the worker had restored its state. */
  get lastListenInfo(): { restoredAt: number; listenAt: number; epoch: bigint } | null {
    return this.lastListen;
  }

  /* ------------------------------------------------------------ internals */

  private emit<K extends keyof PaperVenueEvents>(event: K, ...args: Parameters<PaperVenueEvents[K]>): void {
    for (const cb of this.listeners[event]) {
      try {
        (cb as (...a: Parameters<PaperVenueEvents[K]>) => void)(...args);
      } catch (err) {
        this.log.error({ err: String(err), event }, "paper venue listener failed");
      }
    }
  }

  private accountIds(): string[] {
    return [...new Set([...this.keys.values()].map((k) => k.accountId))];
  }

  private post(m: ToWorker): void {
    this.worker?.postMessage(m);
  }

  private call(method: PaperRpcMethod, ...args: unknown[]): Promise<unknown> {
    const w = this.worker;
    if (!w || this.state === "down" || this.state === "stopped" || this.state === "idle") {
      return Promise.reject(new PaperVenueError("unavailable", "Paper venue is not running"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new PaperVenueError("unavailable", `Paper venue did not answer ${method}`));
      }, this.o.rpcTimeoutMs ?? 10_000);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      w.postMessage({ type: "rpc", id, method, args } satisfies ToWorker);
    });
  }

  private failPending(why: string): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new PaperVenueError("unavailable", why));
    }
    this.pending.clear();
  }

  private spawn(): void {
    if (this.state === "stopped") return;
    const data: PaperWorkerData = {
      databaseUrl: this.o.databaseUrl,
      databasePassword: this.o.databasePassword,
      host: this.o.host ?? "127.0.0.1",
      port: this.boundPort ?? this.o.port ?? 7391,
      latency: this.o.latency ?? "model",
      marketWsUrl: this.o.marketWsUrl,
      clobUrl: this.o.clobUrl,
      gammaUrl: this.o.gammaUrl,
      dataUrl: this.o.dataUrl,
      mineMs: this.o.mineMs,
      confirmMs: this.o.confirmMs,
      heartbeatWindowMs: this.o.heartbeatWindowMs,
      deadManMs: this.o.deadManMs,
      rateLimits: this.o.rateLimits,
      verifySignatures: this.o.verifySignatures,
      statsIntervalMs: this.o.statsIntervalMs,
    };
    const w = spawnWorker(import.meta.url, "worker", {
      workerData: data,
      name: "astra-paper",
      resourceLimits: { maxOldGenerationSizeMb: this.o.maxHeapMb ?? 512 },
    });
    this.worker = w;
    this.state = "starting";
    this.latePrintsSeen = 0;
    w.on("message", (m: FromWorker) => this.onMessage(w, m));
    w.on("error", (err) => this.log.error({ err: String(err) }, "paper venue worker error"));
    w.on("exit", (code) => this.onExit(w, code));
    w.postMessage({
      type: "init",
      keys: [...this.keys.values()],
      markets: [...this.retained.values()].map((r) => r.params),
      calibration: this.calibration,
    } satisfies ToWorker);
  }

  private onMessage(w: Worker, m: FromWorker): void {
    if (this.worker !== w) return;
    switch (m.type) {
      case "listening":
        return this.onListening(m);
      case "rpc": {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.ok) p.resolve(m.value);
        else p.reject(m.code === "internal" ? new Error(m.message) : new PaperVenueError(m.code, m.message));
        return;
      }
      case "log":
        this.log[m.level](m.fields ?? {}, m.msg);
        return;
      case "stats":
        this.stats = m.stats;
        this.metrics?.lag.set(m.stats.lagSeconds);
        if (m.stats.latePrints > this.latePrintsSeen)
          this.metrics?.latePrints.inc(m.stats.latePrints - this.latePrintsSeen);
        this.latePrintsSeen = m.stats.latePrints;
        return;
      case "fatal":
        this.log.error({ err: m.error }, "paper venue worker failed");
        return;
      case "stopped":
        return;
    }
  }

  private onListening(m: Extract<FromWorker, { type: "listening" }>): void {
    if (this.state === "stopped") return;
    const listenAt = (this.o.now ?? Date.now)();
    const host = this.o.host ?? "127.0.0.1";
    this.boundPort ??= m.port;
    this.origin ??= { clobUrl: `http://${host}:${m.port}`, userWsUrl: `ws://${host}:${m.port}/ws/user` };
    this.state = "up";
    this.backoff = this.o.backoffMs?.min ?? 1_000;
    this.lastListen = { restoredAt: m.restoredAt, listenAt, epoch: m.epoch };
    this.metrics?.up.set(1);
    this.log.info(
      { port: m.port, epoch: String(m.epoch), ...m.loaded, restarts: this.restarts },
      "paper venue listening",
    );
    if (this.outage) {
      this.outage = false;
      this.emit("recovered", { accountIds: this.accountIds(), listenAt });
    }
    this.emit("up");
    for (const r of this.readyWaiters.splice(0)) r(true);
    this.startSettle?.();
    this.startSettle = null;
  }

  private onExit(w: Worker, code: number): void {
    if (this.worker !== w) return;
    this.worker = null;
    this.failPending("Paper venue restarting");
    if (this.state === "stopped") return;
    const wasUp = this.state === "up";
    this.state = "down";
    this.metrics?.up.set(0);
    this.restarts++;
    this.metrics?.restarts.inc();
    const delay = this.backoff;
    this.backoff = Math.min(this.o.backoffMs?.max ?? 30_000, this.backoff * 2);
    this.log.error({ code, respawnInMs: delay, restarts: this.restarts }, "paper venue worker exited; restarting");
    if (wasUp) this.emit("down");
    if (!this.outage && this.lastListen) {
      this.outage = true;
      this.emit("suspended", this.accountIds());
    }
    // The first start failed: `start()` does not wait for the retries.
    this.startSettle?.();
    this.startSettle = null;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.spawn();
    }, delay);
    this.restartTimer.unref();
  }
}
