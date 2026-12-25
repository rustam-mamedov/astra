/**
 * The paper venue worker thread: waits for `init{keys}`, starts the runtime (epoch, load, restore,
 * keys, listen) on its own postgres.js pool and answers the host's RPCs. A failed commit, or any failure to start,
 * exits the thread with code 1: the host restarts it and the new worker reloads from Postgres.
 */
import { parentPort, workerData } from "node:worker_threads";
import { createSql } from "../../db/sql.js";
import { DataApiClient } from "../polymarket/data-api.js";
import { ClobClient } from "../polymarket/clob.js";
import { GammaClient } from "../polymarket/gamma.js";
import { HttpTransport, ServerClock } from "../transport.js";
import type { Address } from "../types.js";
import type { FromWorker, PaperRpcMethod, PaperWorkerData, ToWorker } from "./protocol.js";
import { startPaperRuntime, type PaperRuntime, type PaperUpstream } from "./runtime.js";
import { PaperVenueError, type PaperKey, type PaperOp } from "./types.js";

if (!parentPort) throw new Error("paper worker must run in a worker thread");
const port = parentPort;
const cfg = workerData as PaperWorkerData;

const post = (m: FromWorker) => port.postMessage(m);
const log = (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) =>
  post({ type: "log", level, msg, ...(fields ? { fields } : {}) });

// Raw SQL only: no drizzle (start-up time).
const sql = createSql({
  DATABASE_URL: cfg.databaseUrl,
  DATABASE_PASSWORD: cfg.databasePassword,
  DATABASE_POOL_MAX: 4,
  applicationName: "astra-paper",
});

let runtime: PaperRuntime | null = null;
let starting = false;
let crash: "inCommit" | "afterCommit" | null = null;
const early: ToWorker[] = [];
const transports: HttpTransport[] = [];

function die(err: unknown): never {
  post({ type: "fatal", error: String(err instanceof Error ? (err.stack ?? err.message) : err) });
  process.exit(1);
}

function upstream(clock: ServerClock): PaperUpstream {
  const t = (origin: string, service: string) => {
    const x = new HttpTransport({ origin, service, connections: 2 });
    transports.push(x);
    return x;
  };
  const up: PaperUpstream = {};
  if (cfg.gammaUrl) {
    const gamma = new GammaClient(t(cfg.gammaUrl, "gamma"), { onMalformed: () => {} });
    up.markets = async (ids) => {
      const out = [];
      for await (const m of gamma.markets({ conditionIds: [...ids] }))
        out.push({ conditionId: m.conditionId, closed: m.closed, acceptingOrders: m.acceptingOrders });
      return out;
    };
  }
  if (cfg.dataUrl) {
    const data = new DataApiClient(t(cfg.dataUrl, "data"));
    up.resolutions = (ids) => data.resolutions(ids);
  }
  if (cfg.clobUrl) {
    const clob = new ClobClient({ transport: t(cfg.clobUrl, "clob"), clock });
    up.book = (id) => clob.book(id);
    up.syncClock = async () => void (await clob.syncTime());
  }
  return up;
}

async function start(m: Extract<ToWorker, { type: "init" }>): Promise<void> {
  const clock = new ServerClock();
  runtime = await startPaperRuntime({
    sql,
    host: cfg.host,
    port: cfg.port,
    latency: cfg.latency,
    marketData: cfg.marketWsUrl ? { url: cfg.marketWsUrl } : { factory: noMarketData, isStale: () => true },
    upstream: upstream(clock),
    clock,
    keys: m.keys,
    markets: m.markets,
    calibration: m.calibration,
    mineMs: cfg.mineMs,
    confirmMs: cfg.confirmMs,
    heartbeatWindowMs: cfg.heartbeatWindowMs,
    deadManMs: cfg.deadManMs,
    rateLimits: cfg.rateLimits === false ? false : undefined,
    verifySignatures: cfg.verifySignatures,
    log,
    onFatal: (err) => die(err),
    writeHook: async () => {
      if (crash === "inCommit") process.exit(1);
    },
    afterCommit: () => {
      if (crash === "afterCommit") process.exit(1);
    },
  });
  post({
    type: "listening",
    port: runtime.port,
    restoredAt: runtime.restoredAt,
    epoch: runtime.epoch,
    loaded: runtime.loaded,
  });
  const stats = setInterval(
    () => runtime && post({ type: "stats", stats: runtime.stats() }),
    cfg.statsIntervalMs ?? 5_000,
  );
  stats.unref();
  for (const x of early.splice(0)) handle(x);
}

/** No market data source: every book is empty and stale. */
const noMarketData = () => ({ subscribe: () => {}, book: () => null, close: async () => {} });

async function rpc(r: PaperRuntime, method: PaperRpcMethod, args: unknown[]): Promise<unknown> {
  const a = r.accounts;
  switch (method) {
    case "registerKey":
      return a.registerKey(args[0] as PaperKey);
    case "createWallet":
      return a.createWallet(args[0] as PaperOp, args[1] as { accountId: string; wallet: Address; initialCash: bigint });
    case "deposit":
      return a.deposit(args[0] as PaperOp, args[1] as Address, args[2] as bigint);
    case "withdraw":
      return a.withdraw(args[0] as PaperOp, args[1] as Address, args[2] as bigint);
    case "closeWallet":
      return a.closeWallet(args[0] as Address);
    case "balances":
      return a.balances(args[0] as Address);
    case "positions":
      return a.positions(args[0] as Address);
    case "redeemable":
      return a.redeemable(args[0] as Address, args[1] as string[]);
    case "redeem":
      return a.redeem(args[0] as Address, args[1] as { conditionId: string; negRisk: boolean }[]);
    case "tokenBalances":
      return a.tokenBalances(args[0] as Address, args[1] as string[]);
  }
}

function handle(m: ToWorker): void {
  if (m.type === "crash") {
    crash = m.when;
    return;
  }
  if (m.type === "stop") {
    void (async () => {
      await runtime?.stop().catch(() => {});
      for (const t of transports) await t.close().catch(() => {});
      await sql.end({ timeout: 5 }).catch(() => {});
      post({ type: "stopped" });
      process.exit(0);
    })();
    return;
  }
  if (m.type === "init") {
    if (starting || runtime) return;
    starting = true;
    start(m).catch(die);
    return;
  }
  const r = runtime;
  if (!r) return void early.push(m);
  switch (m.type) {
    case "rpc":
      rpc(r, m.method, m.args).then(
        (value) => post({ type: "rpc", id: m.id, ok: true, value }),
        (err: unknown) =>
          post(
            err instanceof PaperVenueError
              ? { type: "rpc", id: m.id, ok: false, code: err.code, message: err.message }
              : { type: "rpc", id: m.id, ok: false, code: "internal", message: String(err) },
          ),
      );
      return;
    case "retain":
      return r.retain(m.params);
    case "release":
      return r.release(m.ids);
    case "params":
      return r.marketParams(m.params);
    case "calibration":
      return r.rttCalibration(m.calibration);
  }
}

port.on("message", (m: ToWorker) => {
  try {
    handle(m);
  } catch (err) {
    log("error", "paper worker: message failed", { type: m.type, err: String(err) });
  }
});
