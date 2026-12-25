import type { BotRisk } from "@astra/shared";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { computeLiveMetrics } from "../engine/accounting/metrics.js";
import { BotCommands } from "../engine/bots/commands.js";
import { TradingCore, type CoreDeps } from "../engine/bots/core.js";
import { MarketLifecycle } from "../engine/bots/lifecycle.js";
import { Scheduler, type Clock } from "../engine/core/clock.js";
import { PolymarketDataHub } from "../engine/marketdata/hub.js";
import { ReferenceFeedHub } from "../engine/marketdata/feeds.js";
import { CATALOG_REFRESH_MS, DEFAULT_ITODE_MS, PolymarketCatalog } from "../engine/markets/catalog.js";
import type { BotAccounting, BotLiveMetrics } from "../engine/model.js";
import type { AccountRateLimiter, PersistRecord } from "../engine/ports.js";
import { paperParamsOf } from "../engine/trading.js";
import { PAPER_CONTRACTS } from "../venues/paper/domain.js";
import { isUpDown } from "../venues/paper/runtime.js";
import { GammaClient } from "../venues/polymarket/gamma.js";
import { parseUserOrder, parseUserTrade } from "../venues/polymarket/user-ws.js";
import { SimExchangeCore } from "../venues/sim/exchange/core.js";
import type { ReplayRecord } from "../venues/sim/replay/records.js";
import { RecordCursor, type RecordInput } from "./cursor.js";
import { SimWallets } from "../venues/sim/wallets.js";
import type { AccountCredentials, AccountHandle, VenueMarket } from "../venues/types.js";
import { gammaTransport, GammaStore, tapeResolutions } from "./gamma-transport.js";
import { MarketTape, ReplayMarketWs, tapeMarketData } from "./market-tape.js";
import { ReplayBinance, ReplayPolybolt } from "./replay-feeds.js";
import { SimPool } from "./sim-pool.js";

/**
 * Backtest host (DEC-049): the production trading stack — `TradingCore`, `PolymarketCatalog`,
 * `PolymarketDataHub`, `ReferenceFeedHub`, `MarketLifecycle`, the strategy registry — over the paper venue's
 * matching model (`SimExchangeCore`, isolated, paper EIP-712 domain) in virtual time, fed by replay
 * records. Nothing listens and nothing is written: the persister captures its records in memory, the report
 * reads them.
 *
 * The driver owns the clock. Each step jumps to the earliest of the next record, the next scheduler timer and
 * the next whole second; runs the due timers; on a whole second ticks the exchange (holds, settlement) and the
 * feeds' staleness; dispatches the records of that instant; then lets every microtask (and the hub's
 * `setImmediate` flush) settle before time moves on — the engine reacts to a frame at the frame's time.
 */

export interface BacktestInput {
  /** Sorted by `t` (ties keep their order). */
  records: RecordInput;
  strategyId: string;
  /** Default: the manifest's version. */
  version?: string;
  /** In the manifest's API form (decimal strings / numbers), as `bot.create` takes them. */
  params: Record<string, unknown>;
  risk?: BotRisk;
  /** Market selection (series ids for the Up/Down strategies). */
  marketIds: string[];
  /** Bot budget, USD decimal string. */
  budget: string;
  /** Virtual start (default: the first record). */
  startMs?: number;
  /** Virtual end (default: the last record + 60 s, so the last window can resolve). */
  endMs?: number;
  /** The bot is created this long after the start (Gamma listings and books arrive first; default 5 s). */
  warmupMs?: number;
  /**
   * Records are delivered in batches at the end of each `stepMs` step of the grid (default 100; 0: each at its own
   * time): the engine sees a frame up to a step late, never early. A loop turn per distinct record time would cost
   * about half the run in event-loop overhead.
   */
  stepMs?: number;
  /** `D_itode`, ms (default `DEFAULT_ITODE_MS`). */
  itodeMs?: number;
  /**
   * Time from the engine sending a request to the exchange receiving it, ms. Default 0, which flatters a strategy that
   * races for a price: set it to half the round trip you measure to the venue, plus its processing time.
   */
  latencyMs?: number;
  /** Progress callback about once per virtual hour. */
  onProgress?: (virtualMs: number, fraction: number) => void;
  /** Report every bot log (default: WARN / ERROR only). */
  allLogs?: boolean;
}

export interface BacktestTrade {
  ts: number;
  marketId: string;
  outcome: string;
  kind: string;
  side: string;
  role: string | null;
  price: bigint;
  shares: bigint;
  amount: bigint;
  fee: bigint;
  realizedPnl: bigint | null;
}

export interface BacktestLog {
  ts: number;
  level: string;
  category: string;
  message: string;
}

export interface BacktestRun {
  botId: string | null;
  /** Why the bot was not created / stopped, when it was. */
  error: string | null;
  status: string | null;
  acct: BotAccounting | null;
  live: BotLiveMetrics | null;
  trades: BacktestTrade[];
  /** Equity points (5 s) as `[ts, equity micros]`. */
  equity: [number, bigint][];
  /** WARN / ERROR bot logs (every one with `allLogs`). */
  logs: BacktestLog[];
  stats: { records: number; startMs: number; endMs: number; wallMs: number; ordersSent: number };
}

export const DEFAULT_RISK: BotRisk = {
  stopLoss: null,
  maxOrderUsd: "1000000",
  maxOpenPositions: 1000,
  maxExposurePerMarket: { type: "percent", value: "100" },
};

const ACCOUNT_ID = "00000000-0000-4000-8000-00000000acc1";
const PAPER_SYNC_MS = 2_000;
const TICK_MS = 1_000;
const HOUR_MS = 3_600_000;

class PassLimiter implements AccountRateLimiter {
  request(r: { run(): void }) {
    r.run();
  }
  tryAcquire() {
    return true;
  }
  observe() {}
  retryAfter() {}
  removeBot() {}
  queued() {
    return 0;
  }
  stop() {}
}

/** Lets every pending microtask run, then the `setImmediate`s queued before this call. */
const settle = () => new Promise<void>((r) => setImmediate(r));

const num = (v: unknown): bigint => (typeof v === "bigint" ? v : BigInt((v as number | string | null) ?? 0));

export async function runBacktest(input: BacktestInput): Promise<BacktestRun> {
  const wall0 = performance.now();
  const records = new RecordCursor(input.records);
  const first = await records.peek();
  const startMs = input.startMs ?? (first === Infinity ? 0 : first);
  let endMs = input.endMs ?? Infinity;

  /* ------------------------------------------------------------ clock */

  let t = startMs;
  let ns = 0n;
  const clock: Clock = { now: () => t, mono: () => BigInt(t) * 1_000_000n + ++ns };
  const errors: string[] = [];
  const scheduler = new Scheduler(clock, (err) => errors.push(String(err)));
  const warnings: string[] = [];
  const log = {
    info: () => {},
    warn: (o: unknown, msg?: string) => void warnings.push(`${msg ?? ""} ${JSON.stringify(o)}`),
    error: (o: unknown, msg?: string) => void errors.push(`${msg ?? ""} ${JSON.stringify(o)}`),
  } as unknown as CoreDeps["log"];

  /* ------------------------------------------------------------ venue side */

  const tape = new MarketTape(clock.now);
  const wallets = new SimWallets(0n, { autoCreate: false });
  // Late-bound: the exchange is built before the engine (it takes every tape frame first).
  // eslint-disable-next-line prefer-const
  let core!: TradingCore;
  // eslint-disable-next-line prefer-const
  let catalog!: PolymarketCatalog;
  const sim = new SimExchangeCore({
    wallets,
    marketData: tapeMarketData(tape),
    lookupMarket: async (tokenId) => {
      const m = catalog.byToken(tokenId);
      if (!m) return null;
      const p = paperParamsOf(m);
      return { ...p.market, takerDelay: p.takerDelay } as VenueMarket;
    },
    isolate: true,
    exchange: PAPER_CONTRACTS,
    verifySignatures: false,
    now: clock.now,
    timers: { set: (fn, ms) => scheduler.after(ms, fn), clear: (h) => scheduler.cancel(h as never) },
    takerGuard: (m, tokenId) =>
      !tape.hasBook(tokenId)
        ? "market data unavailable"
        : isUpDown(m) && m.endDate !== null && t >= m.endDate
          ? "the market is closed"
          : null,
    events: {
      onUserEvent: (_owner, _market, msg) =>
        queueMicrotask(() => {
          const kind = String(msg.event_type ?? "").toLowerCase();
          try {
            if (kind === "order") core.router.onOrder(ACCOUNT_ID, parseUserOrder(msg));
            else if (kind === "trade") core.router.onTrade(ACCOUNT_ID, parseUserTrade(msg));
          } catch (err) {
            errors.push(`user event ${kind}: ${String(err)}`);
          }
        }),
    },
  });
  const pool = new SimPool(sim, wallets, clock.now, {
    ms: input.latencyMs ?? 0,
    after: (ms, fn) => void scheduler.after(ms, fn),
  });

  /* ------------------------------------------------------------ engine side */

  const persisted: PersistRecord[] = [];
  const gamma = new GammaStore();
  const gammaClient = new GammaClient(gammaTransport(gamma));
  catalog = new PolymarketCatalog({
    gamma: gammaClient,
    clob: {
      // The catalog asks while it installs a market, before it knows it: the market comes from Gamma, not from it.
      clobMarket: async (conditionId) => {
        let m: VenueMarket | undefined;
        for await (const x of gammaClient.markets({ conditionIds: [conditionId], limit: 1 })) m = x;
        if (!m) throw new Error(`unknown market ${conditionId}`);
        const tok = m.tokens[0].tokenId;
        const snap = tape.snapshot(tok);
        return {
          conditionId: m.conditionId,
          negRisk: false,
          tickSize: snap?.tickSize ?? catalog.get(conditionId)?.tick ?? m.tickSize,
          minOrderSize: snap?.minOrderSize ?? m.minOrderSize,
          tokenIds: m.tokens.map((x) => x.tokenId),
          feeRate: 70_000n,
          feeExponent: 1,
          takerDelay: { kind: "itode" },
        };
      },
    },
    resolutions: tapeResolutions(tape.resolved, (id) => catalog.get(id)),
    enqueue: (rec) => void persisted.push(rec as PersistRecord),
    clock,
    itodeMs: () => input.itodeMs ?? DEFAULT_ITODE_MS,
  });
  const hub = new PolymarketDataHub({
    url: "replay",
    clob: {
      book: async (id) => {
        const s = tape.snapshot(id);
        if (!s) throw new Error(`no book for ${id}`);
        return s;
      },
    },
    clock,
    lingerMs: 0,
    marketOf: (id) => catalog.byToken(id),
    onTickSize: (tk, m, tick) => catalog.applyTickSize(tk, m, tick),
    onMarketResolved: (m, w, ts) => catalog.applyResolved(m, w, ts),
    createWs: ReplayMarketWs.factory(tape),
  });
  let polybolt!: ReplayPolybolt;
  let binance!: ReplayBinance;
  const feeds = new ReferenceFeedHub({
    polybolt: { url: "replay", credentials: { apiKey: "sim", secret: "c2lt", passphrase: "sim" } },
    binance: {},
    clock,
    createPolybolt: (o) => (polybolt = new ReplayPolybolt(o, clock.now)),
    createBinance: (o) => (binance = new ReplayBinance(o, clock.now)),
  });

  let ids = 0;
  const paperSigs = new Map<string, string>();
  const syncMarkets = () => syncPaper(core, catalog, sim, paperSigs);
  core = new TradingCore({
    scheduler,
    now: clock.now,
    mono: clock.mono,
    newId: () => `00000000-0000-4000-8000-${(++ids).toString(16).padStart(12, "0")}`,
    persist: {
      enqueue: (rec) => void persisted.push(rec),
      waitGroup: async () => "committed",
      criticalBacklog: () => 0,
      flush: async () => {},
      close: async () => {},
    },
    sink: { publish: async () => ({}) } as unknown as CoreDeps["sink"],
    live: null,
    hub,
    feeds,
    catalog,
    pool,
    venue: { order: async () => null },
    createLimiter: () => new PassLimiter() as unknown as AccountRateLimiter,
    notify: async () => {},
    location: () => "allowed",
    timezone: () => "UTC",
    log,
    marketsBound: () => syncMarkets(),
  });

  /* ------------------------------------------------------------ the paper account */

  const cash = 10n ** 15n;
  const privateKey = generatePrivateKey();
  const address = privateKeyToAccount(privateKey).address;
  const creds = { apiKey: "00000000-0000-4000-8000-0000000a91e7", secret: "YmFja3Rlc3Q=", passphrase: "backtest" };
  wallets.create(address, cash);
  wallets.registerKey(creds, address, address);
  core.seedAccount({ id: ACCOUNT_ID, status: "connected", statusMessage: null, realCash: cash, kind: "paper" });
  const handle: AccountHandle = {
    accountId: ACCOUNT_ID,
    walletAddress: address,
    signerAddress: address,
    apiKey: creds.apiKey,
  };
  const accountCreds: AccountCredentials = {
    privateKey,
    walletAddress: address,
    signerAddress: address,
    relayerApiKey: "",
    clobCreds: creds,
  };
  core.opened(ACCOUNT_ID, handle, accountCreds, { kind: "paper", origin: "backtest" });

  const lifecycle = new MarketLifecycle({ core, catalog, hub, scheduler, log });
  lifecycle.setAccounts({
    isOpen: () => true,
    redeemable: async (_id, cids) => new Set(cids.filter((c) => wallets.resolution(c) !== undefined)),
    redeem: async (_id, markets) => {
      let payout = 0n;
      for (const m of markets) payout += sim.redeem(address, m.conditionId as `0x${string}`);
      return { txHash: null, payout };
    },
    redeemWait: async () => ({ txHash: null, payout: null }),
    tokenBalances: async (_id, tokenIds) => new Map(tokenIds.map((tk) => [tk, wallets.shares(address, tk)])),
    cash: async () => wallets.balance(address),
  });

  hub.start();
  feeds.start();
  core.start();
  lifecycle.start();

  /* ------------------------------------------------------------ the driver */

  const dispatch = (r: ReplayRecord) => {
    switch (r.source) {
      case "market":
        tape.dispatch(r.msg);
        return;
      case "polybolt":
        polybolt.dispatch(r.msg);
        return;
      case "binance":
        binance.dispatch(r.msg);
        return;
      case "gamma":
        gamma.apply(r.msg);
        return;
    }
  };

  await records.takeUntil(startMs, dispatch, true);
  await settle();

  const createAt = startMs + (input.warmupMs ?? 5_000);
  let created: Promise<{ botId: string }> | null = null;
  let createError: string | null = null;
  const step = input.stepMs ?? 100;
  let nextTick = Math.floor(startMs / TICK_MS) * TICK_MS + TICK_MS;
  let nextRefresh = startMs + CATALOG_REFRESH_MS;
  let nextSync = startMs + PAPER_SYNC_MS;
  let nextProgress = startMs + HOUR_MS;
  const span = () => (Number.isFinite(endMs) ? Math.max(1, endMs - startMs) : Infinity);

  for (;;) {
    const due = scheduler.nextDue() ?? Infinity;
    const rec = await records.peek();
    if (rec === Infinity && endMs === Infinity) endMs = (records.lastT ?? t) + 60_000;
    const recAt = step > 0 && rec !== Infinity ? Math.ceil(rec / step) * step : rec;
    const next = Math.min(recAt, due, nextTick, created ? Infinity : createAt);
    if (next > endMs) break;
    if (next > t) t = next;
    scheduler.runDue();
    if (t >= nextTick) {
      nextTick += TICK_MS;
      sim.tick();
      polybolt.check();
      binance.check();
      if (t >= nextSync) {
        nextSync += PAPER_SYNC_MS;
        syncMarkets();
      }
      if (t >= nextRefresh) {
        nextRefresh += CATALOG_REFRESH_MS;
        void catalog.refresh().catch((err: unknown) => warnings.push(`catalog refresh: ${String(err)}`));
      }
      if (t >= nextProgress) {
        nextProgress += HOUR_MS;
        input.onProgress?.(t, (t - startMs) / span());
      }
    }
    await records.takeUntil(t, dispatch);
    if (!created && t >= createAt) {
      created = new BotCommands(core)
        .create({
          id: "00000000-0000-4000-8000-0000000c0de1",
          type: "bot.create",
          payload: {
            input: {
              name: "backtest",
              accountId: ACCOUNT_ID,
              initialBudget: input.budget,
              strategyId: input.strategyId,
              marketIds: input.marketIds,
              params: input.params,
              risk: input.risk ?? DEFAULT_RISK,
            },
            start: true,
          },
        } as never)
        .then((r) => r as { botId: string });
      created.catch((err: unknown) => {
        createError = err instanceof Error ? err.message : String(err);
      });
    }
    await settle();
  }
  t = endMs;
  scheduler.runDue();
  await settle();

  /* ------------------------------------------------------------ report */

  let botId: string | null = null;
  try {
    botId = created ? (await created).botId : null;
  } catch {
    // createError holds it.
  }
  const rt = botId ? core.bots.get(botId) : undefined;
  const st = rt?.state;
  const live = st ? computeLiveMetrics(st.acct, st.positions.values(), (tk) => hub.mark(tk)) : null;

  // A trade row is upserted again on each settlement step (MATCHED → MINED → CONFIRMED): the last one wins.
  const tradeRows = new Map<string, BacktestTrade>();
  const equity: [number, bigint][] = [];
  const logs: BacktestLog[] = [];
  for (const rec of persisted) {
    if (rec.kind === "trade" && rec.row.botId === botId) {
      const r = rec.row;
      tradeRows.set(String(r.id), {
        ts: Number(r.ts),
        marketId: String(r.marketId),
        outcome: String(r.outcome),
        kind: String(r.kind),
        side: String(r.side),
        role: (r.liquidityRole as string | null) ?? null,
        price: num(r.priceMicros),
        shares: num(r.sharesMicros),
        amount: num(r.amountMicros),
        fee: num(r.feeMicros),
        realizedPnl:
          r.realizedPnlMicros === null || r.realizedPnlMicros === undefined ? null : num(r.realizedPnlMicros),
      });
    } else if (rec.kind === "equity" && rec.row.botId === botId) {
      equity.push([Number(rec.row.ts), num(rec.row.equityMicros ?? rec.row.equity)]);
    } else if (
      rec.kind === "log" &&
      rec.row.botId === botId &&
      (input.allLogs || rec.row.level === "WARN" || rec.row.level === "ERROR")
    ) {
      logs.push({
        ts: Number(rec.row.ts),
        level: String(rec.row.level),
        category: String(rec.row.category),
        message: String(rec.row.message),
      });
    }
  }
  const trades = [...tradeRows.values()];
  for (const e of errors) logs.push({ ts: t, level: "ERROR", category: "HOST", message: e });

  lifecycle.stop();
  core.stop();
  scheduler.stop();
  await Promise.allSettled([hub.stop(), feeds.stop(), sim.close(), pool.close()]);

  return {
    botId,
    error: createError,
    status: st ? st.status : null,
    acct: st ? { ...st.acct } : null,
    live,
    trades,
    equity,
    logs,
    stats: {
      records: records.count,
      startMs,
      endMs,
      wallMs: Math.round(performance.now() - wall0),
      ordersSent: pool.sent,
    },
  };
}

/* ---------------------------------------------------------------- paper market parameters */

/**
 * The stack's `syncPaperMarkets` + the paper runtime's `retain` / `marketParams`, in-process: the exchange holds
 * the catalog's parameters of every market a bot trades or holds; the venue keeps its own closed state.
 */
function syncPaper(
  core: TradingCore,
  catalog: PolymarketCatalog,
  sim: SimExchangeCore,
  sigs: Map<string, string>,
): void {
  const want = new Set<string>();
  for (const rt of core.bots.values()) {
    for (const o of rt.state.orders.values()) want.add(o.marketId);
    for (const p of rt.state.positions.values()) want.add(p.marketId);
    if (!rt.state.archived && rt.state.status === "running") for (const id of rt.marketIds) want.add(id);
  }
  for (const id of want) {
    const m = catalog.get(id);
    if (!m) continue;
    const p = paperParamsOf(m);
    const sig = JSON.stringify(
      [p.market.tickSize, p.market.minOrderSize, p.market.acceptingOrders, p.market.closed, p.takerDelay],
      (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v),
    );
    if (sigs.get(id) === sig) continue;
    sigs.set(id, sig);
    const cur = sim.marketById(p.market.conditionId);
    if (!cur) sim.addMarket({ ...p.market, takerDelay: p.takerDelay } as VenueMarket);
    else {
      const { closed: wasClosed, acceptingOrders } = cur;
      Object.assign(cur, p.market, {
        takerDelay: p.takerDelay,
        closed: wasClosed || p.market.closed,
        acceptingOrders: wasClosed ? false : acceptingOrders,
      });
    }
    const tok = p.market.tokens[0]?.tokenId;
    if (tok) void sim.book(tok).catch(() => {});
  }
}
