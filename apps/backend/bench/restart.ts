import { performance } from "node:perf_hooks";
import type { AccountKind } from "@astra/shared";
import { and, eq, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { Registry } from "prom-client";
import { EngineLock } from "../src/bus/engine-lock.js";
import { loadEngineConfig } from "../src/config/load.js";
import { createDb } from "../src/db/client.js";
import * as s from "../src/db/schema.js";
import { EngineKernel } from "../src/engine/kernel.js";
import { TradingStack, type TradingStackOptions, type VenueEndpoints } from "../src/engine/trading.js";
import { PolymarketAccounts } from "../src/venues/polymarket/accounts.js";
import type { AccountHandle } from "../src/venues/types.js";
import { summarize, type RestartResult, type RestartTrial } from "./gate.js";
import { benchPaperVenue, type PaperVenueUrls } from "./paper.js";

/**
 * Engine restart trials (`--restart-trials`). Each trial starts the production `EngineKernel` against the
 * same Postgres / Redis / venue as the load phase — lock, database, trading state, `AccountService` (live accounts
 * decrypted and opened through `PolymarketAccounts` against the sim exchange + the loopback Data API / RPC stub, paper
 * accounts through `PaperAccounts` once the paper worker is up), bots resumed with the startup reconciliation,
 * command consumer, metrics, readiness — waits for every account's first accepted heartbeat, holds, and shuts down.
 * The first trial restarts the engine right after the load phase — with its backlog: open orders, orders still
 * queued for the venue — and is reported apart (`afterLoad`: its resume is gated, its heartbeats are not, since the
 * load phase sent no live heartbeats, so only later trials meet the venue's chain of the previous instance — `400` +
 * the expected id, one 300 ms retry — as a production restart does). The summaries cover the later, steady trials.
 *
 * Not production-exact (reported): the venue is the sim exchange (heartbeats, orders) with the bench latency, the
 * Data API / Polygon RPC / Relayer are the loopback stub; the kernel's paper venue is a `WorkerPaperVenue` passed in
 * (`ownPaperVenue`, a fresh one per trial) and the bench strategy is
 * injected into the kernel's `TradingStack` by a bench-side patch of `TradingStack.prototype.start` (the kernel has
 * no strategy option). Timestamps come from bench-side wrappers of `EngineLock.acquire`, `PolymarketAccounts
 * .heartbeat`, `TradingStack.resume` / `opened` / `load` and the paper venue's `start` / `up` — no production hook.
 */

interface Probe {
  active: boolean;
  lockAt: number | null;
  resumeAt: number | null;
  /** `TradingStack.start` done (trading state loaded, execution pool warm): the accounts open right after. */
  stackAt: number | null;
  /** The execution pool is up: `TradingStack.start` begins loading the trading state. */
  poolAt: number | null;
  /** accountId → first accepted live heartbeat. */
  heartbeats: Map<string, number>;
  /** accountId → paper account opened in the trading stack. */
  paperOpened: Map<string, number>;
}

const probe: Probe = {
  active: false,
  lockAt: null,
  resumeAt: null,
  stackAt: null,
  poolAt: null,
  heartbeats: new Map(),
  paperOpened: new Map(),
};
let inject: Pick<TradingStackOptions, "strategy" | "manifest"> | null = null;
let installed = false;

/** Bench-side wrappers of production prototypes (this process only); inert outside a trial. */
function installProbes(): void {
  if (installed) return;
  installed = true;
  const acquire = EngineLock.prototype.acquire;
  EngineLock.prototype.acquire = async function (this: EngineLock, signal?: AbortSignal) {
    await acquire.call(this, signal);
    if (probe.active) probe.lockAt ??= performance.now();
  };
  const heartbeat = PolymarketAccounts.prototype.heartbeat;
  PolymarketAccounts.prototype.heartbeat = async function (
    this: PolymarketAccounts,
    handle: AccountHandle,
    id: string,
  ) {
    const r = await heartbeat.call(this, handle, id);
    if (probe.active && r.accepted && !probe.heartbeats.has(handle.accountId))
      probe.heartbeats.set(handle.accountId, performance.now());
    return r;
  };
  const resume = TradingStack.prototype.resume;
  TradingStack.prototype.resume = async function (this: TradingStack) {
    await resume.call(this);
    if (probe.active) probe.resumeAt ??= performance.now();
  };
  const opened = TradingStack.prototype.opened;
  TradingStack.prototype.opened = function (
    this: TradingStack,
    accountId: string,
    handle: AccountHandle,
    creds,
    kind: AccountKind = "live",
  ) {
    opened.call(this, accountId, handle, creds, kind);
    if (probe.active && kind === "paper" && !probe.paperOpened.has(accountId))
      probe.paperOpened.set(accountId, performance.now());
  };
  // `load` (private) runs right after `createExecutionPool` resolves.
  const proto = TradingStack.prototype as unknown as { load(): Promise<void> };
  const load = proto.load;
  proto.load = async function (this: TradingStack) {
    if (probe.active) probe.poolAt ??= performance.now();
    return load.call(this);
  };
  const start = TradingStack.prototype.start;
  TradingStack.prototype.start = async function (this: TradingStack) {
    // The kernel builds its `TradingStack` without a strategy source: the bench strategy is added to its options.
    const o = (this as unknown as { o: TradingStackOptions }).o;
    if (inject && !o.strategy) Object.assign(o, inject);
    const r = await start.call(this);
    if (probe.active) probe.stackAt ??= performance.now();
    return r;
  };
}

export interface RestartOptions {
  trials: number;
  /** The raw environment of the load phase's `loadEngineConfig` (the kernel's config adds the account settings). */
  env: Record<string, string>;
  masterKey: string;
  endpoints: VenueEndpoints;
  upstreamUrl: string;
  strategy: NonNullable<TradingStackOptions["strategy"]>;
  manifest: NonNullable<TradingStackOptions["manifest"]>;
  /** Run B: the paper venue of each trial. */
  paper: { databaseUrl: string; urls: PaperVenueUrls } | null;
  liveAccounts: number;
  paperAccounts: number;
  /** Bots expected `running` after the restart. */
  bots: number;
  log: Logger;
  holdMs?: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(10);
}

export async function restartTrials(o: RestartOptions): Promise<RestartResult> {
  installProbes();
  inject = { strategy: o.strategy, manifest: o.manifest };
  const config = loadEngineConfig({
    ...o.env,
    ASTRA_MASTER_KEY: o.masterKey,
    HEARTBEAT_ENABLED: "true",
    POLYMARKET_DATA_URL: o.upstreamUrl,
    POLYMARKET_RELAYER_URL: o.upstreamUrl,
    POLYGON_RPC_URLS: o.upstreamUrl,
    PAPER_ENABLED: o.paper ? "true" : "false",
  });
  const db = createDb({ ...config, applicationName: "astra-bench-restart" });
  const trials: RestartTrial[] = [];
  let afterLoad: RestartTrial | null = null;
  try {
    for (let i = 0; i <= o.trials; i++) {
      const pv = o.paper ? benchPaperVenue(o.paper.databaseUrl, o.paper.urls, o.log) : null;
      let paperStart: number | null = null;
      let paperUp: number | null = null;
      if (pv) {
        const start = pv.start.bind(pv);
        pv.start = () => {
          paperStart ??= performance.now();
          return start();
        };
        pv.on("up", () => void (paperUp ??= performance.now()));
      }
      Object.assign(probe, {
        active: true,
        lockAt: null,
        resumeAt: null,
        stackAt: null,
        poolAt: null,
        heartbeats: new Map(),
        paperOpened: new Map(),
      });
      let fatal: string | null = null;
      const kernel = new EngineKernel(config, o.log, new Registry(), (reason) => (fatal = reason), o.endpoints, pv);
      try {
        await kernel.start();
        const readyAt = performance.now();
        await waitFor(
          () => probe.heartbeats.size >= o.liveAccounts && probe.paperOpened.size >= o.paperAccounts,
          10_000,
        );
        await sleep(o.holdMs ?? 3_000);
        const status = await db.db
          .select({ status: s.bots.status, n: sql<number>`count(*)::int` })
          .from(s.bots)
          .where(and(eq(s.bots.archived, false)))
          .groupBy(s.bots.status);
        const count = (st: string) => status.find((r) => r.status === st)?.n ?? 0;
        probe.active = false;
        const lock = probe.lockAt ?? readyAt;
        const hb = [...probe.heartbeats.values()];
        const po = [...probe.paperOpened.values()];
        const t: RestartTrial = {
          firstHeartbeatMs: hb.length ? Math.min(...hb) - lock : null,
          allHeartbeatsMs: hb.length >= o.liveAccounts && hb.length ? Math.max(...hb) - lock : null,
          poolReadyMs: probe.poolAt !== null ? probe.poolAt - lock : null,
          tradingStartMs: probe.stackAt !== null ? probe.stackAt - lock : null,
          resumeMs: (probe.resumeAt ?? readyAt) - lock,
          readyMs: readyAt - lock,
          paperReadyMs: paperStart !== null && paperUp !== null ? paperUp - paperStart : null,
          paperOpenMs: o.paperAccounts > 0 && po.length >= o.paperAccounts ? Math.max(...po) - lock : null,
          botsRunning: count("running"),
          botsError: count("error"),
        };
        const f = (v: number | null) => (v === null ? "—" : `${v.toFixed(0)} ms`);
        console.log(
          `[bench] restart ${i === 0 ? "after the load phase" : `trial ${i}/${o.trials}`}: lock → execution pool ${f(t.poolReadyMs ?? null)}, trading state ${f(t.tradingStartMs)}, heartbeats first ${f(t.firstHeartbeatMs)} / all ${f(t.allHeartbeatsMs)} (${hb.length}/${o.liveAccounts}), resumed ${f(t.resumeMs)}, ready ${f(t.readyMs)}${pv ? `; paper worker ready ${f(t.paperReadyMs)}, accounts open ${f(t.paperOpenMs)} (${po.length}/${o.paperAccounts})` : ""}; bots running ${t.botsRunning}/${o.bots}, error ${t.botsError}${fatal ? `; FATAL ${fatal}` : ""}`,
        );
        if (i > 0) trials.push(t);
        else afterLoad = t;
      } finally {
        probe.active = false;
        await kernel.shutdown();
        await pv?.stop();
      }
      await sleep(500);
    }
  } finally {
    inject = null;
    await db.close();
  }
  const sum = (k: keyof RestartTrial) => summarize(trials.map((t) => t[k] as number | null));
  return {
    trials,
    afterLoad,
    liveAccounts: o.liveAccounts,
    paperAccounts: o.paperAccounts,
    bots: o.bots,
    poolReady: sum("poolReadyMs"),
    tradingStart: sum("tradingStartMs"),
    firstHeartbeat: sum("firstHeartbeatMs"),
    allHeartbeats: sum("allHeartbeatsMs"),
    resume: sum("resumeMs") ?? { n: 0, p50: 0, p99: 0, max: 0 },
    ready: sum("readyMs") ?? { n: 0, p50: 0, p99: 0, max: 0 },
    paperReady: o.paper ? sum("paperReadyMs") : null,
    paperOpen: o.paper ? sum("paperOpenMs") : null,
  };
}
