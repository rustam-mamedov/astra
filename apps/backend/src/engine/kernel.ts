import type { Server } from "node:http";
import { parseDec } from "@astra/shared";
import { sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Registry } from "prom-client";
import { Gauge } from "prom-client";
import { CommandConsumer } from "../bus/command-consumer.js";
import { EngineLock } from "../bus/engine-lock.js";
import { EventPublisher } from "../bus/events.js";
import { HeartbeatWriter } from "../bus/heartbeat.js";
import { createRedis, quitAll } from "../bus/redis.js";
import { newId } from "../common/ids.js";
import type { EngineConfig } from "../config/env.js";
import { EnvKeyProvider, SecretBox } from "../crypto/envelope.js";
import { TransitCipher } from "../crypto/transit.js";
import { createDb, type DbHandle } from "../db/client.js";
import { startMetricsServer } from "../observability/metrics.js";
import { venueMetrics } from "../venues/metrics.js";
import type { AccountVenue, VenueMarket } from "../venues/types.js";
import { SimAccounts } from "../venues/sim/accounts.js";
import { PolymarketAccounts } from "../venues/polymarket/accounts.js";
import { ClobClient, keepTimeSynced } from "../venues/polymarket/clob.js";
import { DataApiClient } from "../venues/polymarket/data-api.js";
import { checkGeoblock, geoblockTransport } from "../venues/polymarket/geoblock.js";
import { OnchainClient } from "../venues/polymarket/onchain.js";
import { PaperAccounts } from "../venues/paper/account-venue.js";
import { createPaperVenue } from "../venues/paper/factory.js";
import type { PaperVenue } from "../venues/paper/types.js";
import { HttpTransport, ServerClock } from "../venues/transport.js";
import { AccountService } from "./accounts/account-service.js";
import { VERIFICATION_TTL_MS, VerificationStore } from "./accounts/verification-store.js";
import { PersistCommandJournal } from "./command-journal.js";
import { createHandlers, dispatchCommand } from "./handlers.js";
import { LocationCheck } from "./location-check.js";
import { Notifier } from "./notifier.js";
import { startVenueEndpoints, TradingStack, type VenueEndpoints } from "./trading.js";

type State = "created" | "starting" | "ready" | "stopping" | "stopped";

/**
 * Engine lifecycle. Start order: instance lock → Postgres and the master key → geoblock check → venue endpoints →
 * live accounts with their heartbeat chains → trading state (`TradingStack`: order journal replay, positions, market
 * data) → every account → reconciliation and bots resume → command consumer → metrics / health server → readiness
 * heartbeat (`astra:engine:ready`). Shutdown stops taking commands first and releases the lock last.
 */
export class EngineKernel {
  readonly instanceId = newId();
  /** Id of this engine run; `seq.epoch` of every event. */
  readonly epoch = newId();
  private state: State = "created";
  private redis!: Redis;
  private blocking!: Redis;
  private db!: DbHandle;
  private lock!: EngineLock;
  private consumer!: CommandConsumer;
  private heartbeat!: HeartbeatWriter;
  private metricsServer: Server | undefined;
  private accounts: AccountService | undefined;
  private endpoints: VenueEndpoints | undefined;
  private trading: TradingStack | undefined;
  /** `null` with `PAPER_ENABLED=false`. */
  private paperVenue: PaperVenue | null = null;
  private paperAccounts: PaperAccounts | null = null;
  private transports: HttpTransport[] = [];
  /** Live mode only: the other modes send no order to the real venue. */
  private location: LocationCheck | undefined;
  private stopTimeSync: (() => void) | undefined;
  private shutdownPromise: Promise<void> | undefined;

  constructor(
    private readonly config: EngineConfig,
    private readonly log: Logger,
    private readonly registry: Registry,
    /** Invoked when the process must exit (lock taken over by another instance). */
    private readonly onFatal: (reason: string) => void,
    /**
     * Venue endpoints owned by the caller (tests: the sim exchange outlives an engine restart like the real venue);
     * they are not closed on shutdown. Default: started from the config.
     */
    private readonly ownEndpoints?: VenueEndpoints,
    /**
     * A paper venue owned by the caller (tests: it outlives an engine restart; `null` = paper off), not
     * stopped on shutdown. Default: `createPaperVenue(config)`.
     */
    private readonly ownPaperVenue?: PaperVenue | null,
  ) {
    const gauge: Gauge = new Gauge({
      name: "astra_engine_ready",
      help: "1 when the engine is ready and holds the instance lock",
      registers: [registry],
      collect: () => gauge.set(this.state === "ready" ? 1 : 0),
    });
  }

  /** A token's market for the sim exchange (through the engine catalog). */
  venueMarket(tokenId: string): Promise<VenueMarket | null> {
    return this.trading?.venueMarket(tokenId) ?? Promise.resolve(null);
  }

  get ready(): boolean {
    return this.state === "ready";
  }

  /** The paper venue of this engine (null = paper trading off / not started yet). */
  get paper(): PaperVenue | null {
    return this.paperVenue;
  }

  async start(): Promise<void> {
    this.state = "starting";
    const log = this.log.child({ instanceId: this.instanceId });
    this.redis = createRedis(this.config, "engine");
    this.redis.on("error", (err) => log.warn({ err: err.message }, "redis error"));

    // 1. Instance lock (waits up to 15 s for the previous instance to release it).
    this.lock = new EngineLock(this.redis, this.instanceId, {
      onLost: () => {
        log.error("engine lock is held by another instance; shutting down");
        // The other engine has loaded its state from Postgres: ours is stale from here on.
        this.trading?.persister.abandon();
        this.onFatal("lock lost");
      },
      onRenewError: (err) => log.warn({ err: String(err) }, "engine lock renewal failed; still trading"),
    });
    await this.lock.acquire();
    log.info("engine lock acquired");

    // Postgres and the master key.
    this.db = createDb({ ...this.config, applicationName: "astra-engine" });
    await this.db.db.execute(sql`select 1`);
    const box = this.config.ASTRA_MASTER_KEY
      ? new SecretBox(new EnvKeyProvider(this.config.ASTRA_MASTER_KEY, this.config.ASTRA_MASTER_KEY_PREVIOUS))
      : null;
    if (!box) log.warn("ASTRA_MASTER_KEY is not set: accounts cannot be connected or loaded");

    // 2. Geoblock (live only): a restricted host keeps every live account in `error` (read-only engine).
    if (this.config.VENUE_MODE === "live") {
      this.location = new LocationCheck({
        check: async () => {
          const t = geoblockTransport();
          try {
            return await checkGeoblock(t);
          } finally {
            await t.close().catch(() => {});
          }
        },
        log,
        onChange: () => void this.accounts?.syncAll(),
      });
      await this.location.start();
    }

    // Venue endpoints: live Polymarket, or the sim exchange (+ replay server) on loopback.
    this.endpoints = this.ownEndpoints ?? (await startVenueEndpoints(this.config, (t) => this.venueMarket(t)));

    // The paper venue starts in parallel with the trading state load; paper accounts wait for it
    // (`PAPER_READY_MS`) and stay in `error` until it is up.
    const paper = (this.paperVenue =
      this.ownPaperVenue !== undefined
        ? this.ownPaperVenue
        : createPaperVenue(this.config, { endpoints: this.endpoints, log, registry: this.registry }));
    if (paper) {
      void paper.start().catch((err: unknown) => log.error({ err: String(err) }, "paper venue failed to start"));
      this.paperAccounts = new PaperAccounts({ venue: paper, metrics: venueMetrics(this.registry) });
    }

    const events = new EventPublisher(this.redis, this.epoch);
    const notifier = new Notifier(this.db.db, events);
    const cipher = new TransitCipher(this.config.COMMAND_TRANSIT_KEY);

    // Accounts: decrypt, open, heartbeat chains, periodic sync. The live accounts open and their heartbeat
    // chains start before the trading state loads (the first heartbeat never waits on it); the trading core learns of
    // them — and opens a user WS per account — in `accounts.start()` below.
    this.accounts = new AccountService({
      db: this.db.db,
      redis: this.redis,
      events,
      notifier,
      venue: this.accountVenue(this.endpoints, log),
      paper: paper && this.paperAccounts ? { venue: paper, accounts: this.paperAccounts } : null,
      box,
      verifications: new VerificationStore(this.redis, cipher, VERIFICATION_TTL_MS),
      log: log.child({ component: "accounts" }),
      heartbeatEnabled: this.config.HEARTBEAT_ENABLED,
      syncIntervalMs: this.config.ACCOUNT_SYNC_INTERVAL_MS,
      geoblock: () => this.location?.message ?? null,
    });
    await this.accounts.openLiveEarly();

    // 3. Trading state: persister, catalog, market data, execution pool, bots / orders / positions.
    this.trading = new TradingStack({
      config: this.config,
      endpoints: this.endpoints,
      db: this.db.db,
      redis: this.redis,
      events,
      notifier,
      registry: this.registry,
      log,
      location: () => this.location?.state ?? "allowed",
      requestSync: (id) => this.accounts?.requestSync(id),
      paperVenue: paper,
    });
    const botHandlers = await this.trading.start();

    // The trading core sees every account from here on (the stack opens a user WS per account).
    this.accounts.setTradingListener(this.trading);
    this.trading.setAccounts(this.accounts);
    await this.accounts.start();

    // 4. Accounts are reconciled against the venue; then running bots resume and stopping ones finish.
    await this.trading.resume();

    // 5. Commands.
    this.blocking = createRedis(this.config, "engine-cmd", { maxRetriesPerRequest: null });
    this.blocking.on("error", (err) => log.warn({ err: err.message }, "redis (cmd) error"));
    this.consumer = new CommandConsumer(
      this.redis,
      this.blocking,
      cipher,
      this.instanceId,
      dispatchCommand({ ...createHandlers(events, this.accounts), ...botHandlers }),
      log,
      new PersistCommandJournal(this.db.db, this.trading.persister),
    );
    await this.consumer.start();

    // Health / metrics on the internal port.
    this.metricsServer = await startMetricsServer({
      host: this.config.METRICS_HOST,
      port: this.config.METRICS_PORT,
      registry: this.registry,
      health: () => {
        const execution = this.trading?.healthy ?? true;
        return {
          ok: this.state === "ready" && execution,
          details: { state: this.state, epoch: this.epoch, execution },
        };
      },
    });

    // 6. Readiness last.
    this.heartbeat = new HeartbeatWriter(this.redis, { instanceId: this.instanceId, epoch: this.epoch }, (err) =>
      log.warn({ err: String(err) }, "heartbeat write failed"),
    );
    await this.heartbeat.start();
    this.state = "ready";
    log.info({ epoch: this.epoch, venueMode: this.config.VENUE_MODE }, "engine ready");
  }

  private accountVenue(e: VenueEndpoints, log: Logger): AccountVenue {
    const c = this.config;
    if (e.wallets) return new SimAccounts({ initialCash: parseDec(c.SIM_INITIAL_CASH), wallets: e.wallets });
    const metrics = venueMetrics(this.registry);
    const clobTransport = new HttpTransport({ origin: e.clobUrl, service: "clob", connections: 4, metrics });
    const relayerTransport = new HttpTransport({
      origin: c.POLYMARKET_RELAYER_URL,
      service: "relayer",
      connections: 1,
      metrics,
    });
    const dataTransport = new HttpTransport({
      origin: c.POLYMARKET_DATA_URL,
      service: "data",
      connections: 1,
      metrics,
    });
    this.transports.push(clobTransport, relayerTransport, dataTransport);
    const clob = new ClobClient({ transport: clobTransport, clock: new ServerClock() });
    // L1 requests of the accounts (derive, approvals) carry a timestamp the venue checks.
    this.stopTimeSync = keepTimeSynced(clob, (err) =>
      log.warn({ err: String(err) }, "CLOB time sync failed (accounts)"),
    );
    return new PolymarketAccounts({
      clob,
      onchain: new OnchainClient({ rpcUrls: c.POLYGON_RPC_URLS }),
      data: new DataApiClient(dataTransport),
      relayerTransport,
      clobKeyNonce: c.ASTRA_CLOB_KEY_NONCE,
      log: log.child({ component: "polymarket-accounts" }),
    });
  }

  /** Graceful shutdown. Idempotent. */
  shutdown(): Promise<void> {
    this.shutdownPromise ??= this.doShutdown();
    return this.shutdownPromise;
  }

  private async doShutdown(): Promise<void> {
    const prev = this.state;
    // The process force-exits 15 s after the signal (main.engine.ts): the persister flush must start before that.
    const deadline = Date.now() + 13_000;
    this.state = "stopping";
    this.log.info({ from: prev }, "engine shutting down");
    // 1–2. Stop taking commands; wait for in-flight work (≤ 3 s). Not after losing the lock: the strategies must stop
    // now, and nothing the handlers do is saved any more.
    await this.consumer?.stop(this.lock?.isLost ? 0 : 3_000).catch(() => {});
    this.location?.stop();
    this.stopTimeSync?.();
    // 3. Strategies stop, the persister is flushed; resting venue orders stay for the next start to adopt.
    await this.trading
      ?.stop(deadline)
      .catch((err: unknown) => this.log.error({ err: String(err) }, "trading stop failed"));
    // 4. Stop the heartbeats (account chains and the engine readiness key).
    await this.accounts?.stop().catch((err: unknown) => this.log.warn({ err: String(err) }, "accounts stop failed"));
    await this.paperAccounts?.shutdown().catch(() => {});
    if (this.ownPaperVenue === undefined) {
      await this.paperVenue
        ?.stop()
        .catch((err: unknown) => this.log.warn({ err: String(err) }, "paper venue stop failed"));
    }
    if (!this.ownEndpoints) await this.endpoints?.close().catch(() => {});
    await Promise.allSettled(this.transports.map((x) => x.close()));
    await this.heartbeat?.stop().catch(() => {});
    // 5. Release the instance lock.
    await this.lock?.release().catch(() => {});
    await new Promise<void>((r) => (this.metricsServer ? this.metricsServer.close(() => r()) : r()));
    await quitAll(this.blocking, this.redis);
    await this.db?.close().catch(() => {});
    this.state = "stopped";
    this.log.info("engine stopped");
  }
}
