/**
 * Trading stack of the engine: venue endpoints (live Polymarket or the
 * in-process sim exchange + replay), market data, feeds, catalog, execution pool, persister, the trading core and
 * the per-account user WS. `EngineKernel` builds it around the account service and tears it down on shutdown.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Logger } from "pino";
import type { Redis } from "ioredis";
import { Gauge, Histogram, type Registry } from "prom-client";
import { parseDec, type AccountKind, type BotRisk, type BotStatus } from "@astra/shared";
import { KEYS } from "../bus/keys.js";
import { LiveSnapshotWriter, type AccountCash } from "../bus/live.js";
import type { EventPublisher } from "../bus/events.js";
import { newId } from "../common/ids.js";
import { startOfLocalDay } from "../common/time.js";
import type { EngineConfig } from "../config/env.js";
import type { Db } from "../db/client.js";
import * as s from "../db/schema.js";
import { DEMO_STRATEGY_IDS } from "../strategies/registry.js";
import type { AccountTradingListener, AccountTradingState } from "./accounts/account-service.js";
import { BotCommands } from "./bots/commands.js";
import { PAPER_PREFIX, TradingCore, type CoreDeps, type SeedUnsettled } from "./bots/core.js";
import {
  engineOrderOf,
  fillsSince,
  loadRedemptions,
  loadTradingState,
  positionsById,
  replayJournal,
} from "./bots/loader.js";
import { MarketLifecycle, type LifecycleAccounts } from "./bots/lifecycle.js";
import { RECONCILE_TRADES_LOOKBACK_MS, Reconciler } from "./bots/reconciler.js";
import { SystemCommands } from "./bots/system.js";
import type { OrderQuery } from "./bots/orders.js";
import type { BotRuntime } from "./bots/runtime.js";
import { Scheduler, systemClock } from "./core/clock.js";
import { createExecutionPool, type StartedExecutionPool } from "./execution/index.js";
import { TokenBucketRateLimiter } from "./execution/rate-limiter.js";
import type { Handlers } from "./handlers.js";
import { ReferenceFeedHub } from "./marketdata/feeds.js";
import { PolymarketDataHub } from "./marketdata/hub.js";
import { PolymarketCatalog } from "./markets/catalog.js";
import type { LocationState } from "./location-check.js";
import type { MarketRuntime } from "./model.js";
import type { Notifier } from "./notifier.js";
import { ItodeCalibration, VenueRtt } from "./venue-rtt.js";
import { venueMetrics, type VenueMetrics } from "../venues/metrics.js";
import { PromEngineMetrics } from "./metrics.js";
import { PromLatency, type LatencySink } from "./latency.js";
import { loadPendingHalts } from "./persist/deadletter.js";
import { Persister } from "./persist/writer.js";
import { SimWallets } from "../venues/sim/wallets.js";
import { marketWsData, startSimExchange, type SimExchange } from "../venues/sim/exchange/index.js";
import { startReplayServer, type ReplayServer } from "../venues/sim/replay/index.js";
import { L2Signer } from "../venues/polymarket/auth.js";
import { ClobClient, keepTimeSynced } from "../venues/polymarket/clob.js";
import { DataApiClient } from "../venues/polymarket/data-api.js";
import { GammaClient } from "../venues/polymarket/gamma.js";
import { UserWs, type UserTradeEvent } from "../venues/polymarket/user-ws.js";
import { PaperLane } from "./core/paper-lane.js";
import { HttpTransport, ServerClock } from "../venues/transport.js";
import { frameReceivedNs } from "../venues/ws/resilient-ws.js";
import type { PaperMarketParams, PaperVenue } from "../venues/paper/types.js";
import type {
  AccountCredentials,
  AccountHandle,
  ClobCredentials,
  Hex,
  VenueMarket,
  VenuePosition,
} from "../venues/types.js";

/** `settings.timezone` is re-read this often (the api writes it). */
const SETTINGS_REFRESH_MS = 60_000;
/** Placeholder PolyBolt credentials of the replay server (it accepts any non-empty key). */
const REPLAY_POLYBOLT: ClobCredentials = { apiKey: "sim", secret: "c2lt", passphrase: "sim" };
/** Markets of paper orders / positions / running paper bots are (re)sent to the paper venue this often. */
const PAPER_MARKETS_MS = 2_000;
/** How often the paper venue gets the live round trips and the recalibrated taker delay. */
const CALIBRATE_MS = 5 * 60_000;
/** `KEYS.enginePaper` outlives a missed rewrite (it is rewritten every `CALIBRATE_MS`). */
const PAPER_STATE_TTL_MS = 3 * CALIBRATE_MS;
/** `astra_paper_venue_up` = 0 this long → one notification. */
const PAPER_DOWN_NOTIFY_MS = 60_000;
/** Orders in flight to a restarted paper venue get this long to answer before the recovery run. */
const PAPER_DRAIN_MS = 10_000;
/** Time kept for the persister flush on shutdown. */
const PERSIST_FLUSH_RESERVE_MS = 5_000;
/** A failed recovery run of a paper account is retried this often (the venue may be going down again). */
const PAPER_RECOVERY_ATTEMPTS = 3;
const PAPER_RECOVERY_RETRY_MS = 1_000;

/** Where the engine talks to: the live venue or the sim exchange (+ replay) on loopback. */
export interface VenueEndpoints {
  clobUrl: string;
  userWsUrl: string;
  marketWsUrl: string;
  gammaUrl: string;
  dataUrl: string;
  polyboltUrl: string;
  binanceUrl: string;
  /** Sim mode: the wallet store shared by `SimAccounts` and the sim exchange. */
  wallets: SimWallets | null;
  sim: SimExchange | null;
  replay: ReplayServer | null;
  close(): Promise<void>;
}

/**
 * Sim mode starts the replay server (`SIM_DATA=replay:<file>`) and the sim exchange; `lookupMarket` lets the
 * exchange learn a token's market (Gamma of the endpoints, found through the engine catalog).
 */
export async function startVenueEndpoints(
  c: EngineConfig,
  lookupMarket: (tokenId: string) => Promise<VenueMarket | null>,
): Promise<VenueEndpoints> {
  const base = {
    clobUrl: c.POLYMARKET_CLOB_URL,
    userWsUrl: c.POLYMARKET_WS_USER_URL,
    marketWsUrl: c.POLYMARKET_WS_MARKET_URL,
    gammaUrl: c.POLYMARKET_GAMMA_URL,
    dataUrl: c.POLYMARKET_DATA_URL,
    polyboltUrl: c.POLYBOLT_URL,
    binanceUrl: c.BINANCE_WS_URL,
  };
  if (c.VENUE_MODE !== "sim") return { ...base, wallets: null, sim: null, replay: null, close: async () => {} };
  let replay: ReplayServer | null = null;
  if (c.SIM_DATA.startsWith("replay:")) {
    replay = await startReplayServer({
      file: c.SIM_DATA.slice("replay:".length),
      speed: c.SIM_REPLAY_SPEED,
      loop: c.SIM_REPLAY_LOOP,
    });
    Object.assign(base, {
      marketWsUrl: replay.marketWsUrl,
      gammaUrl: replay.gammaUrl,
      polyboltUrl: replay.polyboltUrl,
      binanceUrl: replay.binanceUrl,
    });
  } else if (c.SIM_DATA !== "live") {
    throw new Error(`SIM_DATA must be "live" or "replay:<file>", got ${JSON.stringify(c.SIM_DATA)}`);
  }
  const wallets = new SimWallets(parseDec(c.SIM_INITIAL_CASH));
  let sim: SimExchange;
  try {
    sim = await startSimExchange({
      wallets,
      marketData: marketWsData({ url: base.marketWsUrl, maxAssetsPerConn: c.WS_MAX_ASSETS_PER_CONN }),
      lookupMarket,
      failRate: c.SIM_FAIL_RATE,
    });
  } catch (err) {
    await replay?.close();
    throw err;
  }
  return {
    ...base,
    clobUrl: sim.clobUrl,
    userWsUrl: sim.userWsUrl,
    wallets,
    sim,
    replay,
    close: async () => {
      await sim.close();
      await replay?.close();
    },
  };
}

export interface TradingStackOptions {
  config: EngineConfig;
  endpoints: VenueEndpoints;
  db: Db;
  redis: Redis;
  events: EventPublisher;
  notifier: Notifier;
  registry: Registry;
  log: Logger;
  /** May this host trade on the live venue. */
  location(): LocationState;
  /** Out-of-cycle account sync (the account service). */
  requestSync(accountId: string): void;
  /** Latency segments of the order path; default `PromLatency` on `registry` (the benchmark passes its recorder). */
  latency?: LatencySink;
  /** Strategy lookups instead of the registry (the benchmark's synthetic strategies). */
  strategy?: CoreDeps["strategy"];
  manifest?: CoreDeps["manifest"];
  /** The paper venue (`createPaperVenue`, started by the kernel); absent / `null` = paper trading off. */
  paperVenue?: PaperVenue | null;
  /** `astra_venue_rtt_seconds` and the live window the paper latency model is fitted to; default one on `registry`. */
  venueRtt?: VenueRtt;
}

/**
 * Everything between the account service and the venue. Order of `start`: persister → catalog / hubs → pool →
 * core (state loaded, not started) → the kernel starts the account service (listener = this) → `resume()`.
 */
export class TradingStack implements AccountTradingListener {
  readonly scheduler: Scheduler;
  readonly persister: Persister;
  readonly catalog: PolymarketCatalog;
  readonly hub: PolymarketDataHub;
  readonly feeds: ReferenceFeedHub;
  core!: TradingCore;
  system!: SystemCommands;
  lifecycle!: MarketLifecycle;
  reconciler!: Reconciler;
  private accounts: (LifecycleAccounts & { positions(accountId: string): Promise<VenuePosition[]> }) | null = null;
  private pool: StartedExecutionPool | null = null;
  private live: LiveSnapshotWriter;
  private readonly transports: HttpTransport[] = [];
  private readonly clob: ClobClient;
  private readonly gamma: GammaClient;
  private readonly signers = new Map<string, L2Signer>();
  private readonly userWs = new Map<string, UserWs>();
  /** CLOB credentials of the open accounts (PolyBolt authenticates with any of them). */
  private readonly creds = new Map<string, ClobCredentials>();
  private timezone = "UTC";
  private settingsTimer: NodeJS.Timeout | undefined;
  private stopTimeSync: (() => void) | undefined;
  private stopped = false;
  /** The kind of every open account (routes its CLOB reads and its user WS). */
  private readonly kinds = new Map<string, AccountKind>();
  /** CLOB client of the paper origin (created on the first paper read). */
  private paperClob: ClobClient | null = null;
  /** Condition id → parameters last sent to the paper venue (`retain`ed). */
  private readonly paperRetained = new Map<string, string>();
  private paperTimer: NodeJS.Timeout | undefined;
  private calibrateTimer: NodeJS.Timeout | undefined;
  private readonly paperOff: (() => void)[] = [];
  private paperDownSince: number | null = null;
  /** Bumped on every `suspended`: a recovery started before a later outage must not un-suspend. */
  private paperOutage = 0;
  private paperDownNotified = false;
  private resumed = false;
  /** Paper accounts opened late before `resume` finished. */
  private readonly lateOpened = new Set<string>();
  readonly venueRtt: VenueRtt;
  readonly itode: ItodeCalibration;
  private readonly latency: LatencySink;
  private readonly venueMetrics: VenueMetrics;
  /** Paper work on the engine thread (only with a paper venue). */
  private readonly paperLane: PaperLane | undefined;

  constructor(private readonly o: TradingStackOptions) {
    const c = o.config;
    const e = o.endpoints;
    const log = o.log;
    const latency = (this.latency = o.latency ?? new PromLatency(o.registry));
    this.venueRtt = o.venueRtt ?? new VenueRtt(o.registry);
    this.itode = new ItodeCalibration(c.TAKER_DELAY_ITODE_MS, log.child({ component: "calibration" }));
    this.scheduler = new Scheduler(systemClock, (err) =>
      log.error({ err: err instanceof Error ? err.stack : String(err) }, "timer callback failed"),
    );
    this.paperLane = o.paperVenue ? paperLane(o.registry, log) : undefined;
    this.persister = new Persister({
      databaseUrl: c.DATABASE_URL,
      databasePassword: c.DATABASE_PASSWORD,
      journalDir: c.JOURNAL_DIR,
      log: log.child({ component: "persister" }),
      registry: o.registry,
    });
    // Venue HTTP / WS metrics on the engine registry.
    const metrics = (this.venueMetrics = venueMetrics(o.registry));
    const clobTransport = new HttpTransport({ origin: e.clobUrl, service: "clob", connections: 2, metrics });
    const gammaTransport = new HttpTransport({ origin: e.gammaUrl, service: "gamma", connections: 2, metrics });
    const dataTransport = new HttpTransport({ origin: e.dataUrl, service: "data", connections: 1, metrics });
    this.transports.push(clobTransport, gammaTransport, dataTransport);
    this.clob = new ClobClient({ transport: clobTransport, clock: new ServerClock() });
    this.gamma = new GammaClient(gammaTransport);
    const data = new DataApiClient(dataTransport);
    const wsLog = log.child({ component: "ws" });
    this.catalog = new PolymarketCatalog({
      gamma: this.gamma,
      clob: this.clob,
      resolutions: (ids) => data.resolutions(ids),
      enqueue: (rec) => this.persister.enqueue(rec),
      itodeMs: () => this.itode.ms,
      logger: wsLog,
    });
    this.hub = new PolymarketDataHub({
      url: e.marketWsUrl,
      maxAssetsPerConn: c.WS_MAX_ASSETS_PER_CONN,
      clob: this.clob,
      marketOf: (t) => this.catalog.byToken(t),
      onTickSize: (t, m, tick) => this.catalog.applyTickSize(t, m, tick),
      onMarketResolved: (m, w, ts) => this.catalog.applyResolved(m, w, ts),
      onFrameDone: (rx) => latency.record("ws_to_callbacks", process.hrtime.bigint() - rx),
      logger: wsLog,
      metrics,
    });
    const sim = c.VENUE_MODE === "sim" && e.replay !== null;
    this.feeds = new ReferenceFeedHub({
      polybolt: {
        url: e.polyboltUrl,
        credentials: sim ? REPLAY_POLYBOLT : () => this.anyCreds(),
        logger: wsLog,
        metrics,
      },
      binance: { url: e.binanceUrl, logger: wsLog, metrics },
      staleMs: c.STALE_FEED_MS,
      logger: wsLog,
    });
    this.live = new LiveSnapshotWriter(o.redis, Date.now, (err) =>
      log.warn({ err: String(err) }, "live snapshot write failed"),
    );
  }

  /** False while an execution worker is crash-looping (`/healthz`). */
  get healthy(): boolean {
    return this.pool?.healthy ?? true;
  }

  /** Market of a token for the sim exchange (Gamma of the endpoints). */
  async venueMarket(tokenId: string): Promise<VenueMarket | null> {
    const m = this.catalog.byToken(tokenId);
    if (!m) return null;
    for await (const v of this.gamma.markets({ conditionIds: [m.id], limit: 1 })) return v;
    return null;
  }

  /** Live credentials only: PolyBolt does not know paper keys. */
  private anyCreds(): ClobCredentials | null {
    for (const [id, c] of this.creds) if (this.kinds.get(id) !== "paper") return c;
    return null;
  }

  /** The kind of an open account (`undefined` when not open). */
  kindOf(accountId: string): AccountKind | undefined {
    return this.kinds.get(accountId);
  }

  /** The CLOB an account's L2 reads go to: the paper origin for a paper account. */
  private clobFor(accountId: string): ClobClient {
    if (this.kinds.get(accountId) !== "paper") return this.clob;
    if (!this.paperClob) {
      const origin = this.o.paperVenue?.origin;
      if (!origin) throw new Error("Paper venue is not running");
      // The origin is stable for the life of the venue (a restarted worker binds the same port).
      const t = new HttpTransport({
        origin: origin.clobUrl,
        service: "paper",
        connections: 2,
        metrics: this.venueMetrics,
      });
      this.transports.push(t);
      this.paperClob = new ClobClient({ transport: t, clock: new ServerClock() });
    }
    return this.paperClob;
  }

  /** Builds the core and loads the trading state. Bots resume in `resume()`. */
  async start(): Promise<Handlers> {
    const c = this.o.config;
    const log = this.o.log;
    const db = this.o.db;
    await this.readSettings();
    this.settingsTimer = setInterval(() => void this.readSettings(), SETTINGS_REFRESH_MS);
    this.settingsTimer.unref?.();
    // The main thread signs L2 queries (reconciliation, order lookups): its clock follows the venue's.
    this.stopTimeSync = keepTimeSynced(this.clob, (err) => log.warn({ err: String(err) }, "CLOB time sync failed"));

    this.pool = await createExecutionPool(
      { ...c, POLYMARKET_CLOB_URL: this.o.endpoints.clobUrl },
      {
        logger: log.child({ component: "execution" }),
        paper: Boolean(this.o.paperVenue),
        ackCheck: async (hashes) => {
          const rows = await db
            .select({ h: s.orders.exchangeOrderId })
            .from(s.orders)
            .where(inArray(s.orders.exchangeOrderId, hashes));
          return new Set(rows.map((r) => r.h).filter((h): h is string => h !== null));
        },
      },
    );
    // One request: timed as the `read` op of `astra_venue_rtt_seconds`.
    const orderLookup = async (auth: L2Signer, accountId: string, orderId: string) => {
      const clob = this.clobFor(accountId);
      const t0 = process.hrtime.bigint();
      const r = await clob.order(auth, orderId);
      this.venueRtt.observeNs(this.kinds.get(accountId) ?? "live", "read", process.hrtime.bigint() - t0);
      return r;
    };
    const venue: OrderQuery = {
      order: async (accountId, orderId) => {
        const auth = this.signers.get(accountId);
        if (!auth) throw new Error("Account is not connected");
        return orderLookup(auth, accountId, orderId);
      },
      findLost: (accountId) => this.reconciler.findLost(accountId),
    };
    const notifier = this.o.notifier;
    this.core = new TradingCore({
      scheduler: this.scheduler,
      now: () => Date.now(),
      mono: () => process.hrtime.bigint(),
      newId,
      persist: this.persister,
      sink: this.o.events,
      live: this.live,
      hub: this.hub,
      feeds: this.feeds,
      catalog: this.catalog,
      pool: this.pool,
      venue,
      createLimiter: () =>
        new TokenBucketRateLimiter(systemClock, this.scheduler, {
          onError: (err) =>
            log.error({ err: err instanceof Error ? err.stack : String(err) }, "rate limiter callback failed"),
        }),
      notify: (n) => notifier.notify(n),
      location: () => this.o.location(),
      timezone: () => this.timezone,
      log: log.child({ component: "core" }),
      requestSync: (id) => this.o.requestSync(id),
      routerConfig: {
        orderQueueTimeoutMs: c.ORDER_QUEUE_TIMEOUT_MS,
        unknownWindowMs: c.UNKNOWN_ORDER_WINDOW_MS,
        pendingAttributionMs: c.PENDING_ATTRIBUTION_MS,
      },
      latency: this.latency,
      ...(this.paperLane ? { paperLane: this.paperLane } : {}),
      metrics: new PromEngineMetrics(this.o.registry),
      venueRtt: (kind, op, ns) => this.venueRtt.observeNs(kind, op, ns),
      marketsBound: (rt) => {
        if (this.core.accounts.get(rt.state.accountId)?.kind === "paper") this.syncPaperMarkets();
      },
      ...(this.o.strategy ? { strategy: this.o.strategy } : {}),
      ...(this.o.manifest ? { manifest: this.o.manifest } : {}),
      offered: (id) => c.DEMO_STRATEGIES === "on" || !DEMO_STRATEGY_IDS.has(id),
    });
    this.system = new SystemCommands({
      core: this.core,
      sink: this.o.events,
      settings: () => this.settingsRow(),
      warn: (msg, err) => this.o.log.warn({ err: String(err) }, msg),
    });
    this.lifecycle = new MarketLifecycle({
      core: this.core,
      catalog: this.catalog,
      hub: this.hub,
      scheduler: this.scheduler,
      log: log.child({ component: "lifecycle" }),
    });
    const signer = (accountId: string): L2Signer => {
      const auth = this.signers.get(accountId);
      if (!auth) throw new Error("the account is not connected");
      return auth;
    };
    this.reconciler = new Reconciler({
      core: this.core,
      catalog: this.catalog,
      venue: {
        openOrders: (id) => this.clobFor(id).openOrders(signer(id)),
        order: (id, hash) => orderLookup(signer(id), id, hash),
        trades: (id, after) => this.clobFor(id).trades(signer(id), { after }),
        positions: (id) => {
          if (!this.accounts) throw new Error("the account service is not attached");
          return this.accounts.positions(id);
        },
      },
      store: {
        fillsSince: (id, notAfter) => fillsSince(db, id, RECONCILE_TRADES_LOOKBACK_MS, notAfter),
        positions: (ids) => positionsById(db, ids),
      },
      isOpen: (id) => this.signers.has(id),
      openAccounts: () => [...this.signers.keys()],
      settle: (id) => {
        const lane = this.kinds.get(id) === "paper" ? this.paperLane : undefined;
        return lane ? new Promise<void>((resolve) => lane.defer(resolve)) : Promise.resolve();
      },
      scheduler: this.scheduler,
      log: log.child({ component: "reconcile" }),
      intervalMs: c.RECONCILE_INTERVAL_MS,
    });
    await this.load();
    this.catalog.start();
    this.hub.start();
    this.feeds.start();
    this.live.start();
    this.startPaper();
    return { ...new BotCommands(this.core).handlers(), ...this.system.handlers() };
  }

  private async settingsRow(): Promise<{ defaultRisk: BotRisk; timezone: string }> {
    const [row] = await this.o.db.select().from(s.settings).where(eq(s.settings.id, 1));
    return { defaultRisk: (row?.defaultRisk ?? {}) as BotRisk, timezone: row?.timezone ?? "UTC" };
  }

  private async readSettings(): Promise<void> {
    try {
      const [row] = await this.o.db.select({ tz: s.settings.timezone }).from(s.settings).where(eq(s.settings.id, 1));
      if (row) this.timezone = row.tz;
    } catch (err) {
      this.o.log.warn({ err: String(err) }, "settings read failed");
    }
  }

  /** Accounts, bots, open orders and positions, unsettled fills, day bases, kill switch, pending halts. */
  private async load(): Promise<void> {
    const db = this.o.db;
    const core = this.core;
    // Live and paper accounts alike (a paper account's cash is its venue wallet's, `real_cash_micros`).
    const accounts = await db
      .select({
        id: s.accounts.id,
        status: s.accounts.status,
        msg: s.accounts.statusMessage,
        cash: s.accounts.realCashMicros,
        syncedAt: s.accounts.lastSyncedAt,
        kind: s.accounts.kind,
      })
      .from(s.accounts)
      .where(isNull(s.accounts.deletedAt));
    for (const a of accounts) {
      core.seedAccount({
        id: a.id,
        status: a.status as AccountTradingState["status"],
        statusMessage: a.msg,
        realCash: a.cash,
        realCashReadAt: a.syncedAt.getTime(),
        kind: a.kind as AccountKind,
      });
    }
    const unsettled = await db
      .select({ id: s.trades.id, accountId: s.trades.accountId, side: s.trades.side, amount: s.trades.amountMicros })
      .from(s.trades)
      .where(and(eq(s.trades.kind, "fill"), inArray(s.trades.settlementStatus, ["matched", "mined"])));
    core.seedUnsettled(unsettled.filter((u): u is SeedUnsettled => u.side === "BUY" || u.side === "SELL"));
    const [sys] = await db.select().from(s.systemState).where(eq(s.systemState.id, 1));
    this.system.restore(
      sys?.killSwitchActivatedAt
        ? { activatedAt: sys.killSwitchActivatedAt.getTime(), closePositions: sys.killSwitchClosePositions ?? false }
        : null,
    );

    const [state, redeem] = await Promise.all([loadTradingState(db), loadRedemptions(db)]);
    const halts = await loadPendingHalts(this.o.config.JOURNAL_DIR);
    const marketIds = new Set<string>();
    for (const b of state.bots) for (const p of b.positions.values()) marketIds.add(p.marketId);
    for (const o of state.orders) marketIds.add(o.marketId);
    for (const p of redeem.positions) marketIds.add(p.marketId);
    await Promise.all(
      [...marketIds].map((id) =>
        this.catalog
          .ensure(id)
          .catch((err: unknown) => this.o.log.warn({ marketId: id, err: String(err) }, "market load failed")),
      ),
    );
    for (const b of state.bots) {
      const h = halts.get(b.id);
      if (h) {
        // A risk-reducing status that never reached Postgres wins over the stored one.
        b.status = h.status as typeof b.status;
        b.statusReason = h.statusReason as typeof b.statusReason;
        b.errorMessage = h.errorMessage;
        b.halted = true;
      }
      core.addBot(b);
      if (h) core.persistBot(b);
    }
    const loaded = state.orders.map((r) => engineOrderOf(r, this.catalog.get(r.marketId)));
    // Signed orders the rows do not know yet; orphans are asked for by the reconciliation.
    const orphans = await replayJournal(db, this.o.config.JOURNAL_DIR, loaded);
    for (const o of loaded) {
      const rt = core.bots.get(o.botId);
      if (rt) core.router.adopt(rt, o);
    }
    this.reconciler.setOrphans(orphans);
    // The persisted fills are known to the router before the user WS can deliver a settlement of one of them.
    await this.reconciler.prime(accounts.map((a) => a.id));
    if (halts.size > 0) {
      await this.persister.flush();
      await this.persister.clearPendingHalts(halts.values());
    }
    this.lifecycle.recover(redeem.positions, redeem.redemptions);
    const base = await this.dayBases(state.bots.map((b) => b.id));
    for (const b of state.bots) core.setDayBase(b.id, base.get(b.id) ?? null);
    this.o.log.info(
      { bots: state.bots.length, orders: state.orders.length, accounts: accounts.length, journalOrphans: orphans.size },
      "trading state loaded",
    );
  }

  private async dayBases(ids: string[]): Promise<Map<string, bigint>> {
    const out = new Map<string, bigint>();
    if (ids.length === 0) return out;
    const midnight = startOfLocalDay(new Date(), this.timezone);
    const rows = await this.o.db.execute<{ bot_id: string; pnl: string }>(sql`
      select distinct on (bot_id) bot_id, (equity_micros - capital_micros)::text as pnl
      from equity_points
      where bot_id in (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}) and ts <= ${midnight.toISOString()}::timestamptz
      order by bot_id, ts desc`);
    for (const r of rows) out.set(r.bot_id, BigInt(r.pnl));
    return out;
  }

  /** After the accounts are open: running bots resume, stopping ones finish. */
  async resume(): Promise<void> {
    this.core.start();
    // Every open live account is reconciled against the venue; a failed one sends its running bots to error. Paper
    // accounts go after the live bots resumed (a paper backlog never delays live), their bots held
    // until their own run is done.
    const paper = (id: string) => this.kinds.get(id) === "paper";
    await this.reconciler.startup((id) => !paper(id));
    const bots = [...this.core.bots.values()];
    const resumed = bots.filter((rt) => !rt.state.archived && rt.state.status === "running");
    const held = new Map<string, { rt: BotRuntime; status: BotStatus }[]>();
    for (const rt of bots) {
      if (rt.state.mode !== "paper") continue;
      const list = held.get(rt.state.accountId) ?? [];
      list.push({ rt, status: rt.state.status });
      held.set(rt.state.accountId, list);
    }
    await Promise.all(bots.filter((rt) => rt.state.mode !== "paper").map((rt) => this.core.restore(rt)));
    this.notifyResumed(
      resumed.filter((rt) => rt.state.mode !== "paper"),
      "",
    );
    this.reconciler.start();
    this.lifecycle.start();
    this.resumed = true;
    // Commands flow from here on: the paper runs finalize only the orders submitted before it (later ones are on
    // their way, like after a venue recovery).
    const resumedAt = Date.now();
    const reconcile = new Set([...[...this.signers.keys()].filter(paper), ...this.lateOpened]);
    this.lateOpened.clear();
    const failed = (accountId: string) => (err: unknown) => {
      this.o.log.warn({ accountId, err: String(err) }, "paper account recovery failed");
      return false;
    };
    for (const [accountId, list] of held) {
      // An account that is not open (its venue never came up) has nothing to reconcile yet: the gate holds its bots.
      if (!reconcile.has(accountId)) void this.restoreHeld(list).catch(failed(accountId));
    }
    // The paper notice names only the bots of accounts reconciled now (the others are held until their venue is up).
    const reconciled = [...reconcile].map((id) =>
      this.resumePaperAccount(id, resumedAt, held.get(id) ?? []).then((ok) => (ok ? id : null), failed(id)),
    );
    void Promise.all(reconciled).then((ids) => {
      const done = new Set(ids);
      if (!this.stopped)
        this.notifyResumed(
          resumed.filter((rt) => rt.state.mode === "paper" && done.has(rt.state.accountId)),
          PAPER_PREFIX,
        );
    });
    this.syncPaperMarkets();
  }

  /** "Platform restarted" for the bots that were running and still are after their restore (live, then paper). */
  private notifyResumed(bots: BotRuntime[], prefix: string): void {
    const running = bots.filter((rt) => rt.state.status === "running");
    if (running.length === 0) return;
    this.core.notify({
      severity: "info",
      title: `${prefix}Platform restarted`,
      message: "Running bots were resumed and reconciled with the exchange.",
      link: running.length === 1 ? `/bots/${running[0]!.id}` : "/bots",
      dedupeKey: `platform-restarted:${prefix}${this.core.clock()}`,
    });
  }

  /** One paper account's start-up run (retried like a venue recovery), then its bots resume. */
  private async resumePaperAccount(
    accountId: string,
    resumedAt: number,
    bots: { rt: BotRuntime; status: BotStatus }[],
  ): Promise<boolean> {
    const outage = this.paperOutage;
    // Gone down again: the venue's `recovered` runs the account again; the bots resume now, held by the gate.
    const superseded = () => this.stopped || outage !== this.paperOutage || this.o.paperVenue?.health().up === false;
    const ok = await this.recoverPaperAccount(accountId, resumedAt, superseded);
    await this.restoreHeld(bots);
    return ok;
  }

  /**
   * Bots held at `resume` the user did not touch meanwhile (a stop or a restart already runs them); under the bot's
   * command lock, so a command cannot interleave with the restore.
   */
  private async restoreHeld(bots: { rt: BotRuntime; status: BotStatus }[]): Promise<void> {
    await Promise.all(
      bots.map(({ rt, status }) =>
        this.core.exclusive(rt.id, async () => {
          if (!this.stopped && rt.state.status === status && !rt.active) await this.core.restore(rt);
        }),
      ),
    );
  }

  /** The account service's redeem / positions side (set before the accounts open). */
  setAccounts(accounts: LifecycleAccounts & { positions(accountId: string): Promise<VenuePosition[]> }): void {
    this.accounts = accounts;
    this.lifecycle.setAccounts(accounts);
  }

  /* ---------------------------------------------------------------- AccountTradingListener */

  opened(accountId: string, handle: AccountHandle, creds: AccountCredentials, kind: AccountKind = "live"): void {
    const paper = kind === "paper";
    // A paper account never falls back to the live venue: no origin, no open (the account service shows the error).
    const origin = paper ? (this.o.paperVenue?.origin ?? null) : null;
    if (paper && !origin) throw new Error("Paper venue is not running");
    this.core.opened(accountId, handle, creds, origin ? { kind: "paper", origin: origin.clobUrl } : { kind: "live" });
    this.kinds.set(accountId, kind);
    this.signers.set(accountId, new L2Signer(creds.signerAddress, creds.clobCreds));
    this.creds.set(accountId, creds.clobCreds);
    void this.userWs.get(accountId)?.close();
    if (this.stopped) return;
    const router = this.core.router;
    const booked = (ev: UserTradeEvent, rx: bigint) => {
      router.onTrade(accountId, ev);
      this.latency.record("fill_to_accounting", process.hrtime.bigint() - rx);
    };
    // A paper account's events wait in the paper lane for the live work.
    const lane = paper ? this.paperLane : undefined;
    const ws = new UserWs({
      url: origin ? origin.userWsUrl : this.o.endpoints.userWsUrl,
      credentials: creds.clobCreds,
      onOrder: lane ? (ev) => lane.run(() => router.onOrder(accountId, ev)) : (ev) => router.onOrder(accountId, ev),
      onTrade: lane
        ? (ev) => {
            const rx = frameReceivedNs();
            lane.run(() => booked(ev, rx));
          }
        : (ev) => booked(ev, frameReceivedNs()),
      onReconnected: () => {
        this.o.log.warn({ accountId }, "user ws reconnected: reconciling the missed events");
        this.reconciler.request(accountId, "ws_reconnect");
      },
      logger: this.o.log.child({ component: "user-ws", accountId }),
      metrics: this.venueMetrics,
    });
    this.userWs.set(accountId, ws);
    ws.start();
  }

  closed(accountId: string): void {
    this.core.closed(accountId);
    this.kinds.delete(accountId);
    this.signers.delete(accountId);
    this.creds.delete(accountId);
    const ws = this.userWs.get(accountId);
    this.userWs.delete(accountId);
    void ws?.close();
  }

  state(accountId: string, st: AccountTradingState): void {
    this.core.state(accountId, st);
  }

  cash(accountId: string): AccountCash | null {
    return this.core.cash(accountId);
  }

  /** A paper account opened after the startup reconciliation (its venue was late): reconciled before it trades. */
  async recovered(accountId: string): Promise<void> {
    if (this.stopped) return;
    // Opened while the start-up reconciliation runs (after its snapshot of the open accounts): reconciled once
    // `resume` is done.
    if (!this.resumed) return void this.lateOpened.add(accountId);
    // Its bots may already send (held by the gate until now): only what was submitted before is finalized.
    await this.reconciler.recoverAccount(accountId, Date.now());
  }

  retire(accountId: string): (() => void) | null {
    return this.core.retire(accountId);
  }

  withhold(accountId: string, amount: bigint): (() => void) | null {
    return this.core.withhold(accountId, amount);
  }

  setRealCash(accountId: string, cash: bigint, readAt: number): void {
    this.core.setRealCash(accountId, cash, readAt);
  }

  /* ---------------------------------------------------------------- paper venue (DEC-047) */

  /** Venue events, `astra_paper_venue_up`, market interest, the RTT calibration and `KEYS.enginePaper`. */
  private startPaper(): void {
    const v = this.o.paperVenue ?? null;
    const log = this.o.log;
    if (v) {
      // `WorkerPaperVenue` registers (and sets) its own `astra_paper_venue_up`; other venues report it via `health()`.
      if (!this.o.registry.getSingleMetric("astra_paper_venue_up")) {
        new Gauge({
          name: "astra_paper_venue_up",
          help: "1 while the paper venue accepts requests",
          registers: [this.o.registry],
          collect() {
            this.set(v.health().up ? 1 : 0);
          },
        });
      }
      this.paperOff.push(
        v.on("suspended", (ids) => {
          log.warn({ accounts: ids.length }, "paper venue restarting: paper accounts suspended");
          this.paperOutage++;
          this.core.suspend(ids, true);
        }),
        v.on("recovered", (e) => void this.paperRecovered(e.accountIds, e.listenAt)),
      );
      this.paperTimer = setInterval(() => {
        this.syncPaperMarkets();
        this.watchPaperUp();
      }, PAPER_MARKETS_MS);
      this.paperTimer.unref?.();
    }
    this.calibrateTimer = setInterval(() => this.calibrate(), CALIBRATE_MS);
    this.calibrateTimer.unref?.();
    void this.writePaperState();
  }

  /**
   * The restarted worker listens again. Orders in flight to the dead one get up to `PAPER_DRAIN_MS` to answer
   * (their result is unknown), then each account is reconciled (orders submitted before `listenAt` finalized) and
   * only then trades again (held cancels go out).
   */
  private async paperRecovered(ids: readonly string[], listenAt: number): Promise<void> {
    const log = this.o.log;
    const outage = this.paperOutage;
    const superseded = () => this.stopped || outage !== this.paperOutage || this.o.paperVenue?.health().up === false;
    const deadline = Date.now() + PAPER_DRAIN_MS;
    while (!this.stopped && Date.now() < deadline && ids.some((id) => this.core.router.inFlight(id) > 0)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (this.stopped) return;
    if (this.resumed) {
      await Promise.all(
        ids.filter((id) => this.signers.has(id)).map((id) => this.recoverPaperAccount(id, listenAt, superseded)),
      );
    }
    // The worker died again meanwhile: the accounts stay suspended until the `recovered` of the next worker.
    if (superseded()) {
      log.warn({ accounts: ids.length }, "paper venue went down again during recovery");
      return;
    }
    this.core.suspend(ids, false);
    log.info({ accounts: ids.length }, "paper venue recovered");
  }

  /**
   * The recovery run of one account. A failure while the venue is going down again (its socket dies before the
   * host sees the exit) must not fault the bots: retried while the venue is up, the last attempt faults them.
   * Resolves whether a run succeeded.
   */
  private async recoverPaperAccount(
    id: string,
    listenAt: number | undefined,
    superseded: () => boolean,
  ): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      const last = attempt >= PAPER_RECOVERY_ATTEMPTS;
      const ok = await this.reconciler
        .recoverAccount(id, listenAt, { quiet: !last })
        .catch(
          (err: unknown) => (
            this.o.log.warn({ accountId: id, err: String(err) }, "paper recovery reconciliation failed"),
            true
          ),
        );
      if (ok || last) return ok;
      await new Promise((r) => setTimeout(r, PAPER_RECOVERY_RETRY_MS));
      if (superseded()) return false;
    }
  }

  /** One notification when the venue stays down `PAPER_DOWN_NOTIFY_MS`; re-armed once it is up. */
  private watchPaperUp(): void {
    const v = this.o.paperVenue;
    if (!v || this.stopped) return;
    const now = Date.now();
    if (v.health().up) {
      this.paperDownSince = null;
      this.paperDownNotified = false;
      return;
    }
    this.paperDownSince ??= now;
    if (this.paperDownNotified || now - this.paperDownSince < PAPER_DOWN_NOTIFY_MS) return;
    this.paperDownNotified = true;
    void this.o.notifier
      .notify({
        severity: "error",
        title: `${PAPER_PREFIX}Paper trading is unavailable`,
        message:
          "The paper venue is not responding. Paper bots cannot trade until it is back; live trading is not affected.",
        link: "/accounts",
        dedupeKey: `paper-venue-down:${this.paperDownSince}`,
      })
      .catch((err: unknown) => this.o.log.warn({ err: String(err) }, "paper venue notification failed"));
  }

  /** Markets of paper orders, positions and running paper bots. */
  private paperMarkets(): Set<string> {
    const out = new Set<string>();
    for (const rt of this.core.bots.values()) {
      if (this.core.accounts.get(rt.state.accountId)?.kind !== "paper") continue;
      for (const o of rt.state.orders.values()) out.add(o.marketId);
      for (const p of rt.state.positions.values()) out.add(p.marketId);
      if (!rt.state.archived && rt.state.status === "running") for (const id of rt.marketIds) out.add(id);
    }
    return out;
  }

  /** `retain` / `release` / `marketParams` so the venue holds exactly the markets of `paperMarkets`. */
  syncPaperMarkets(): void {
    const v = this.o.paperVenue;
    if (!v || this.stopped || !this.core) return;
    const want = this.paperMarkets();
    const add: PaperMarketParams[] = [];
    const changed: PaperMarketParams[] = [];
    for (const id of want) {
      const m = this.catalog.get(id);
      if (!m) continue;
      const p = paperParamsOf(m);
      const sig = paramsKey(p);
      const prev = this.paperRetained.get(id);
      if (prev === sig) continue;
      this.paperRetained.set(id, sig);
      (prev === undefined ? add : changed).push(p);
    }
    const gone = [...this.paperRetained.keys()].filter((id) => !want.has(id));
    for (const id of gone) this.paperRetained.delete(id);
    try {
      if (add.length > 0) v.retain(add);
      if (changed.length > 0) v.marketParams(changed);
      if (gone.length > 0) v.release(gone);
    } catch (err) {
      this.o.log.warn({ err: String(err) }, "paper market parameters not sent");
    }
  }

  /** Every `CALIBRATE_MS`: the taker delay measured on live orders and their round trips go to the paper venue. */
  calibrate(): void {
    if (this.stopped) return;
    const snap = this.venueRtt.snapshot();
    if (this.itode.update(snap)) {
      this.catalog.applyItodeMs();
      this.syncPaperMarkets();
    }
    try {
      this.o.paperVenue?.rttCalibration(snap);
    } catch (err) {
      this.o.log.warn({ err: String(err) }, "RTT calibration not sent to the paper venue");
    }
    void this.writePaperState();
  }

  /** `KEYS.enginePaper` for `GET /system/state` (the api reads it; absent = paper off). */
  async writePaperState(): Promise<void> {
    const on = (this.o.paperVenue ?? null) !== null;
    const value = on
      ? { paperEnabled: true, takerDelayMs: this.itode.ms, takerDelaySource: this.itode.source }
      : { paperEnabled: false };
    try {
      await this.o.redis.set(KEYS.enginePaper, JSON.stringify(value), "PX", PAPER_STATE_TTL_MS);
    } catch (err) {
      this.o.log.warn({ err: String(err) }, "paper state write failed");
    }
  }

  /* ---------------------------------------------------------------- shutdown */

  /**
   * Strategies and timers stop, the persister is flushed; venue orders stay (the restart adopts them). Everything
   * before the flush gets what is left of `deadline` minus `PERSIST_FLUSH_RESERVE_MS` (a slow venue socket or worker is
   * abandoned), so the flush always starts before the process force-exits.
   */
  async stop(deadline = Date.now() + 13_000): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.settingsTimer);
    clearInterval(this.paperTimer);
    clearInterval(this.calibrateTimer);
    for (const off of this.paperOff.splice(0)) off();
    this.stopTimeSync?.();
    const log = this.o.log;
    this.lifecycle?.stop();
    this.reconciler?.stop();
    this.core?.stop();
    const venue = async (): Promise<void> => {
      await Promise.allSettled([...this.userWs.values()].map((ws) => ws.close()));
      this.userWs.clear();
      await this.pool?.close().catch((err: unknown) => log.warn({ err: String(err) }, "execution pool close failed"));
      this.catalog.stop();
      await Promise.allSettled([this.hub.stop(), this.feeds.stop()]);
      await this.live.flush().catch(() => {});
    };
    if (!(await within(venue(), deadline - PERSIST_FLUSH_RESERVE_MS - Date.now())))
      log.warn("venue shutdown timed out; flushing the persister");
    // Paper results still waiting for their slice are booked before the last flush (the strategies are stopped).
    this.paperLane?.flush();
    this.live.stop();
    await this.persister
      .close(Math.max(1_000, deadline - Date.now()))
      .catch((err: unknown) => log.error({ err: String(err) }, "persister close failed"));
    this.scheduler.stop();
    await Promise.allSettled(this.transports.map((t) => t.close()));
  }
}

/** A catalog market as the paper venue takes it (the catalog is the single source of its parameters). */
export function paperParamsOf(m: MarketRuntime): PaperMarketParams {
  const mode = m.takerDelayMode ?? null;
  return {
    market: {
      conditionId: m.id as Hex,
      question: m.title,
      // The worker resolves and refreshes by conditionId; the slugs only label its positions (`PositionMeta`).
      slug: m.slug ?? m.id,
      eventSlug: m.eventSlug,
      seriesSlug: m.seriesSlug ?? null,
      tokens: m.tokens.map((t) => ({ tokenId: t.tokenId, outcome: t.outcome })),
      negRisk: m.negRisk,
      tickSize: m.tick,
      minOrderSize: m.minOrderSize,
      acceptingOrders: m.acceptingOrders,
      closed: m.status !== "open",
      startDate: m.startDate,
      endDate: m.endDate,
      feesEnabled: m.feesEnabled,
      feeSchedule: m.feeSchedule,
      secondsDelay: mode === "async" ? m.takerDelayMs / 1000 : 0,
    },
    takerDelay:
      mode === "sync"
        ? { kind: "itode", ms: m.takerDelayMs }
        : mode === "async"
          ? { kind: "sports", ms: m.takerDelayMs }
          : null,
  };
}

function paramsKey(p: PaperMarketParams): string {
  const m = p.market;
  return JSON.stringify(
    [m.tickSize, m.minOrderSize, m.acceptingOrders, m.closed, m.feesEnabled, m.feeSchedule, p.takerDelay],
    (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v),
  );
}

/** The paper lane with `astra_paper_lane_wait_seconds` (one per registry: the bench's restart trials share one). */
function paperLane(registry: Registry, log: Logger): PaperLane {
  const name = "astra_paper_lane_wait_seconds";
  const wait =
    (registry.getSingleMetric(name) as Histogram | undefined) ??
    new Histogram({
      name,
      help: "Engine thread: how long paper work (paper bots' market data, timers, paper execution callbacks) waited for live work, per slice",
      buckets: [1e-5, 5e-5, 1e-4, 2.5e-4, 5e-4, 1e-3, 2.5e-3, 5e-3, 1e-2, 2.5e-2, 0.1, 1],
      registers: [registry],
    });
  return new PaperLane({
    onError: (err) => log.error({ err: err instanceof Error ? err.stack : String(err) }, "paper lane task failed"),
    onSlice: (ns) => wait.observe(Number(ns) / 1e9),
  });
}

/** True when `p` settled within `ms` (its rejection is ignored). */
async function within(p: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((r) => (timer = setTimeout(() => r(false), Math.max(0, ms))));
  try {
    return await Promise.race([
      p.then(
        () => true,
        () => true,
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
