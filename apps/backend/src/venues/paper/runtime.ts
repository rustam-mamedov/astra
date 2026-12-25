import type { Sql, TransactionSql } from "postgres";
import { getAddress } from "viem";
import type { Resolution } from "../polymarket/data-api.js";
import type { SimExchangeCore, SimMarket } from "../sim/exchange/core.js";
import { startSimExchange, type SimExchange, type SimExchangeOptions } from "../sim/exchange/server.js";
import { SimWallets } from "../sim/wallets.js";
import { ServerClock } from "../transport.js";
import type { Address, OrderBookSnapshot, VenueMarket } from "../types.js";
import { cancelMarketOrders, PaperAccounts } from "./accounts.js";
import { encodeBig } from "./codec.js";
import { CommitQueue } from "./commit-queue.js";
import { PAPER_CONTRACTS } from "./domain.js";
import { LatencyModel, type LatencyMode } from "./latency.js";
import { paperMarketData, type PaperMarketData } from "./market-data.js";
import { MarketRefresh, type MarketState } from "./market-refresh.js";
import { Resolver } from "./resolver.js";
import { RestBudget } from "./rest-budget.js";
import {
  accountExists,
  bumpEpoch,
  ledgerByOp,
  KEEP_CLOSED_ORDERS,
  KEEP_SETTLED_TRADES,
  loadState,
  pruneCandidates,
  retention,
  RowSerializer,
  writeRows,
  type Rows,
} from "./store.js";
import type { PaperKey, PaperMarketParams, RttCalibration } from "./types.js";

/**
 * The paper venue inside its worker thread (DEC-047): claims the paper tables (epoch), loads the
 * persisted state (dead-man cutoff first), restores the sim exchange core from it, registers the keys it was given
 * and only then listens. From then on every core operation goes through the commit queue; HTTP responses wait for
 * the latency model and their commit, user-WS events for their commit.
 *
 * Also runs here: the market-state poll, the resolution poll, the server clock sync (up/down cutoff), the market-data
 * lag `L̂`, the `last_heartbeat_at` throttle and the hourly retention. Everything external is injectable (tests).
 */

export type PaperLog = (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;

/** Upstream reads of the worker (all within the REST budget); any may be absent (tests, `VENUE_MODE=sim`). */
export interface PaperUpstream {
  /** Gamma: the state of markets by condition id (a request per closed = false / true). */
  markets?(conditionIds: readonly string[]): Promise<MarketState[]>;
  /** Data API `/v2/resolutions`. */
  resolutions?(conditionIds: readonly string[]): Promise<Resolution[]>;
  /** CLOB `GET /book` (resync of an out-of-sync book). */
  book?(tokenId: string): Promise<OrderBookSnapshot>;
  /** CLOB `GET /time` into `clock`. */
  syncClock?(clock: ServerClock): Promise<void>;
}

export interface PaperRuntimeOptions {
  sql: Sql;
  host?: string;
  port?: number;
  latency?: LatencyMode | LatencyModel;
  /** The worker's own market WS (`url`), or a ready-made source (tests: `ManualMarketData` + `isStale`). */
  marketData: { url: string; maxAssetsPerConn?: number } | PaperMarketData;
  upstream?: PaperUpstream;
  clock?: ServerClock;
  keys?: readonly PaperKey[];
  markets?: readonly PaperMarketParams[];
  calibration?: RttCalibration | null;
  mineMs?: number;
  confirmMs?: number;
  heartbeatWindowMs?: number;
  deadManMs?: number;
  rateLimits?: SimExchangeOptions["rateLimits"];
  verifySignatures?: boolean;
  now?: () => number;
  random?: () => number;
  restPerSec?: number;
  /** Poll periods (tests). */
  refresh?: { fullMs?: number; nearMs?: number; nearWindowMs?: number };
  resolverMs?: number;
  retentionMs?: number;
  /** Finished rows held in memory (tests; defaults `KEEP_CLOSED_ORDERS`, `KEEP_SETTLED_TRADES`). */
  keep?: { closedOrders: number; settledTrades: number };
  /** Period of the check that drops older finished rows from memory (default 1 min). */
  trimMs?: number;
  /** Period of the released-market unsubscribe check (default 1 s). */
  releaseSweepMs?: number;
  log?: PaperLog;
  /** A commit failed (the queue stopped): the worker must exit and reload. */
  onFatal(err: unknown): void;
  /** Tests: runs inside every commit transaction after the rows were written. */
  writeHook?: (tx: TransactionSql, rows: Rows) => Promise<void>;
  /** Tests: runs after every commit, before its responses / events are released. */
  afterCommit?: (rows: Rows) => void | Promise<void>;
}

export interface PaperRuntimeStats {
  lagSeconds: number;
  latePrints: number;
  queueDepth: number;
  writtenSeq: number;
  wallets: number;
  openOrders: number;
}

export interface PaperRuntime {
  readonly epoch: bigint;
  readonly exchange: SimExchange;
  readonly core: SimExchangeCore;
  readonly wallets: SimWallets;
  readonly queue: CommitQueue;
  readonly accounts: PaperAccounts;
  readonly latency: LatencyModel;
  readonly clock: ServerClock;
  readonly port: number;
  /** Local ms when the state was restored (before the listen). */
  readonly restoredAt: number;
  readonly loaded: {
    wallets: number;
    orders: number;
    trades: number;
    deadMan: string[];
    skipped: number;
    rejectedKeys: number;
  };
  retain(params: readonly PaperMarketParams[]): void;
  release(conditionIds: readonly string[]): void;
  marketParams(params: readonly PaperMarketParams[]): void;
  rttCalibration(c: RttCalibration): void;
  refreshMarkets(): Promise<void>;
  resolveMarkets(): Promise<number>;
  /** Prunes `paper_markets` rows (hourly with the retention); resolves with the number of candidates. */
  pruneMarkets(olderThanMs?: number): Promise<number>;
  /** Released condition ids whose market data waits for their open orders to close. */
  readonly releasing: ReadonlySet<string>;
  stats(): PaperRuntimeStats;
  stop(): Promise<void>;
}

const HEARTBEAT_WRITE_MS = 1_000;
const DEAD_MAN_MS = 15_000;
const DAY = 86_400_000;
const UP_DOWN = new Set(["up", "down"]);

/** Up / down series market (outcomes Up / Down): marketable orders stop at `endDate` by the venue clock. */
export function isUpDown(m: Pick<VenueMarket, "tokens">): boolean {
  return m.tokens.length === 2 && m.tokens.every((t) => UP_DOWN.has(t.outcome.toLowerCase()));
}

export async function startPaperRuntime(o: PaperRuntimeOptions): Promise<PaperRuntime> {
  const log: PaperLog = o.log ?? (() => {});
  const now = o.now ?? Date.now;
  const clock = o.clock ?? new ServerClock();
  const latency =
    o.latency instanceof LatencyModel ? o.latency : new LatencyModel({ mode: o.latency ?? "model", random: o.random });
  if (o.calibration) latency.setCalibration(o.calibration);
  const budget = new RestBudget(o.restPerSec ?? 5);
  const up = o.upstream ?? {};

  const epoch = await bumpEpoch(o.sql);
  const keep = o.keep ?? { closedOrders: KEEP_CLOSED_ORDERS, settledTrades: KEEP_SETTLED_TRADES };
  const loaded = await loadState(o.sql, epoch, {
    deadManMs: o.deadManMs,
    maxClosedOrders: keep.closedOrders,
    maxSettledTrades: keep.settledTrades,
  });
  if (loaded.deadMan.length)
    log("warn", "paper dead-man: live orders of stale wallets cancelled at load", { wallets: loaded.deadMan });
  if (loaded.skipped)
    log("warn", "paper load: orders / trades without a market row skipped", { skipped: loaded.skipped });

  const accounts = loaded.accounts;
  const closed = loaded.closed;
  const retained = new Map<string, SimMarket>();
  let core: SimExchangeCore | null = null;

  const wallets = new SimWallets(0n, { autoCreate: false });
  const serializer = new RowSerializer({
    accountOf: (a) => accounts.get(getAddress(a)) ?? null,
    marketOf: (cid) => core?.marketById(cid),
    now,
  });
  for (const m of loaded.markets) serializer.persistedMarkets.add(m);
  let fatal = false;
  const queue: CommitQueue = new CommitQueue({
    wallets,
    serializer,
    write: async (rows) => {
      await writeRows(o.sql, epoch, rows, o.writeHook ? (tx) => o.writeHook!(tx, rows) : undefined);
      await o.afterCommit?.(rows);
    },
    onFatal: (err) => {
      if (fatal) return;
      fatal = true;
      log("error", "paper commit failed; the worker reloads from Postgres", { err: String(err) });
      o.onFatal(err);
    },
  });
  wallets.observer = queue;

  const md: PaperMarketData =
    "url" in o.marketData
      ? paperMarketData({
          url: o.marketData.url,
          maxAssetsPerConn: o.marketData.maxAssetsPerConn,
          onLag: (venueTs, receivedAt) => latency.observeLag(receivedAt + clock.offset - venueTs),
          resync: up.book
            ? async (id) => {
                await budget.take(1);
                return up.book!(id);
              }
            : undefined,
        })
      : o.marketData;

  /* ------------------------------------------------------------ market parameters */

  const touch = (m: SimMarket) => queue.extra((s) => s.touchMarket(m));

  /** Applies catalog parameters; the venue keeps its own market state (closed / accepting orders). */
  const applyParams = (c: SimExchangeCore, p: PaperMarketParams): SimMarket => {
    const cur = c.marketById(p.market.conditionId);
    if (!cur) {
      const m = c.addMarket({ ...p.market, takerDelay: p.takerDelay } as VenueMarket);
      touch(m);
      return m;
    }
    const before = JSON.stringify(encodeBig(cur));
    const { closed: wasClosed, acceptingOrders } = cur;
    Object.assign(cur, p.market, {
      takerDelay: p.takerDelay,
      closed: wasClosed || p.market.closed,
      acceptingOrders: wasClosed ? false : acceptingOrders,
    });
    if (JSON.stringify(encodeBig(cur)) !== before) touch(cur);
    return cur;
  };

  const retain = (c: SimExchangeCore, params: readonly PaperMarketParams[]) => {
    wallets.op("market_params", () => {
      for (const p of params) {
        const m = applyParams(c, p);
        retained.set(m.conditionId.toLowerCase(), m);
      }
    });
    for (const p of params) {
      const t = p.market.tokens[0]?.tokenId;
      if (t) void c.book(t).catch(() => {});
    }
  };

  /* ------------------------------------------------------------ the exchange */

  const heartbeatAt = new Map<string, number>();
  let rejectedKeys = 0;
  let restoredAt = 0;
  const accountsApi = { ref: null as PaperAccounts | null };

  const exchange = await startSimExchange({
    wallets,
    marketData: md.factory,
    isolate: true,
    exchange: PAPER_CONTRACTS,
    mineMs: o.mineMs,
    confirmMs: o.confirmMs,
    heartbeatWindowMs: o.heartbeatWindowMs,
    rateLimits: o.rateLimits,
    verifySignatures: o.verifySignatures,
    now: o.now,
    random: o.random,
    host: o.host ?? "127.0.0.1",
    port: o.port ?? 0,
    maxBodyBytes: 1 << 20,
    concurrentBatch: true,
    // Only the CLOB surface the engine uses plus the user channel: redeem goes through the host RPC.
    simRoutes: false,
    takerGuard: (m, tokenId) => {
      if (md.isStale(tokenId)) return "market data unavailable";
      if (isUpDown(m) && m.endDate !== null && clock.now() >= m.endDate) return "the market is closed";
      return null;
    },
    around: (r, run) => latency.around(r, run, () => queue.drain()),
    userEventGate: queue.gate,
    onHeartbeat: (key) => {
      const t = now();
      const last = heartbeatAt.get(key.wallet) ?? 0;
      if (t - last < HEARTBEAT_WRITE_MS) return;
      heartbeatAt.set(key.wallet, t);
      queue.extra((s) => s.heartbeat(key.wallet, t));
    },
    beforeListen: (c, srv) => {
      core = c;
      c.restore(loaded.snapshot);
      const acc = new PaperAccounts({
        core: c,
        serializer,
        queue,
        accounts,
        closed,
        lookupOp: (id) => ledgerByOp(o.sql, id),
        accountExists: (id) => accountExists(o.sql, id),
        now,
      });
      accountsApi.ref = acc;
      for (const k of o.keys ?? []) {
        try {
          acc.registerKey(k);
        } catch (err) {
          rejectedKeys++;
          log("warn", "paper key not loaded", { accountId: k.accountId, wallet: k.wallet, err: String(err) });
        }
      }
      // Dead-man across a restart: a wallet that heartbeated within the cutoff before the crash keeps its live
      // orders, and its switch runs on from that heartbeat — no heartbeat for `deadManMs` after it cancels them.
      for (const [address, at] of loaded.heartbeats) {
        for (const k of wallets.keysOf(address as Address)) srv.seedHeartbeat(k.apiKey, at, o.deadManMs ?? DEAD_MAN_MS);
      }
      if (o.markets?.length) retain(c, o.markets);
      restoredAt = Date.now();
    },
  });
  const c = exchange.core;
  const acc = accountsApi.ref!;
  const port = Number(new URL(exchange.clobUrl).port);

  /* ------------------------------------------------------------ pollers */

  function* active(): Generator<SimMarket> {
    yield* retained.values();
    for (const x of c.orders.values()) if (x.status === "LIVE" || x.status === "DELAYED") yield x.market;
    for (const w of wallets.all()) {
      if (closed.has(w.address.toLowerCase())) continue;
      for (const p of w.positions.values()) {
        if (p.size <= 0n) continue;
        const m = c.marketOfToken(p.tokenId);
        if (m) yield m;
      }
    }
  }

  const refresh = up.markets
    ? new MarketRefresh({
        budget,
        fetch: (ids) => up.markets!(ids),
        active,
        now,
        log,
        ...o.refresh,
        apply: (m, s) => {
          wallets.op("market_state", () => {
            if (s.closed) m.closed = true;
            m.acceptingOrders = s.acceptingOrders && !m.closed;
            touch(m);
            if (m.closed) {
              const n = cancelMarketOrders(c, m.conditionId);
              log("info", "paper market closed", { conditionId: m.conditionId, cancelled: n });
            }
          });
        },
      })
    : null;
  const resolver = up.resolutions
    ? new Resolver({
        core: c,
        budget,
        fetch: (ids) => up.resolutions!(ids),
        active,
        now,
        log,
        intervalMs: o.resolverMs,
      })
    : null;
  refresh?.start();
  resolver?.start();

  const syncClock = up.syncClock
    ? () =>
        void budget
          .take(1)
          .then(() => up.syncClock!(clock))
          .catch((err: unknown) => log("warn", "paper clock sync failed", { err: String(err) }))
    : null;
  syncClock?.();
  const clockTimer = syncClock ? setInterval(syncClock, 60_000) : null;
  clockTimer?.unref();

  /*
   * Market data of released markets. The host forwards a condition id here once no bot retains it (ref count 0).
   * Its subscription ends only when the market has no LIVE / DELAYED paper order left — a resting or delayed order
   * needs the book and the prints to fill, so until the last one closes (fill, cancel, dead-man, market close or
   * resolution) the id waits in `releasing` and is re-checked every `releaseSweepMs`. A retain in between keeps
   * the subscription. Positions do not hold it: the resolver poll still finds the resolution of a held market.
   */
  const releasing = new Set<string>();
  // The restore subscribed every market with an open order. One that no bot retains now ends the same way.
  for (const m of loaded.snapshot.markets) {
    const id = m.conditionId.toLowerCase();
    if (!retained.has(id) && m.tokens.some((t) => c.isSubscribed(t.tokenId))) releasing.add(id);
  }
  const sweepReleases = () => {
    for (const id of releasing) {
      if (retained.has(id) || !c.marketById(id) || c.unsubscribeMarket(id)) releasing.delete(id);
    }
  };
  const releaseTimer = setInterval(sweepReleases, o.releaseSweepMs ?? 1_000);
  releaseTimer.unref();

  const pruneMarkets = async (olderThanMs?: number): Promise<number> => {
    const ids = await pruneCandidates(o.sql, olderThanMs);
    if (ids.length === 0) return 0;
    queue.extra((s) => s.pruneMarkets(ids, olderThanMs ?? 7 * DAY));
    await queue.drain();
    log("info", "paper market rows pruned", { candidates: ids.length });
    return ids.length;
  };

  /** Drops the oldest finished orders and trades from memory; their rows stay in Postgres until `retention`. */
  const trim = () => {
    const done = (x: { status: string }) => x.status !== "LIVE" && x.status !== "DELAYED";
    let extra = -keep.closedOrders;
    for (const x of c.orders.values()) if (done(x)) extra++;
    for (const [id, x] of c.orders) {
      if (extra <= 0) break;
      if (done(x)) {
        c.orders.delete(id);
        extra--;
      }
    }
    const settled = (x: { status: string }) => x.status === "CONFIRMED" || x.status === "FAILED";
    let over = c.trades.filter(settled).length - keep.settledTrades;
    if (over <= 0) return;
    let n = 0;
    for (const x of c.trades) {
      if (over > 0 && settled(x)) over--;
      else c.trades[n++] = x;
    }
    c.trades.length = n;
  };
  const trimTimer = setInterval(trim, o.trimMs ?? 60_000);
  trimTimer.unref();

  const prune = async () => {
    try {
      const r = await retention(o.sql, epoch);
      if (r.orders || r.trades) log("info", "paper retention", r);
      // After the order / trade retention, which is what frees most market rows.
      await pruneMarkets();
    } catch (err) {
      log("warn", "paper retention failed", { err: String(err) });
    }
  };
  const retentionTimer = setInterval(() => void prune(), o.retentionMs ?? 3_600_000);
  retentionTimer.unref();

  let stopped = false;
  return {
    epoch,
    exchange,
    core: c,
    wallets,
    queue,
    accounts: acc,
    latency,
    clock,
    port,
    restoredAt,
    loaded: {
      wallets: loaded.snapshot.wallets.wallets.length,
      orders: loaded.snapshot.orders.length,
      trades: loaded.snapshot.trades.length,
      deadMan: loaded.deadMan,
      skipped: loaded.skipped,
      rejectedKeys,
    },
    retain: (params) => {
      for (const p of params) releasing.delete(p.market.conditionId.toLowerCase());
      retain(c, params);
    },
    release: (ids) => {
      for (const id of ids) {
        const k = id.toLowerCase();
        retained.delete(k);
        releasing.add(k);
      }
      sweepReleases();
    },
    releasing,
    marketParams: (params) =>
      wallets.op("market_params", () => {
        for (const p of params) if (c.marketById(p.market.conditionId)) applyParams(c, p);
      }),
    rttCalibration: (x) => latency.setCalibration(x),
    refreshMarkets: () => refresh?.runOnce() ?? Promise.resolve(),
    resolveMarkets: () => resolver?.runOnce() ?? Promise.resolve(0),
    pruneMarkets,
    stats: () => {
      let open = 0;
      for (const x of c.orders.values()) if (x.status === "LIVE" || x.status === "DELAYED") open++;
      return {
        lagSeconds: latency.lag / 1000,
        latePrints: c.latePrints,
        queueDepth: queue.depth,
        writtenSeq: queue.writtenSeq,
        wallets: wallets.all().length - closed.size,
        openOrders: open,
      };
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      refresh?.stop();
      resolver?.stop();
      if (clockTimer) clearInterval(clockTimer);
      clearInterval(retentionTimer);
      clearInterval(trimTimer);
      clearInterval(releaseTimer);
      budget.stop();
      await exchange.close();
      await queue.drain().catch(() => {});
      queue.stop();
    },
  };
}
