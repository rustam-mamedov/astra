/**
 * Engine benchmark: `pnpm bench:engine --help`; `pnpm bench:engine:dist` measures the compiled build.
 *
 * Load: 300 tokens (150 binary markets) of replayed market data at 1000 frames/s and 20 synthetic place / cancel bots
 * (4 accounts × 5 bots: the venue's Standard tier allows 40 orders/s per account), so ~50 orders/s and as many cancels,
 * against the sim exchange in bench mode: fixed latency, no matching, every n-th order filled so that trades are booked
 * too. The venue runs in a child process and sends its frames on a fixed schedule, whether the engine keeps up or not.
 * The engine is the production `TradingStack` with the persister (Postgres), the live snapshot writer (Redis) and logs
 * (pino to a file) enabled.
 *
 * Phases per `EXECUTION_MODE`: the profile; then bot independence. On a fifth account bot B floods far above the rate
 * limit while bot A trades normally (A's orders must neither wait nor be dropped), then A is replaced by a second
 * flooding bot C (each must get its share of the tokens).
 *
 * Paper comparison (`bench/gate.ts`): run A is the above; run B is the same plus `--paper N` active paper bots (≤ 4
 * paper accounts) on a real `WorkerPaperVenue` fed by the same replay (`bench/paper.ts`). They place and cancel resting
 * orders and every `PAPER_TAKE_EVERY`-th placement takes liquidity, so the paper worker's WS, market refresh and commit
 * queue all work. Paper samples are split off; the latency segments stay live-only.
 *
 * The exit code is non-zero when, in the production mode `workers`, a latency budget or A's gate → send p99 under B's
 * flood fails, when A's orders are dropped or the fair share fails in any mode, or when the paper comparison fails. A
 * p99 more than 20% over `bench/baseline.json` is a warning. The latency checks count only on a host with enough CPUs
 * (see `LATENCY_GATED`).
 */
import { fork } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { ONE, type CreateBotInput } from "@astra/shared";
import { sql } from "drizzle-orm";
import { Redis } from "ioredis";
import { destination, pino } from "pino";
import { Registry } from "prom-client";
import { loggerOptions } from "../src/observability/logger.js";
import { EventPublisher } from "../src/bus/events.js";
import type { CommandContext } from "../src/bus/command-consumer.js";
import type { EngineCommand } from "../src/bus/envelope.js";
import { newId } from "../src/common/ids.js";
import { loadEngineConfig } from "../src/config/load.js";
import { EnvKeyProvider, SecretBox } from "../src/crypto/envelope.js";
import { createDb, type DbHandle } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import * as s from "../src/db/schema.js";
import type { Handlers } from "../src/engine/handlers.js";
import type { SegmentStats } from "../src/engine/latency.js";
import { Notifier } from "../src/engine/notifier.js";
import { TradingStack, type VenueEndpoints } from "../src/engine/trading.js";
import {
  gate,
  gateMarkdown,
  readResults,
  type BenchResults,
  type ModeResult,
  type PaperLoad,
  type RestartResult,
  type Summary,
} from "./gate.js";
import {
  benchPaperVenue,
  createPaperAccounts,
  openPaperAccounts,
  PAPER_TAKE_EVERY,
  paperAccountCount,
  paperVenueUrls,
  SplitLatency,
  type PaperSession,
} from "./paper.js";
import { WindowDiag } from "./diag.js";
import { restartTrials } from "./restart.js";
import type { BenchMarket } from "./session.js";
import { BENCH_STRATEGY_ID, benchStrategy, benchStats, type BenchParams } from "./strategy.js";
import type { BenchAccount, VenueReady, VenueStart } from "./venue.js";

const USAGE = `Engine benchmark: latency of the trading engine under a fixed load against a simulated exchange.

Usage: pnpm bench:engine [options]        (bench:engine:dist runs the compiled code)

Needs Docker: Postgres 18 and Redis 8 start in throwaway containers. Set both BENCH_DATABASE_URL and BENCH_REDIS_URL to
use your own instead. The benchmark EMPTIES that database and that Redis server.

  --duration SEC           Measured time per mode (default: 30)
  --warmup SEC             Time before it, not measured (default: 5)
  --indep SEC              Length of each bot-independence phase (default: 12)
  --modes LIST             workers (production), inline (signing on the engine thread, for comparison) (default: both)
  --reference-cpus N       Fail on a latency budget only with at least N CPUs (default: 8); otherwise only report it
  --out FILE               Results as JSON (p50, p90, p99 and max of every segment)
  --report FILE            The printed report as Markdown
  --write-baseline         Save this run's percentiles to bench/baseline.json
  --paper N                Add N active paper bots, 0 to 40 (default: 0)
  --restart-trials N       Restart the engine N times after the phases and time it (default: 0)
  --gate-against FILE      Compare with the --out file of an earlier run on the same host
  --gate-floor-ms MS       Differences under this are not a regression in that comparison (default: 0)
`;

function parseCommandLine() {
  try {
    return parseArgs({
      options: {
        help: { type: "boolean", short: "h", default: false },
        duration: { type: "string", default: "30" },
        warmup: { type: "string", default: "5" },
        indep: { type: "string", default: "12" },
        modes: { type: "string", default: "workers,inline" },
        "write-baseline": { type: "boolean", default: false },
        "reference-cpus": { type: "string", default: "8" },
        out: { type: "string" },
        report: { type: "string" },
        paper: { type: "string", default: "0" },
        "restart-trials": { type: "string", default: "0" },
        "gate-against": { type: "string" },
        "gate-floor-ms": { type: "string", default: "0" },
      },
    }).values;
  } catch (err) {
    console.error(`${(err as Error).message}\nTry --help.`);
    process.exit(2);
  }
}
const args = parseCommandLine();
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}
const DURATION_S = Number(args.duration);
const WARMUP_S = Number(args.warmup);
const INDEP_S = Number(args.indep);
const MODES = args.modes.split(",").map((m) => m.trim()) as ("workers" | "inline")[];
const PAPER_BOTS = Number(args.paper);
const RESTART_TRIALS = Number(args["restart-trials"]);
if (!Number.isInteger(PAPER_BOTS) || PAPER_BOTS < 0 || PAPER_BOTS > 40) throw new Error("--paper: 0…40 bots");
if (!Number.isInteger(RESTART_TRIALS) || RESTART_TRIALS < 0)
  throw new Error("--restart-trials: a non-negative integer");
/** Sources (`bench:engine`, swc-node) or the compiled tree (`bench:engine:dist`: `build-bench/bench`, like production's `dist`). */
const COMPILED = !import.meta.url.endsWith(".ts");
const BASELINE = resolve(import.meta.dirname, COMPILED ? "../../bench" : ".", "baseline.json");
/**
 * The budgets are for a dedicated 8-CPU host. On a smaller one (a 2-CPU CI runner) the engine, its workers, the venue
 * process, Postgres and Redis share two cores and the tails measure the scheduler, not the engine: there the latency
 * budgets are reported, not gated (DEC-030). The correctness checks gate everywhere.
 */
const CPUS = availableParallelism();
const LATENCY_GATED = CPUS >= Number(args["reference-cpus"]);

const PROFILE = { markets: 150, rate: 1000, bots: 20, accounts: 4, latencyMs: 40, fillEvery: 10, intervalMs: 400 };
/** Independence phase: A trades at up to 10 orders/s, B / C flood 10 orders per book event. */
const INDEP = { markets: 10, aIntervalMs: 100, flood: 10 };

/** Latency budgets, ms. */
const BUDGETS: Record<string, { p50?: number; p99: number; label: string }> = {
  ws_to_callbacks: { p50: 0.2, p99: 1, label: "WS frame → strategy callbacks" },
  strategy_callback: { p99: 0.5, label: "strategy callback" },
  place_to_gate: { p50: 0.05, p99: 0.2, label: "place() → risk gate" },
  gate_to_send: { p50: 1, p99: 3, label: "gate → HTTP bytes" },
  ack_to_event: { p50: 0.2, p99: 1, label: "HTTP response → strategy event" },
  fill_to_accounting: { p50: 0.2, p99: 1, label: "user WS trade → accounting + stop-loss" },
  event_loop_delay: { p50: 1, p99: 5, label: "event loop delay" },
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const fmt = (v: number) => (v < 0.1 ? v.toFixed(3) : v < 10 ? v.toFixed(2) : v.toFixed(0));

/* ------------------------------------------------------------------ infrastructure */

interface Infra {
  databaseUrl: string;
  redisUrl: string;
  stop(): Promise<void>;
}

/**
 * Postgres 18 + Redis 8 in throwaway containers, or the servers named for the bench. The bench empties both, so the
 * names are its own: an application's `DATABASE_URL` in the environment must never be taken.
 */
async function infra(): Promise<Infra> {
  const { BENCH_DATABASE_URL: databaseUrl, BENCH_REDIS_URL: redisUrl } = process.env;
  if (databaseUrl && redisUrl) return { databaseUrl, redisUrl, stop: async () => {} };
  if (databaseUrl || redisUrl) throw new Error("set both BENCH_DATABASE_URL and BENCH_REDIS_URL, or neither");
  const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
  const { RedisContainer } = await import("@testcontainers/redis");
  const [pg, redis] = await Promise.all([
    new PostgreSqlContainer("postgres:18").withDatabase("astra").start(),
    new RedisContainer("redis:8").start(),
  ]);
  return {
    databaseUrl: pg.getConnectionUri(),
    redisUrl: redis.getConnectionUrl(),
    stop: async () => void (await Promise.all([pg.stop(), redis.stop()])),
  };
}

async function cleanDatabase(h: DbHandle): Promise<void> {
  const rows = await h.db.execute<{ tablename: string }>(
    sql`select tablename from pg_tables where schemaname = 'public' and tablename not in ('settings', 'system_state') and tablename not like '%migrations%'`,
  );
  const names = rows.map((r) => `"${r.tablename}"`).join(", ");
  if (names) await h.db.execute(sql.raw(`truncate ${names} cascade`));
}

function startVenue(o: Omit<VenueStart, "type">): Promise<{ ready: VenueReady; stop(): Promise<void> }> {
  const child = fork(resolve(import.meta.dirname, COMPILED ? "venue.js" : "venue.ts"), {
    execArgv: process.execArgv,
    stdio: "inherit",
  });
  return new Promise((res, rej) => {
    child.once("error", rej);
    child.once("exit", (code) => rej(new Error(`bench venue exited with ${code}`)));
    child.once("message", (ready: VenueReady) => {
      child.removeAllListeners("exit");
      res({
        ready,
        stop: () =>
          new Promise<void>((done) => {
            child.once("exit", () => done());
            child.send({ type: "stop" });
          }),
      });
    });
    child.send({ type: "start", ...o } satisfies VenueStart);
  });
}

/* ------------------------------------------------------------------ one run */

const command = <T extends "bot.create" | "bot.pause" | "bot.resume">(
  type: T,
  payload: EngineCommand<T>["payload"],
): EngineCommand<T> => ({
  id: newId(),
  type,
  payload,
  replyTo: "bench",
  issuedAt: Date.now(),
  deadlineMs: 60_000,
});
const NO_CTX = undefined as unknown as CommandContext;

async function runMode(
  mode: "workers" | "inline",
  inf: Infra,
): Promise<{ result: ModeResult; restart: RestartResult | null }> {
  console.log(
    `\n[bench] EXECUTION_MODE=${mode}: starting venue and engine${PAPER_BOTS ? ` (+ ${PAPER_BOTS} paper bots)` : ""}`,
  );
  const venue = await startVenue({ ...PROFILE, durationSec: 60, accounts: PROFILE.accounts + 1 });
  const v = venue.ready;
  const journal = mkdtempSync(resolve(tmpdir(), "astra-bench-"));
  const logFile = resolve(journal, "engine.log");
  const env: Record<string, string> = {
    NODE_ENV: "production",
    LOG_LEVEL: "info",
    DATABASE_URL: inf.databaseUrl,
    DATABASE_POOL_MAX: "8",
    REDIS_URL: inf.redisUrl,
    COMMAND_TRANSIT_KEY: randomBytes(32).toString("base64"),
    VENUE_MODE: "sim",
    EXECUTION_MODE: mode,
    EXECUTION_WORKERS: process.env.EXECUTION_WORKERS ?? "auto",
    // The sim exchange speaks HTTP/1.1 only (one request per connection at a time), the venue h2 (many streams on
    // one connection): more connections stand in for the multiplexing, else the bench measures pool queueing.
    EXECUTION_CONNECTIONS: process.env.EXECUTION_CONNECTIONS ?? "16",
    JOURNAL_DIR: journal,
    METRICS_HOST: "127.0.0.1",
    METRICS_PORT: "0",
  };
  const config = loadEngineConfig(env);
  const db = createDb({ ...config, applicationName: "astra-bench" });
  await cleanDatabase(db);
  const redis = new Redis(inf.redisUrl, { maxRetriesPerRequest: 2 });
  await redis.flushall();
  // Logs on, as in production (JSON lines, asynchronous writes), to a file of this run.
  const log = pino(loggerOptions("info", "engine"), destination({ dest: logFile, sync: false }));
  // A master key of this run: the account rows carry sealed secrets like production, so the restart trials'
  // `AccountService` decrypts and opens them (the load phase opens them directly).
  const masterKey = randomBytes(32).toString("base64");
  const box = new SecretBox(new EnvKeyProvider(masterKey));

  const accounts = v.accounts.map((a, i) => ({ id: randomUUID(), name: `Bench ${i + 1}`, ...a }));
  await db.db.insert(s.accounts).values(
    accounts.map((a) => ({
      id: a.id,
      name: a.name,
      walletAddress: a.walletAddress,
      walletType: "DEPOSIT_WALLET",
      signerAddress: a.signerAddress,
      secrets: box.seal(a.id, {
        privateKey: a.privateKey,
        relayerApiKey: "bench",
        clobCreds: JSON.stringify(a.clobCreds),
      }),
      secretsMask: { privateKey: "••••", relayerApiKey: "••••" },
      approvalsOk: true,
      status: "connected",
      realCashMicros: 1_000_000n * ONE,
    })),
  );

  const endpoints: VenueEndpoints = {
    clobUrl: v.clobUrl,
    userWsUrl: v.userWsUrl,
    marketWsUrl: v.marketWsUrl,
    gammaUrl: v.gammaUrl,
    dataUrl: v.gammaUrl,
    polyboltUrl: v.polyboltUrl,
    binanceUrl: v.binanceUrl,
    wallets: null,
    sim: null,
    replay: null,
    close: async () => {},
  };
  // Run A records through the same split sink (nothing is paper there), so both runs pay for the same hooks.
  const lat = new SplitLatency();
  const events = new EventPublisher(redis, newId());
  const def = benchStrategy(v.markets);
  const strategy = (id: string) => (id === BENCH_STRATEGY_ID ? (def as never) : undefined);
  const manifest = (id: string) => (id === BENCH_STRATEGY_ID ? def.manifest : undefined);
  const pv = PAPER_BOTS > 0 ? benchPaperVenue(inf.databaseUrl, paperVenueUrls(v), log) : null;
  const stack = new TradingStack({
    config,
    endpoints,
    db: db.db,
    redis,
    events,
    notifier: new Notifier(db.db, events),
    registry: new Registry(),
    log,
    location: () => "allowed",
    requestSync: () => {},
    latency: lat,
    strategy,
    manifest,
    paperVenue: pv,
  });
  // As the kernel: the paper venue starts in parallel with the trading state.
  if (pv) void pv.start();
  const handlers: Handlers = await stack.start();
  lat.attach(stack);
  for (const a of accounts) {
    stack.opened(
      a.id,
      { accountId: a.id, walletAddress: a.walletAddress, signerAddress: a.signerAddress, apiKey: a.clobCreds.apiKey },
      credsOf(a),
    );
    stack.setRealCash(a.id, 1_000_000n * ONE, Date.now());
    stack.state(a.id, { status: "connected", message: null, closedOnly: false });
  }
  let paperSession: PaperSession | null = null;
  const paperIds: string[] = [];
  if (pv) {
    const paperAccounts = await createPaperAccounts(db.db, box, pv, paperAccountCount(PAPER_BOTS));
    for (const a of paperAccounts) lat.paperAccounts.add(a.id);
    paperSession = await openPaperAccounts(stack, pv, paperAccounts, config.ACCOUNT_SYNC_INTERVAL_MS, log);
    paperIds.push(...paperAccounts.map((a) => a.id));
  }
  await stack.resume();

  const create = async (
    name: string,
    accountId: string,
    markets: readonly BenchMarket[],
    params: Partial<BenchParams>,
  ) => {
    const input: CreateBotInput = {
      name,
      accountId,
      strategyId: BENCH_STRATEGY_ID,
      marketIds: markets.map((m) => m.conditionId),
      params: { intervalMs: PROFILE.intervalMs, flood: 0, maxInFlight: 200, takeEvery: 0, ...params },
      initialBudget: "20000",
      risk: {
        stopLoss: { type: "percent", value: "90", action: "pause" },
        maxOrderUsd: "100",
        maxOpenPositions: 1000,
        maxExposurePerMarket: { type: "usd", value: "100000" },
      },
    } as CreateBotInput;
    const r = (await handlers["bot.create"]!(command("bot.create", { input, start: true }), NO_CTX)) as {
      botId: string;
    };
    return r.botId;
  };
  const pause = (botId: string) => handlers["bot.pause"]!(command("bot.pause", { botId }), NO_CTX);
  const resume = (botId: string) => handlers["bot.resume"]!(command("bot.resume", { botId }), NO_CTX);

  /* -------- profile: 20 bots, every market covered */
  const bots: string[] = [];
  for (let i = 0; i < PROFILE.bots; i++) {
    const markets = v.markets.filter((_, j) => j % PROFILE.bots === i);
    bots.push(await create(`Bench ${i + 1}`, accounts[i % PROFILE.accounts]!.id, markets, {}));
  }
  /* -------- run B: paper bots, every market covered again, running through every phase */
  const paperBots: string[] = [];
  for (let i = 0; i < PAPER_BOTS; i++) {
    const markets = v.markets.filter((_, j) => j % PAPER_BOTS === i);
    const id = await create(`Bench paper ${i + 1}`, paperIds[i % paperIds.length]!, markets, {
      takeEvery: PAPER_TAKE_EVERY,
    });
    paperBots.push(id);
    lat.paperBots.add(id);
  }
  await sleep(WARMUP_S * 1000);
  const eld = monitorEventLoopDelay({ resolution: 1 });
  const before = benchStats.snapshot();
  const hb0 = { ...(paperSession?.heartbeats ?? { ok: 0, failed: 0 }) };
  const sync0 = { ...(paperSession?.syncs ?? { ok: 0, failed: 0 }) };
  const diag = new WindowDiag();
  eld.enable();
  lat.start();
  await diag.start();
  await sleep(DURATION_S * 1000);
  lat.stop();
  eld.disable();
  const diagLine = await diag.stop(`${mode}${PAPER_BOTS ? `-paper${PAPER_BOTS}` : ""}`);
  const after = benchStats.snapshot();
  const recorder = lat.live;
  const segments: Record<string, SegmentStats> = {};
  for (const k of [...Object.keys(BUDGETS).filter((x) => x !== "event_loop_delay"), "exchange_rtt"])
    segments[k] = recorder.stats(k);
  // The histogram counts the whole timer period: the delay is the excess over the 1 ms resolution.
  const lag = (p: number) => Math.max(0, eld.percentile(p) / 1e6 - 1);
  segments.event_loop_delay = {
    count: eld.count,
    p50: lag(50),
    p90: lag(90),
    p99: lag(99),
    max: Math.max(0, eld.max / 1e6 - 1),
  };
  const counts = {
    orders: segments.gate_to_send!.count,
    fills: segments.fill_to_accounting!.count,
    frames: segments.ws_to_callbacks!.count,
    callbacks: segments.strategy_callback!.count,
  };
  const delta = (ids: readonly string[], k: "placed" | "rejected") =>
    ids.reduce((n, id) => n + (after.byBot.get(id)?.[k] ?? 0) - (before.byBot.get(id)?.[k] ?? 0), 0);
  console.log(
    `[bench] ${mode}: ${counts.frames} frames, ${counts.callbacks} callbacks, ${counts.orders} live orders sent, ${counts.fills} live fills in ${DURATION_S} s (${delta(bots, "placed")} placed by the live bots)`,
  );
  console.log(`[bench] ${mode}: diag ${diagLine}`);
  let paper: PaperLoad | null = null;
  if (pv && paperSession) {
    const ps: Record<string, SegmentStats> = {};
    for (const k of ["place_to_gate", "gate_to_send", "ack_to_event", "fill_to_accounting"]) ps[k] = lat.paper.stats(k);
    paper = {
      bots: PAPER_BOTS,
      accounts: paperIds.length,
      segments: ps,
      placed: delta(paperBots, "placed"),
      taken: after.taken - before.taken,
      rejected: delta(paperBots, "rejected"),
      fills: ps.fill_to_accounting!.count,
      health: jsonSafe(pv.health().details ?? {}),
      heartbeats: { ok: paperSession.heartbeats.ok - hb0.ok, failed: paperSession.heartbeats.failed - hb0.failed },
      syncs: { ok: paperSession.syncs.ok - sync0.ok, failed: paperSession.syncs.failed - sync0.failed },
      backlog: paperIds.reduce(
        (n, id) => n + stack.core.router.liveOf(id).filter((o) => o.status === "pending_submit").length,
        0,
      ),
    };
    console.log(
      `[bench] ${mode}: paper ${paper.bots} bots on ${paper.accounts} accounts: ${paper.placed} placed (${paper.taken} taking), ${paper.rejected} rejected, ${ps.gate_to_send!.count} sent, ${paper.backlog} still queued, ${paper.fills} fills; heartbeats ${paper.heartbeats.ok} ok / ${paper.heartbeats.failed} failed; worker ${JSON.stringify(paper.health)}`,
    );
  }

  /* -------- independence: A normal, B floods (same account) */
  for (const id of bots) await pause(id);
  await sleep(2000);
  const acc5 = accounts[PROFILE.accounts]!.id;
  const indepMarkets = v.markets.slice(0, INDEP.markets);
  const a = await create("Bench A", acc5, indepMarkets, { intervalMs: INDEP.aIntervalMs });
  const b = await create("Bench B", acc5, indepMarkets, { flood: INDEP.flood });
  await sleep(3000);
  const s0 = benchStats.snapshot();
  lat.start();
  await sleep(INDEP_S * 1000);
  lat.stop();
  const s1 = benchStats.snapshot();
  const aGate = recorder.botStats(a);
  const aDemand = (s1.byBot.get(a)?.placed ?? 0) - (s0.byBot.get(a)?.placed ?? 0);
  const aRejected = (s1.byBot.get(a)?.rejected ?? 0) - (s0.byBot.get(a)?.rejected ?? 0);
  const bSent = recorder.botStats(b).count;

  /* -------- fair share: A replaced by a second flooding bot C */
  await pause(a);
  const c = await create("Bench C", acc5, indepMarkets, { flood: INDEP.flood });
  await sleep(3000);
  lat.start();
  await sleep(INDEP_S * 1000);
  lat.stop();
  const nb = recorder.botStats(b).count;
  const nc = recorder.botStats(c).count;
  const independence = {
    aDemand,
    aSent: aGate.count,
    aRejected,
    aGateToSend: aGate,
    bSent,
    shareB: nb / Math.max(1, nb + nc),
    shareC: nc / Math.max(1, nb + nc),
  };
  console.log(
    `[bench] ${mode}: independence A demand ${aDemand}, sent ${aGate.count}, rejected ${aRejected}, gate→send p99 ${fmt(aGate.p99)} ms; B sent ${bSent}; fair share B ${(independence.shareB * 100).toFixed(1)}% / C ${(independence.shareC * 100).toFixed(1)}%`,
  );

  // The restart trials resume what production would: the floods are paused, the profile (+ paper) bots run.
  const trials = mode === "workers" ? RESTART_TRIALS : 0;
  if (trials > 0) {
    await pause(b);
    await pause(c);
    for (const id of bots) await resume(id);
    await sleep(1000);
  }
  await stack.stop();
  await paperSession?.stop();
  await pv?.stop();
  let restart: RestartResult | null = null;
  if (trials > 0) {
    console.log(`[bench] ${mode}: ${trials} engine restart trials (+ 1 right after the load phase)`);
    restart = await restartTrials({
      trials,
      env,
      masterKey,
      endpoints,
      upstreamUrl: v.upstreamUrl,
      strategy,
      manifest,
      paper: pv ? { databaseUrl: inf.databaseUrl, urls: paperVenueUrls(v) } : null,
      liveAccounts: accounts.length,
      paperAccounts: paperIds.length,
      bots: bots.length + paperBots.length,
      log,
    });
  }
  await redis.quit();
  await db.close();
  await venue.stop();
  if (process.env.BENCH_KEEP_LOG) console.log(`[bench] engine log kept: ${logFile}`);
  else rmSync(journal, { recursive: true, force: true });
  return { result: { mode, segments, counts, independence, paper }, restart };
}

/** `WorkerPaperVenue.health().details` as JSON (bigints as strings). */
function jsonSafe(o: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(o, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))) as Record<
    string,
    unknown
  >;
}

function credsOf(a: BenchAccount) {
  return {
    walletAddress: a.walletAddress,
    signerAddress: a.signerAddress,
    privateKey: a.privateKey,
    relayerApiKey: "bench",
    clobCreds: a.clobCreds,
  };
}

/* ------------------------------------------------------------------ report */

interface Check {
  ok: boolean;
  what: string;
}

/** What the paper load and the restart trials do not measure exactly as production runs it: printed in every such report. */
const NOT_EXACT: { paper: boolean; text: string }[] = [
  {
    paper: false,
    text: "Venue: the sim exchange (orders, cancels, heartbeats, `/clob-markets`) with the bench's fixed 40 ms latency; the Data API, Polygon RPC and Relayer are a loopback stub of the venue child. Restart times that wait on the venue (catalog load, reconciliation, heartbeats) scale with that latency, not with the real Polymarket's.",
  },
  {
    paper: false,
    text: "Restart: the production `EngineKernel` (lock, Postgres, `TradingStack`, `AccountService`, resume, consumer, readiness) on the load phase's database; the bench strategy is injected by a bench-side patch of `TradingStack.prototype.start` (the kernel has no strategy option), the timestamps come from bench-side wrappers (`EngineLock.acquire`, `PolymarketAccounts.heartbeat`, `TradingStack.load` / `start` / `resume` / `opened`, the paper venue's `start` / `up`) — no production hook. The first restart follows the load phase (reported apart, resume gated); the steady trials restart an engine that ran ~4 s. The live accounts open and send their first heartbeat before the trading state loads.",
  },
  {
    paper: false,
    text: COMPILED
      ? "Code: compiled by swc (`bench:engine:dist`, `build-bench/`), as production runs its `dist`."
      : "The bench runs TypeScript through swc-node (the engine thread, the execution workers and the paper worker transpile on start); production runs the compiled `dist`. This inflates the restart (execution pool, trading state, paper worker start-up): `bench:engine:dist` runs the compiled code.",
  },
  {
    paper: false,
    text: "UI delta (engine → API → browser) is not measured by this bench: the gate covers order → ack (`gate → HTTP bytes`, `HTTP response → strategy event`), `user WS trade → accounting`, the event loop and bot independence.",
  },
  {
    paper: true,
    text: "Paper venue: the production `WorkerPaperVenue` (worker thread, Postgres store, commit queue, latency model, market refresh) constructed by the bench, not by `createPaperVenue`, with a registry of its own; its market WS is the bench replay, its CLOB `/book` + `/time` and Data API the loopback stub. In the restart trials it is the kernel's `ownPaperVenue`, a fresh one per trial.",
  },
  {
    paper: true,
    text: "Paper accounts in the load phase: created as `AccountService.createPaper` does, opened as `openPaper` does, with the production `HeartbeatChain` and an emulation of the periodic sync (the load phase has no `AccountService`, neither has the live side); the restart trials open them through the real `AccountService`.",
  },
  {
    paper: true,
    text: "Run B's live samples: paper bots' samples are split off by bot id, `user WS trade → accounting` by the trading account (a bench wrapper of the router's `onTrade`); `WS frame → strategy callbacks` stays shared (the market WS fans out to paper bots too), as in production.",
  },
];

function evaluate(
  results: ModeResult[],
  restart: RestartResult | null,
): { report: string; failures: Check[]; warnings: string[] } {
  const failures: Check[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const baseline = existsSync(BASELINE)
    ? (JSON.parse(readFileSync(BASELINE, "utf8")) as { segments: Record<string, { p99: number }> })
    : null;
  const lines: string[] = [];
  lines.push(`## Engine benchmark${PAPER_BOTS ? ` — run B: + ${PAPER_BOTS} paper bots` : ""}`, "");
  lines.push(
    `Profile: ${PROFILE.markets * 2} tokens at ${PROFILE.rate} frames/s, ${PROFILE.bots} bots on ${PROFILE.accounts} accounts, exchange latency ${PROFILE.latencyMs} ms, ${DURATION_S} s measured after ${WARMUP_S} s warm-up; persister, live snapshots and logs on.`,
    "",
    ...(PAPER_BOTS
      ? [
          `Paper (run B): ${PAPER_BOTS} bots on ${paperAccountCount(PAPER_BOTS)} paper accounts of a \`WorkerPaperVenue\` (latency model, Postgres store) fed by the same replay, at the live bots' rate (${PROFILE.intervalMs} ms); every ${PAPER_TAKE_EVERY}th placement takes liquidity. The segments below are the live bots' (paper samples split off, see "Paper load"); WS frame → callbacks covers the shared market WS, i.e. the fan-out to the paper bots too.`,
          "",
        ]
      : []),
    LATENCY_GATED
      ? `Host: ${CPUS} CPUs. The latency budgets count.`
      : `Host: ${CPUS} CPUs, fewer than ${args["reference-cpus"]}: the latency budgets are reported and do not fail the run; the independence and fair-share checks do.`,
    "",
  );
  const header = [
    "segment",
    "budget p50 / p99",
    ...results.flatMap((r) => [`${r.mode} p50`, `${r.mode} p99`]),
    "baseline p99",
  ];
  lines.push(`| ${header.join(" | ")} |`, `|${header.map(() => "---").join("|")}|`);
  for (const [key, b] of Object.entries(BUDGETS)) {
    const cells = [b.label, `${b.p50 ?? "—"} / ${b.p99}`];
    for (const r of results) {
      const st = r.segments[key]!;
      const bad50 = b.p50 !== undefined && st.p50 > b.p50;
      const bad99 = st.p99 > b.p99;
      cells.push(`${fmt(st.p50)}${bad50 ? " ❌" : ""}`, `${fmt(st.p99)}${bad99 ? " ❌" : ""}`);
      // Only the production mode gates; `inline` is the comparison of the report.
      if (r.mode === "workers") {
        if (st.count === 0) failures.push({ ok: false, what: `${key}: no samples` });
        const over = [
          ...(bad50 ? [`${key} p50 ${fmt(st.p50)} ms > ${b.p50} ms`] : []),
          ...(bad99 ? [`${key} p99 ${fmt(st.p99)} ms > ${b.p99} ms`] : []),
        ];
        if (LATENCY_GATED) failures.push(...over.map((what) => ({ ok: false, what })));
        else notes.push(...over.map((what) => `${what} (too few CPUs to count)`));
        const base = baseline?.segments[key]?.p99;
        if (base !== undefined && base > 0 && st.p99 > base * 1.2)
          warnings.push(
            `${key} p99 ${fmt(st.p99)} ms is ${Math.round((st.p99 / base - 1) * 100)}% over the baseline ${fmt(base)} ms`,
          );
      }
    }
    cells.push(baseline?.segments[key]?.p99 !== undefined ? fmt(baseline.segments[key]!.p99) : "—");
    lines.push(`| ${cells.join(" | ")} |`);
  }
  lines.push("");
  for (const r of results) {
    const rtt = r.segments.exchange_rtt!;
    lines.push(
      `- ${r.mode}: ${r.counts.frames} frames, ${r.counts.callbacks} strategy callbacks, ${r.counts.orders} orders sent (${(r.counts.orders / DURATION_S).toFixed(1)}/s), ${r.counts.fills} fills; exchange RTT p50 ${fmt(rtt.p50)} / p99 ${fmt(rtt.p99)} ms.`,
    );
  }
  lines.push("", "### Bot independence (one account, Standard tier 40 orders/s)", "");
  lines.push(
    "| mode | A demand | A sent | A rejected | A gate→send p99 | B sent | share B / C (both flooding) |",
    "|---|---|---|---|---|---|---|",
  );
  for (const r of results) {
    const i = r.independence;
    lines.push(
      `| ${r.mode} | ${i.aDemand} | ${i.aSent} | ${i.aRejected} | ${fmt(i.aGateToSend.p99)} ms | ${i.bSent} | ${(i.shareB * 100).toFixed(1)}% / ${(i.shareC * 100).toFixed(1)}% |`,
    );
    // A's orders go out within the budget and none is dropped, while B saturates the account's bucket.
    const checks: Check[] = [
      {
        ok: i.aDemand > 0 && i.aRejected === 0,
        what: `${r.mode}: bot A had ${i.aRejected} of ${i.aDemand} orders rejected while B flooded`,
      },
      {
        ok: i.aSent >= i.aDemand * 0.95,
        what: `${r.mode}: bot A sent ${i.aSent} of ${i.aDemand} orders while B flooded`,
      },
      // ≥ 1/N of the tokens each (N = 2), 5 points of slack for the bucket's granularity.
      {
        ok: Math.min(i.shareB, i.shareC) >= 0.45,
        what: `${r.mode}: fair share B ${(i.shareB * 100).toFixed(1)}% / C ${(i.shareC * 100).toFixed(1)}%`,
      },
    ];
    failures.push(...checks.filter((c) => !c.ok));
    // Latency independence is what the workers are for: `inline` signs B's flood on the engine thread, so
    // A waits there by design — reported, not gated.
    if (i.aGateToSend.p99 > BUDGETS.gate_to_send!.p99) {
      const what = `${r.mode}: bot A gate→send p99 ${fmt(i.aGateToSend.p99)} ms while B flooded`;
      if (r.mode !== "workers") notes.push(`${what} (inline signs every bot's orders on the engine thread)`);
      else if (LATENCY_GATED) failures.push({ ok: false, what });
      else notes.push(`${what} (too few CPUs to count)`);
    }
  }
  lines.push("");
  for (const r of results) {
    const p = r.paper;
    if (!p) continue;
    const seg = (k: string) => p.segments[k] ?? { count: 0, p50: 0, p99: 0 };
    const h = p.health as { queueDepth?: unknown; lagSeconds?: unknown; state?: unknown };
    lines.push(`### Paper load (${r.mode}, measured window; reported, not gated)`, "");
    lines.push("| paper segment | n | p50 | p99 |", "|---|---|---|---|");
    for (const k of ["place_to_gate", "gate_to_send", "ack_to_event", "fill_to_accounting"]) {
      const st = seg(k);
      lines.push(`| ${BUDGETS[k]?.label ?? k} | ${st.count} | ${fmt(st.p50)} | ${fmt(st.p99)} |`);
    }
    lines.push(
      "",
      `- ${p.bots} bots / ${p.accounts} accounts: ${p.placed} placed (${p.taken} taking), ${seg("gate_to_send").count} sent, ${p.backlog ?? "—"} still queued for the venue at the end, ${p.rejected} rejected, ${p.fills} user-WS fills; heartbeats ${p.heartbeats.ok} accepted / ${p.heartbeats.failed} not; syncs ${p.syncs.ok} ok / ${p.syncs.failed} failed; worker state ${String(h.state)}, commit queue ${String(h.queueDepth ?? "—")}, WS lag ${typeof h.lagSeconds === "number" ? `${(h.lagSeconds * 1000).toFixed(1)} ms` : "—"}.`,
      "",
    );
  }
  if (restart) {
    const fmtMs = (v: number | null) => (v === null ? "—" : `${v.toFixed(0)} ms`);
    const row = (label: string, x: Summary | null) =>
      `| ${label} | ${x?.n ?? 0} | ${x ? fmt(x.p50) : "—"} | ${x ? fmt(x.p99) : "—"} | ${x ? fmt(x.max) : "—"} |`;
    lines.push(
      `### Engine restart (${restart.trials.length} steady trials after one right after the load phase; ${restart.liveAccounts} live + ${restart.paperAccounts} paper accounts, ${restart.bots} running bots)`,
      "",
      "| from lock acquired to … (ms) | n | p50 | p99 | max |",
      "|---|---|---|---|---|",
      row("execution pool ready (workers spawned, clock synced, connections warm)", restart.poolReady ?? null),
      row("trading state loaded (the trading core gets the accounts next)", restart.tradingStart),
      row("first accepted heartbeat, first live account", restart.firstHeartbeat),
      row("first accepted heartbeat, every live account", restart.allHeartbeats),
      row("bots resumed (`TradingStack.resume` done)", restart.resume),
      row("engine ready", restart.ready),
      ...(restart.paperAccounts
        ? [
            row("every paper account opened", restart.paperOpen),
            row("paper worker start → listening (from its own start)", restart.paperReady),
          ]
        : []),
      "",
      ...(restart.afterLoad
        ? [
            `- right after the load phase (not in the table): lock → execution pool ${fmtMs(restart.afterLoad.poolReadyMs ?? null)}, trading state ${fmtMs(restart.afterLoad.tradingStartMs)}, every live heartbeat ${fmtMs(restart.afterLoad.allHeartbeatsMs)}, bots resumed ${fmtMs(restart.afterLoad.resumeMs)}${restart.paperAccounts ? `, paper accounts opened ${fmtMs(restart.afterLoad.paperOpenMs)}` : ""}; bots running ${restart.afterLoad.botsRunning}/${restart.bots}.`,
          ]
        : []),
      `- bots running after each restart: ${restart.trials.map((t) => `${t.botsRunning}/${restart.bots}${t.botsError ? ` (${t.botsError} error)` : ""}`).join(", ")}.`,
      "",
    );
    const al = restart.afterLoad;
    if (al && (al.botsRunning < restart.bots || al.botsError > 0))
      failures.push({
        ok: false,
        what: `restart after the load phase: ${al.botsRunning}/${restart.bots} bots running, ${al.botsError} in error`,
      });
    for (const [i, t] of restart.trials.entries()) {
      if (t.botsRunning < restart.bots || t.botsError > 0)
        failures.push({
          ok: false,
          what: `restart trial ${i + 1}: ${t.botsRunning}/${restart.bots} bots running, ${t.botsError} in error`,
        });
      if (t.allHeartbeatsMs === null)
        failures.push({
          ok: false,
          what: `restart trial ${i + 1}: not every live account had an accepted heartbeat within 10 s`,
        });
      if (restart.paperAccounts && t.paperOpenMs === null)
        failures.push({ ok: false, what: `restart trial ${i + 1}: not every paper account opened` });
    }
  }
  if (failures.length) lines.push("**Failed:**", ...failures.map((f) => `- ${f.what}`), "");
  if (notes.length) lines.push("**Not gated:**", ...notes.map((n) => `- ${n}`), "");
  if (warnings.length) lines.push("**Warnings (p99 > baseline + 20%):**", ...warnings.map((w) => `- ${w}`), "");
  if (!failures.length)
    lines.push(
      LATENCY_GATED
        ? "All absolute budgets and independence checks pass."
        : "The independence and fair-share checks pass (latency not counted on this host).",
    );
  return { report: lines.join("\n"), failures, warnings };
}

/* ------------------------------------------------------------------ main */

const inf = await infra();
try {
  {
    const h = createDb({ DATABASE_URL: inf.databaseUrl, DATABASE_POOL_MAX: 2 });
    try {
      await runMigrations(h);
    } finally {
      await h.close();
    }
  }
  const results: ModeResult[] = [];
  let restart: RestartResult | null = null;
  for (const mode of MODES) {
    const r = await runMode(mode, inf);
    results.push(r.result);
    restart ??= r.restart;
  }
  const out: BenchResults = {
    version: 2,
    paper: PAPER_BOTS,
    cpus: CPUS,
    referenceCpus: Number(args["reference-cpus"]),
    latencyGated: LATENCY_GATED,
    durationS: DURATION_S,
    warmupS: WARMUP_S,
    modes: results,
    restart,
  };
  const evaluated = evaluate(results, restart);
  const { failures, warnings } = evaluated;
  let report = evaluated.report;
  if (args["gate-against"]) {
    // Run B against run A of the same host; a failure sets the exit code only with enough CPUs.
    const a = readResults(JSON.parse(readFileSync(args["gate-against"], "utf8")));
    const g = gate(a, out, BUDGETS, { floorMs: Number(args["gate-floor-ms"]) });
    const table = gateMarkdown(g.rows, g.pass, LATENCY_GATED);
    report += `\n\n### Paper comparison: run B against run A\n\n${table}\n`;
    if (!g.pass) {
      const what = `paper gate: ${g.rows
        .filter((r) => !r.ok)
        .map((r) => r.check)
        .join("; ")}`;
      if (LATENCY_GATED) failures.push({ ok: false, what });
      else console.log(`[bench] ${what} (too few CPUs to count)`);
    }
  }
  if (PAPER_BOTS || restart)
    report += `\n\n### Not as in production\n\n${NOT_EXACT.filter((n) => PAPER_BOTS || !n.paper)
      .map((n) => `- ${n.text}`)
      .join("\n")}\n`;
  console.log(`\n${report}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  if (args.out) writeFileSync(args.out, JSON.stringify(out, null, 2));
  if (args.report) writeFileSync(args.report, `${report}\n`);
  const workers = results.find((r) => r.mode === "workers");
  if (args["write-baseline"] && workers) {
    const segments = Object.fromEntries(
      Object.entries(workers.segments).map(([k, v]) => [k, { p50: round(v.p50), p99: round(v.p99) }]),
    );
    writeFileSync(
      BASELINE,
      `${JSON.stringify({ note: "EXECUTION_MODE=workers, ms; measured on an 8-vCPU AMD EPYC (Milan) cloud server; regenerate with pnpm bench:engine --write-baseline", segments }, null, 2)}\n`,
    );
    console.log(`[bench] baseline written to ${BASELINE}`);
  }
  // Against the baseline of an 8-CPU server a smaller host's tails are noise: annotated only where latency gates.
  if (LATENCY_GATED) for (const w of warnings) console.warn(`::warning::${w}`);
  process.exitCode = failures.length ? 1 : 0;
} finally {
  await inf.stop();
}

function round(v: number): number {
  return Math.round(v * 1e4) / 1e4;
}
