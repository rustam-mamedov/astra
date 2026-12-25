/**
 * TradingCore: the engine-thread owner of every bot. It wires the market data, the
 * reference feeds and the accounts to the bot runtimes and the order router, keeps the live accounting side
 * (equity points, drawdown, day base, stop-loss, `real_cash_effective`), and runs the status procedures (start /
 * resume, pause, stop & close, error, close position) that the bot commands (`commands.ts`) call.
 *
 * - Market events reach the running bots of a token synchronously (`tokenBots`); every token a bot trades or holds
 *   is retained in the hub, so marks and books exist for metrics, stop-loss and closing SELLs.
 * - Status procedures apply in memory first (halted, cancels) and then enqueue their writes; the command layer waits
 *   for the persist group of the command (`group`): briefly when it reduces risk, until the commit when it adds risk.
 * - `real_cash_effective` = venue cash − Σ BUY + Σ SELL of the fills it does not contain yet (DEC-027), from the router's
 *   settlement hook.
 */
import {
  ApiError,
  ONE,
  type AccountKind,
  TRADABLE_ACCOUNT_STATUSES,
  describeSchedule,
  getActionAvailability,
  max,
  price as asPrice,
  refPrice,
  scheduleStateAt,
  shares as asShares,
  toDec,
  type Account,
  type Bot,
  type BotAction,
  type BotLogEvent,
  type LogCategory,
  type LogLevel,
  type Market,
  type StatusReason,
  type StrategyManifest,
  plural,
} from "@astra/shared";
import type { Logger } from "pino";
import type { AccountCash, LiveSnapshotWriter } from "../../bus/live.js";
import { isoMs, startOfLocalDay } from "../../common/time.js";
import { STRATEGIES, STRATEGY_VERSION_MISSING, getStrategyVersion } from "../../strategies/registry.js";
import type { AccountCredentials, AccountHandle } from "../../venues/types.js";
import type { RttOp } from "../../venues/paper/types.js";
import { simSigningKey } from "../../venues/sim/accounts.js";
import type { LatencySink } from "../latency.js";
import type { EngineMetrics } from "../metrics.js";
import type { AccountTradingListener, AccountTradingState } from "../accounts/account-service.js";
import { applyLedger, type LedgerType } from "../accounting/ledger.js";
import { checkInvariant, computeLiveMetrics, updateDrawdown } from "../accounting/metrics.js";
import { isStopLossHit } from "../accounting/stop-loss.js";
import type { Scheduler, TimerHandle } from "../core/clock.js";
import type { PaperLane } from "../core/paper-lane.js";
import type { LocationState } from "../location-check.js";
import type { AccountRuntime, BotLiveMetrics, BotState, EngineOrder, MarketRuntime, PositionState } from "../model.js";
import type { NotificationInput } from "../notifier.js";
import type {
  AccountRateLimiter,
  BookListener,
  ExecutionPool,
  FeedHub,
  FeedListener,
  FeedValue,
  GroupOutcome,
  MarketCatalog,
  MarketDataHub,
  PersistRecord,
  PersistWriter,
} from "../ports.js";
import type { CloseAction, GateEnv } from "../risk/gate.js";
import { SHARE_STEP } from "../risk/normalize.js";
import { freeShares, isFinalStatus } from "../risk/reserves.js";
import { safeParseStrategyParams } from "../strategy-sdk/params.js";
import type {
  BookView,
  FeedEvent,
  FeedView,
  MarketTradeEvent,
  OrderIntent,
  StrategyDefinition,
  StrategyInstance,
} from "../strategy-sdk/types.js";
import {
  botDto,
  botSet,
  equityDto,
  equityRow,
  ledgerDto,
  ledgerRow,
  logDto,
  logRow,
  metricsDto,
  orderDto,
  positionDto,
  type BotCounts,
  type LedgerRecord,
  type LogRecord,
  type TradeRecord,
} from "./dto.js";
import { fmtSignedUsd, fmtUsd, scheduleTimeText } from "./format.js";
import { DEFAULT_ROUTER_CONFIG, OrderRouter, type OrderQuery, type RouterConfig, type RouterHost } from "./orders.js";
import { UiPublisher, type UiEventSink, type UiSource } from "./publisher.js";
import { BotRuntime, type RuntimeHost } from "./runtime.js";

/** Interval of the equity points of an active bot. */
export const EQUITY_INTERVAL_MS = 5_000;
/** Closing SELL: worst price `best_bid − 5 ticks`, never below one tick. */
export const CLOSE_SLIPPAGE_TICKS = 5n;
export const CLOSE_MAX_ATTEMPTS = 5;
export const CLOSE_RETRY_MS = 1_000;
/** How long a closing FAK may take to reach its final status with every matched share booked. */
export const CLOSE_ORDER_TIMEOUT_MS = 15_000;
/** Stop & close waits this long for the cancels of the bot's open orders. */
export const STOP_CANCEL_WAIT_MS = 10_000;
export const POLL_MS = 100;
/** Critical persister backlog above which the gate refuses BUYs. */
export const PERSIST_BACKLOG_LIMIT = 100_000;
/** An account sync is asked for at most this often after fills (the balance moved). */
export const SYNC_DEBOUNCE_MS = 2_000;
/** A slow-callback WARN per bot at most this often. */
export const SLOW_WARN_INTERVAL_MS = 60_000;
/** Unsettled fills loaded at start-up count this long unless a settlement arrives. */
export const SEEDED_UNSETTLED_TTL_MS = 600_000;

/** Commands that add risk wait this long for their write. */
export const RISK_INCREASING_WAIT_MS = 5_000;
/** Risk-reducing commands answer after the commit, but within this long. */
export const RISK_REDUCING_WAIT_MS = 2_000;
/** Money commands wait this long; a later commit / dead letter still settles them. */
export const MONEY_WAIT_MS = 5_000;

type WritableStrategy = StrategyDefinition<Record<string, unknown>>;

export interface CoreDeps {
  scheduler: Scheduler;
  now(): number;
  mono(): bigint;
  newId(): string;
  persist: PersistWriter;
  sink: UiEventSink;
  live: LiveSnapshotWriter | null;
  hub: MarketDataHub;
  feeds: FeedHub;
  catalog: MarketCatalog;
  pool: ExecutionPool;
  venue: OrderQuery;
  createLimiter(accountId: string): AccountRateLimiter;
  /** Fire-and-forget: the core never waits for a notification. */
  notify(n: NotificationInput): Promise<unknown>;
  /** May this host trade on the live venue; always `allowed` in sim mode. */
  location(): LocationState;
  /** `settings.timezone` (the local day of `pnl_today`). */
  timezone(): string;
  log: Pick<Logger, "info" | "warn" | "error">;
  routerConfig?: RouterConfig;
  /** Asks the account service for a sync (the balance moved after fills). */
  requestSync?(accountId: string): void;
  /** Latency segments of the order path (default in the stack: `PromLatency`). */
  latency?: LatencySink;
  /** Counters: orders, rate-limit wait, invariant violations. */
  metrics?: EngineMetrics;
  /** `astra_venue_rtt_seconds` (the stack's `VenueRtt`). */
  venueRtt?(venue: AccountKind, op: RttOp, ns: bigint): void;
  /** Paper bots' and paper accounts' work on the engine thread yields to live work (absent: none does). */
  paperLane?: PaperLane;
  /**
   * A bot was bound to a market set (start, resume, restore, rollover), before its strategy can
   * place an order there. The stack makes the paper venue `retain` a paper bot's markets at once (the worker
   * does not look markets up).
   */
  marketsBound?(rt: BotRuntime): void;
  /** Strategy lookups (default: the registry). */
  strategy?(id: string, version: string): WritableStrategy | undefined;
  manifest?(id: string): StrategyManifest | undefined;
  /** A new bot may use the strategy (`DEMO_STRATEGIES`; default: every registered one). */
  offered?(id: string): boolean;
}

/** An account as the engine knows it at start-up (`accounts` row, not deleted). */
export interface SeedAccount {
  id: string;
  status: AccountRuntime["status"];
  statusMessage: string | null;
  realCash: bigint;
  /** When the reading of `realCash` started, epoch ms. Default 0: any later reading replaces it. */
  realCashReadAt?: number;
  /** Default `live`. */
  kind?: AccountKind;
}

/**
 * A notification about a paper bot or account (its link points at it) carries the "[Paper]" prefix.
 * `kindOf` answers the mode of a bot / the kind of an account by id.
 */
export function paperNotice(
  n: NotificationInput,
  kindOf: (what: "bots" | "accounts", id: string) => string | undefined,
): NotificationInput {
  const m = /^\/(bots|accounts)\/([^/?#]+)/.exec(n.link ?? "");
  if (!m || n.title.startsWith(PAPER_PREFIX) || kindOf(m[1] as "bots" | "accounts", m[2]!) !== "paper") return n;
  return { ...n, title: `${PAPER_PREFIX}${n.title}` };
}

export const PAPER_PREFIX = "[Paper] ";

/** Where an opened account trades: `origin` is the paper venue's CLOB URL. */
export interface PaperRoute {
  kind: AccountKind;
  origin?: string;
}

/** A fill still `matched` / `mined` at start-up. */
export interface SeedUnsettled {
  id: string;
  accountId: string;
  side: "BUY" | "SELL";
  amount: bigint;
}

export const notFound = (what: string): ApiError => new ApiError("NOT_FOUND", `${what} not found`);
export const notAllowed = (reason: string): ApiError => new ApiError("ACTION_NOT_ALLOWED", reason, { reason });
export const invalid = (message: string): ApiError => new ApiError("VALIDATION", message);

/** Error code of a disabled action, from the reason the UI shows for it. */
export function unavailable(reason: string): ApiError {
  const code = reason.startsWith("Stop-loss")
    ? "STOP_LOSS_BREACHED"
    : reason.startsWith("Waiting for redemption")
      ? "PENDING_REDEMPTION"
      : reason.startsWith("Account is in ")
        ? "ACCOUNT_NOT_TRADABLE"
        : "ACTION_NOT_ALLOWED";
  return new ApiError(code, reason, { reason });
}

export class TradingCore implements Omit<AccountTradingListener, "opened"> {
  readonly bots = new Map<string, BotRuntime>();
  readonly accounts = new Map<string, AccountRuntime>();
  readonly router: OrderRouter;
  readonly ui: UiPublisher;
  killSwitchActive = false;
  /**
   * Resolved positions until their redemption is final (`pending` / `submitted` / `failed`), by position id; the
   * lifecycle (`lifecycle.ts`) owns them. A redeemed one stays `RETAIN_FINAL_MS` for the UI events.
   */
  readonly resolved = new Map<string, PositionState>();
  /** While set, `cancelOrders` collects the bots per account for one batched cancel (kill switch). */
  private cancelBatch: Map<string, { rt: BotRuntime; why: string }[]> | null = null;
  /** Persist group of the command whose synchronous section is running. */
  group: string | undefined;

  /** Venue cash of an account and when that reading started. */
  private readonly realCash = new Map<string, { cash: bigint; readAt: number }>();
  /** Fills the last cash reading may not contain; `confirmedAt` is set once the trade is final. */
  private readonly unsettled = new Map<
    string,
    { accountId: string; delta: bigint; timer: TimerHandle | undefined; confirmedAt?: number }
  >();
  private readonly adjustment = new Map<string, bigint>();
  /** Paper withdrawals in flight, held out of `unallocated`. */
  private readonly withheld = new Map<string, bigint>();
  private readonly limiters = new Map<string, AccountRateLimiter>();
  private readonly accountBots = new Map<string, Set<BotRuntime>>();
  /** Running strategies subscribed to a token's market events. */
  private readonly tokenBots = new Map<string, Set<BotRuntime>>();
  private readonly subscribed = new Map<string, Set<string>>();
  /** Bots with an open position in a token (marks move their metrics / stop-loss). */
  private readonly holders = new Map<string, Set<BotRuntime>>();
  private readonly held = new Map<string, Set<string>>();
  /** Tokens retained in the hub per bot. */
  private readonly retained = new Map<string, Set<string>>();
  private readonly feedBots = new Map<string, Set<BotRuntime>>();
  private readonly envs = new Map<string, GateEnv>();
  private readonly dayBase = new Map<string, bigint | null>();
  private readonly slowWarnAt = new Map<string, number>();
  private readonly invariantBad = new Set<string>();
  private readonly syncTimers = new Map<string, TimerHandle>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly runtimeHost: RuntimeHost;
  private midnight = 0;
  private equityTimer: TimerHandle | undefined;
  private started = false;

  constructor(private readonly d: CoreDeps) {
    const ui = (): UiPublisher => this.ui;
    this.runtimeHost = {
      scheduler: d.scheduler,
      ...(d.paperLane ? { paperLane: d.paperLane } : {}),
      now: d.now,
      mono: d.mono,
      book: (t) => d.hub.book(t),
      feed: (rt, source, symbol) => this.feed(rt, source, symbol),
      place: (rt, intent) => this.router.place(rt, intent),
      cancel: (rt, id) => this.router.cancel(rt, id),
      cancelAll: (rt, tokenId) => this.router.cancelAll(rt, tokenId),
      prepare: (rt, intent) => this.router.prepare(rt, intent),
      submit: (rt, h) => this.router.submit(rt, h),
      log: (botId, level, category, message, context) => this.log(botId, level, category, message, context),
      fail: (rt, message, err) => {
        d.log.error({ botId: rt.id, err: err instanceof Error ? err.stack : String(err) }, "strategy failed");
        this.errorBot(rt, message, "STRATEGY");
      },
      slow: (rt, callback, ns) => this.slow(rt, callback, ns),
      ...(d.latency ? { timed: (rt: BotRuntime, ns: bigint) => this.timed(rt, ns) } : {}),
      afterCallback: (rt) => this.router.flush(rt),
    };
    const routerHost: RouterHost = {
      scheduler: d.scheduler,
      ...(d.paperLane ? { paperLane: d.paperLane } : {}),
      persist: d.persist,
      get ui() {
        return ui();
      },
      pool: d.pool,
      venue: d.venue,
      config: d.routerConfig ?? DEFAULT_ROUTER_CONFIG,
      now: d.now,
      mono: d.mono,
      newId: d.newId,
      limiter: (id) => this.limiters.get(id),
      market: (t) => d.catalog.byToken(t),
      gateEnv: (rt) => this.gateEnv(rt),
      runtime: (id) => this.bots.get(id),
      accountApiKey: (id) => this.accounts.get(id)?.apiKey || undefined,
      accountWallet: (id) => this.accounts.get(id)?.wallet || undefined,
      suspended: (id) => this.accounts.get(id)?.suspended === true,
      accountKind: (id) => this.accounts.get(id)?.kind,
      ...(d.venueRtt
        ? {
            venueRtt: (id: string, op: RttOp, ns: bigint) => d.venueRtt!(this.accounts.get(id)?.kind ?? "live", op, ns),
          }
        : {}),
      warn: (accountId, message, context) => this.d.log.warn({ accountId, ...context }, message),
      log: (botId, level, category, message, context, event) =>
        this.log(botId, level, category, message, context, event),
      afterFill: (rt) => this.afterFill(rt),
      botError: (rt, message) => {
        d.metrics?.invariantViolation("fill");
        this.errorBot(rt, message, "SYSTEM");
      },
      notify: (n) => this.notify(n),
      settlement: (rec) => this.settlement(rec),
      ...(d.latency ? { latency: d.latency } : {}),
      ...(d.metrics ? { metrics: d.metrics } : {}),
    };
    this.router = new OrderRouter(routerHost);
    const source: UiSource = {
      bot: (id) => {
        const rt = this.bots.get(id);
        return rt ? botDto(rt.state, this.metricsOf(rt), d.now()) : undefined;
      },
      metrics: (id) => {
        const rt = this.bots.get(id);
        return rt ? this.metricsOf(rt) : undefined;
      },
      order: (botId, orderId) => {
        const o = this.bots.get(botId)?.state.orders.get(orderId) ?? this.router.order(orderId);
        return o && o.botId === botId ? orderDto(o) : undefined;
      },
      position: (botId, positionId) => {
        const r = this.resolved.get(positionId);
        const p =
          this.openPosition(botId, positionId) ??
          (r?.botId === botId ? r : undefined) ??
          this.router.trades.position(botId, positionId);
        return p ? positionDto(p, p.status === "open" ? d.hub.mark(p.tokenId) : null) : undefined;
      },
      cash: (accountId) => this.cash(accountId),
    };
    const lane = d.paperLane;
    this.ui = new UiPublisher(
      d.sink,
      source,
      d.live,
      d.scheduler,
      d.now,
      (err) => d.log.warn({ err: String(err) }, "ui publish failed"),
      lane
        ? {
            bot: (id) => (this.bots.get(id)?.state.mode === "paper" ? lane : undefined),
            account: (id) => (this.accounts.get(id)?.kind === "paper" ? lane : undefined),
          }
        : undefined,
    );
  }

  /* ================================================================ lifecycle */

  /** Registers a bot loaded at start-up (or created); non-final orders are adopted by the caller. */
  addBot(state: BotState): BotRuntime {
    const rt = new BotRuntime(state, this.runtimeHost);
    this.bots.set(state.id, rt);
    let set = this.accountBots.get(state.accountId);
    if (!set) this.accountBots.set(state.accountId, (set = new Set()));
    set.add(rt);
    return rt;
  }

  /** Removes a bot that was never persisted (a create that dead-lettered). */
  dropBot(rt: BotRuntime): void {
    rt.stopInstance(false);
    this.unsubscribe(rt);
    this.bots.delete(rt.id);
    this.accountBots.get(rt.state.accountId)?.delete(rt);
    this.envs.delete(rt.id);
    this.dayBase.delete(rt.id);
    this.syncTokens(rt, true);
    this.ui.drop(rt.id);
  }

  seedAccount(a: SeedAccount): void {
    this.realCash.set(a.id, { cash: a.realCash, readAt: a.realCashReadAt ?? 0 });
    const acc = this.accountOf(a.id);
    acc.kind = a.kind ?? "live";
    acc.status = a.status;
    acc.error = a.statusMessage;
    this.recomputeCash(a.id);
  }

  seedUnsettled(fills: readonly SeedUnsettled[]): void {
    for (const f of fills) {
      const timer = this.d.scheduler.after(SEEDED_UNSETTLED_TTL_MS, () => this.clearUnsettled(f.id));
      this.setUnsettled(f.id, f.accountId, f.side === "BUY" ? -f.amount : f.amount, timer);
    }
  }

  /** `total_pnl` at the last local midnight (from the equity points); `null` = none (created today). */
  setDayBase(botId: string, base: bigint | null): void {
    this.dayBase.set(botId, base);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const book: BookListener = {
      onBook: (tokenId, marketId, view) => this.onBook(tokenId, marketId, view),
      onTrade: (tokenId, marketId, price, size, side, ts) =>
        this.onMarketTrade(tokenId, marketId, price, size, side, ts),
      onTickSize: (_t, marketId) => this.onTickSize(marketId),
      // Resolution reaches the bots through the catalog's status listener (`MarketLifecycle`).
      onMarketResolved: () => {},
      onStale: (tokenId, stale) => this.onStale(tokenId, stale),
      onMark: (tokenId, _m, mark) => this.onMark(tokenId, mark),
    };
    this.d.hub.addListener(book);
    const feeds: FeedListener = {
      onFeed: (v) => this.onFeed(v),
      onStale: (source, symbol, stale) => this.onFeedStale(source, symbol, stale),
    };
    this.d.feeds.addListener(feeds);
    for (const rt of this.bots.values()) this.syncTokens(rt);
    this.midnight = this.localMidnight();
    this.ui.start();
    this.equityTimer = this.d.scheduler.after(EQUITY_INTERVAL_MS, () => this.equityTick());
  }

  /**
   * Publishes the pending UI events and writes the live snapshot now: a command's reply is read by the api right after
   * (`getBot` overlays the live metrics), so it must not see the state from before the command.
   */
  async publishNow(): Promise<void> {
    this.ui.flush(true);
    await this.d.live?.flush();
  }

  /** Stops strategies and timers; open orders stay on the venue (the restart adopts them). */
  stop(): void {
    this.d.scheduler.cancel(this.equityTimer);
    this.equityTimer = undefined;
    for (const rt of this.bots.values()) rt.stopInstance(false);
    for (const t of this.syncTimers.values()) this.d.scheduler.cancel(t);
    this.syncTimers.clear();
    for (const l of this.limiters.values()) l.stop();
    this.ui.stop();
  }

  /* ================================================================ accounts (AccountTradingListener) */

  /**
   * `venue`: a paper account signs under the paper domain and posts to the paper origin; a live one
   * (the default) to the pool's venue.
   */
  opened(
    accountId: string,
    handle: AccountHandle,
    creds: AccountCredentials,
    venue: PaperRoute = { kind: "live" },
  ): void {
    this.d.pool.setAccount({
      accountId,
      privateKey: simSigningKey(creds.privateKey),
      walletAddress: creds.walletAddress,
      signerAddress: creds.signerAddress,
      creds: creds.clobCreds,
      ...(venue.kind === "paper" ? { venue: "paper" as const, ...(venue.origin ? { origin: venue.origin } : {}) } : {}),
    });
    const acc = this.accountOf(accountId);
    acc.kind = venue.kind;
    acc.apiKey = handle.apiKey;
    acc.wallet = creds.walletAddress.toLowerCase();
    if (!this.limiters.has(accountId)) this.limiters.set(accountId, this.d.createLimiter(accountId));
  }

  /**
   * The paper venue restarts (`on`: the gate rejects new orders, cancels wait) / is back and its
   * recovery run is done (`off`: held cancels go out).
   */
  suspend(accountIds: readonly string[], on: boolean): void {
    for (const id of accountIds) {
      const acc = this.accounts.get(id);
      if (!acc || acc.suspended === on) continue;
      acc.suspended = on;
      if (!on) this.router.resumed(id);
    }
  }

  /** The account is removed or gets new API keys. Orders still queued were never sent: they are rejected now. */
  closed(accountId: string): void {
    this.d.pool.removeAccount(accountId);
    const limiter = this.limiters.get(accountId);
    // Out of the map first: what a strategy places in reply is refused instead of queued again.
    this.limiters.delete(accountId);
    if (!limiter) return;
    for (const rt of this.accountBots.get(accountId) ?? []) limiter.removeBot(rt.id);
    limiter.stop();
  }

  /**
   * The account is being deleted: from here on no bot can be created, unarchived or funded on it. `null` while it has a
   * bot that is not archived. The returned function takes the account back (the deletion failed).
   */
  retire(accountId: string): (() => void) | null {
    for (const rt of this.accountBots.get(accountId) ?? []) if (!rt.state.archived) return null;
    const acc = this.accounts.get(accountId);
    this.accounts.delete(accountId);
    return () => {
      if (acc) this.accounts.set(accountId, acc);
    };
  }

  state(accountId: string, st: AccountTradingState): void {
    try {
      const acc = this.accountOf(accountId);
      const prev = acc.status;
      acc.status = st.status;
      acc.error = st.message;
      acc.closedOnly = st.closedOnly;
      this.ui.account(accountId);
      const bots = [...(this.accountBots.get(accountId) ?? [])];
      if (st.status === "error" && prev !== "error") {
        const message = st.message ?? "Account error";
        for (const rt of bots)
          if (rt.state.status === "running" && !rt.state.archived) this.errorBot(rt, message, "SYSTEM");
      } else if (prev === "error" && st.status !== "error") {
        for (const rt of bots) {
          if (rt.state.status === "error" && !rt.state.archived) {
            this.log(rt.id, "INFO", "SYSTEM", "Account reconnected — resume the bot to continue trading");
          }
        }
      }
    } catch (err) {
      this.d.log.error({ accountId, err: String(err) }, "account state handling failed");
    }
  }

  /* ================================================================ market data → strategies */

  private onBook(tokenId: string, marketId: string, book: BookView): void {
    const set = this.tokenBots.get(tokenId);
    if (!set || set.size === 0) return;
    const ev = { tokenId, marketId, book };
    const call = (i: StrategyInstance) => i.onBook?.(ev);
    for (const rt of set) if (rt.active) rt.deliverData("onBook", call);
  }

  private onMarketTrade(
    tokenId: string,
    marketId: string,
    price: bigint,
    size: bigint,
    side: "BUY" | "SELL",
    ts: number,
  ): void {
    const set = this.tokenBots.get(tokenId);
    if (!set || set.size === 0) return;
    const ev: MarketTradeEvent = { tokenId, marketId, price: asPrice(price), size: asShares(size), side, ts };
    const call = (i: StrategyInstance) => i.onTrade?.(ev);
    for (const rt of set) if (rt.active) rt.deliverData("onTrade", call);
  }

  private onMark(tokenId: string, mark: bigint): void {
    this.ui.price(tokenId, mark);
    const set = this.holders.get(tokenId);
    if (!set) return;
    for (const rt of set) {
      const lane = this.paperLaneOf(rt);
      if (lane) lane.run(() => this.marked(rt, tokenId));
      else this.marked(rt, tokenId);
    }
  }

  private marked(rt: BotRuntime, tokenId: string): void {
    if (this.bots.get(rt.id) !== rt) return; // queued in the paper lane before a `dropBot`
    this.ui.metrics(rt.id);
    for (const p of rt.state.positions.values())
      if (p.tokenId === tokenId && p.status === "open") this.ui.positionMark(rt.id, p.id);
    this.checkStopLoss(rt);
  }

  /** The lane a paper bot's work waits in for the live work (`undefined`: a live bot, run at once). */
  private paperLaneOf(rt: BotRuntime): PaperLane | undefined {
    return rt.state.mode === "paper" ? this.d.paperLane : undefined;
  }

  private onStale(tokenId: string, stale: boolean): void {
    const set = this.tokenBots.get(tokenId);
    if (!set) return;
    const ev = { source: "market", key: tokenId, stale };
    const call = (i: StrategyInstance) => i.onDataStale?.(ev);
    for (const rt of set) if (rt.active) rt.deliverData("onDataStale", call);
  }

  /** The bots of the market see its new tick size. */
  private onTickSize(marketId: string): void {
    const m = this.d.catalog.get(marketId);
    if (!m) return;
    for (const rt of this.bots.values()) if (rt.marketIds.has(marketId)) rt.updateMarket(m);
  }

  private onFeed(v: FeedValue): void {
    const set = this.feedBots.get(`${v.source}|${v.symbol}`);
    if (!set) return;
    const ev: FeedEvent = {
      source: v.source,
      symbol: v.symbol,
      value: refPrice(v.value),
      ts: v.ts,
      receivedAt: v.receivedAt,
    };
    const call = (i: StrategyInstance) => i.onFeed?.(ev);
    for (const rt of set) if (rt.active) rt.deliverData("onFeed", call);
  }

  private onFeedStale(source: string, symbol: string, stale: boolean): void {
    const set = this.feedBots.get(`${source}|${symbol}`);
    if (!set) return;
    const ev = { source, key: symbol, stale };
    const call = (i: StrategyInstance) => i.onDataStale?.(ev);
    for (const rt of set) if (rt.active) rt.deliverData("onDataStale", call);
  }

  /** The first read of a feed subscribes the bot. */
  private feed(rt: BotRuntime, source: string, symbol: string): FeedView | undefined {
    const key = `${source}|${symbol}`;
    if (!rt.feeds.has(key)) {
      rt.feeds.add(key);
      this.d.feeds.retain(source, symbol);
      let set = this.feedBots.get(key);
      if (!set) this.feedBots.set(key, (set = new Set()));
      set.add(rt);
    }
    const v = this.d.feeds.get(source, symbol);
    return v as FeedView | undefined;
  }

  /* ================================================================ subscriptions */

  /** Subscribes a started bot's strategy to its markets' tokens. */
  bindMarkets(rt: BotRuntime, markets: readonly MarketRuntime[]): void {
    this.unsubscribe(rt);
    this.subscribeMarkets(rt, markets);
  }

  /** A running strategy moves to a new market set (series rollover): token subscriptions only, feeds stay. */
  rebindMarkets(rt: BotRuntime, markets: readonly MarketRuntime[]): void {
    for (const t of this.subscribed.get(rt.id) ?? []) this.tokenBots.get(t)?.delete(rt);
    this.subscribeMarkets(rt, markets);
    this.syncTokens(rt);
  }

  private subscribeMarkets(rt: BotRuntime, markets: readonly MarketRuntime[]): void {
    rt.setMarkets(markets);
    const tokens = new Set(rt.tokens);
    for (const t of tokens) {
      let set = this.tokenBots.get(t);
      if (!set) this.tokenBots.set(t, (set = new Set()));
      set.add(rt);
    }
    this.subscribed.set(rt.id, tokens);
    this.d.marketsBound?.(rt);
  }

  /** Drops the strategy's market and feed subscriptions (pause / stop / error). */
  private unsubscribe(rt: BotRuntime): void {
    for (const t of this.subscribed.get(rt.id) ?? []) this.tokenBots.get(t)?.delete(rt);
    this.subscribed.delete(rt.id);
    for (const key of rt.feeds) {
      this.feedBots.get(key)?.delete(rt);
      const i = key.indexOf("|");
      this.d.feeds.release(key.slice(0, i), key.slice(i + 1));
    }
    rt.feeds.clear();
  }

  /**
   * Hub retention of a bot: its strategy's tokens while running, plus every token it holds or has live orders in
   * (marks for metrics and stop-loss, books for closing SELLs).
   */
  syncTokens(rt: BotRuntime, drop = false): void {
    const s = rt.state;
    const want = new Set<string>();
    const hold = new Set<string>();
    if (!drop) {
      if (rt.active) {
        // A market that is no longer open has no order book to follow (every resync of a
        // market that closed early fails); tokens the bot holds or has orders in stay retained below.
        for (const m of rt.markets) {
          const status = this.d.catalog.get(m.marketId)?.status;
          if (status !== undefined && status !== "open") continue;
          for (const o of m.outcomes) want.add(o.tokenId);
        }
      }
      for (const p of s.positions.values()) {
        if (p.status === "open" && p.shares > 0n) {
          want.add(p.tokenId);
          hold.add(p.tokenId);
        }
      }
      for (const o of s.orders.values()) if (!isFinalStatus(o.status)) want.add(o.tokenId);
    }
    const had = this.retained.get(rt.id) ?? new Set<string>();
    const add: string[] = [];
    const rel: string[] = [];
    for (const t of want) if (!had.has(t)) add.push(t);
    for (const t of had) if (!want.has(t)) rel.push(t);
    if (add.length > 0) this.d.hub.retain(add);
    if (rel.length > 0) this.d.hub.release(rel);
    this.retained.set(rt.id, want);

    const wasHeld = this.held.get(rt.id) ?? new Set<string>();
    for (const t of wasHeld) {
      if (hold.has(t)) continue;
      const set = this.holders.get(t);
      set?.delete(rt);
      if (set?.size === 0) {
        this.holders.delete(t);
        this.ui.dropPrice(t);
      }
    }
    for (const t of hold) {
      let set = this.holders.get(t);
      if (!set) this.holders.set(t, (set = new Set()));
      set.add(rt);
    }
    this.held.set(rt.id, hold);
  }

  /* ================================================================ gate / router support */

  private gateEnv(rt: BotRuntime): GateEnv {
    let env = this.envs.get(rt.id);
    if (env) return env;
    const d = this.d;
    const accounts = this.accounts;
    env = {
      get bot() {
        return rt.state;
      },
      get limits() {
        return rt.limits;
      },
      get account() {
        return accounts.get(rt.state.accountId);
      },
      get location() {
        // The host's location matters to the live venue only.
        return accounts.get(rt.state.accountId)?.kind === "paper" ? "allowed" : d.location();
      },
      now: d.now,
      market: (t) => d.catalog.byToken(t),
      isBotMarket: (id) => rt.marketIds.has(id),
      isStale: (t) => d.hub.isStale(t),
      mark: (t) => d.hub.mark(t),
      bestAsk: (t) => d.hub.book(t)?.bestAsk ?? null,
      persistBacklogFull: () => d.persist.criticalBacklog() > PERSIST_BACKLOG_LIMIT,
      accountReservedCash: () => this.accountReserved(rt.state.accountId),
    };
    this.envs.set(rt.id, env);
    return env;
  }

  private accountReserved(accountId: string): bigint {
    let sum = 0n;
    for (const rt of this.accountBots.get(accountId) ?? []) sum += rt.state.reservedCash;
    return sum;
  }

  /** Σ cash of the account's non-archived bots (in memory, top ups not yet committed included). */
  botsCash(accountId: string): bigint {
    let sum = 0n;
    for (const rt of this.accountBots.get(accountId) ?? []) if (!rt.state.archived) sum += rt.state.acct.cash;
    return sum;
  }

  /** Both sides of the account's balance; `null` for an account the core does not know. */
  cash(accountId: string): AccountCash | null {
    const acc = this.accounts.get(accountId);
    if (!acc) return null;
    return {
      effective: acc.realCashEffective,
      readAt: this.realCash.get(accountId)?.readAt ?? 0,
      bots: this.botsCash(accountId),
    };
  }

  /** `real_cash_effective − Σ cash of non-archived bots`. */
  unallocated(accountId: string): bigint {
    const acc = this.accounts.get(accountId);
    return (acc?.realCashEffective ?? 0n) - this.botsCash(accountId) - (this.withheld.get(accountId) ?? 0n);
  }

  /**
   * Holds `amount` out of `unallocated` while a paper withdrawal runs (checked and taken synchronously, like
   * a top up); `null` when `unallocated < amount`. The returned function releases it (once).
   */
  withhold(accountId: string, amount: bigint): (() => void) | null {
    if (amount <= 0n || this.unallocated(accountId) < amount) return null;
    this.withheld.set(accountId, (this.withheld.get(accountId) ?? 0n) + amount);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.withheld.get(accountId) ?? 0n) - amount;
      if (left > 0n) this.withheld.set(accountId, left);
      else this.withheld.delete(accountId);
    };
  }

  private afterFill(rt: BotRuntime): void {
    this.syncTokens(rt);
    const m = this.equityPoint(rt, false);
    this.ui.metrics(rt.id);
    this.ui.account(rt.state.accountId);
    this.checkStopLoss(rt, m);
    this.requestSync(rt.state.accountId);
  }

  private equityOf(rt: BotRuntime, rollover: boolean): void {
    const s = rt.state;
    if (s.archived || !this.bots.has(s.id)) return;
    const active = s.positions.size > 0 || s.orders.size > 0 || s.acct.pendingRedemption > 0n;
    const m = active ? this.equityPoint(rt, true, undefined) : this.liveMetrics(rt);
    if (rollover) this.dayBase.set(s.id, m.totalPnl);
    if (active) this.checkAccounting(rt, m);
    this.syncTokens(rt);
    this.checkStopLoss(rt, m);
    this.scheduleStep(rt);
  }

  /**
   * Trading-schedule boundaries (DEC-055), on the 5 s equity tick and right after a start / resume / restore. The
   * gate blocks off-hours BUYs exactly; this logs the transitions and cancels resting BUYs when a block starts (so
   * one can still fill up to 5 s into it). Positions and their exits are untouched.
   */
  private scheduleStep(rt: BotRuntime): void {
    const s = rt.state;
    const sc = rt.limits.schedule;
    if (sc === null || s.status !== "running" || s.halted || !rt.active) {
      rt.scheduleOpen = null;
      rt.scheduleStarted = false;
      return;
    }
    try {
      const now = this.d.now();
      const open = sc.invalid === null && sc.open(now);
      const prev = rt.scheduleOpen;
      const started = rt.scheduleStarted;
      rt.scheduleOpen = open;
      rt.scheduleStarted = false;
      if (open) {
        if (prev === false) {
          const n = rt.scheduleBlocked;
          this.log(
            s.id,
            "INFO",
            "RISK",
            `Trading schedule: new entries allowed again (${n} ${n === 1 ? "attempt" : "attempts"} blocked)`,
            { blocked: n },
          );
          rt.scheduleBlocked = 0;
        }
        return;
      }
      if (prev === false) return;
      if (sc.invalid !== null) {
        this.log(
          s.id,
          "ERROR",
          "RISK",
          `Trading schedule invalid (${sc.invalid}) — new entries blocked; fix it in Settings`,
          { reason: sc.invalid },
        );
      } else {
        const tz = sc.schedule!.timezone;
        const until = scheduleStateAt(sc.schedule!, now).until;
        const when = until === null ? "" : ` until ${scheduleTimeText(until, tz)}`;
        const text = started
          ? `Started outside trading hours — new entries blocked${when}`
          : `Trading schedule: new entries blocked${when}`;
        this.log(s.id, "INFO", "RISK", text, {
          schedule: describeSchedule(sc.schedule!),
          until: until === null ? null : isoMs(until),
        });
      }
      this.router.cancelBuys(rt, "trading schedule");
    } catch (err) {
      this.d.log.error(
        { botId: s.id, err: err instanceof Error ? err.stack : String(err) },
        "trading schedule step failed",
      );
    }
  }

  requestSync(accountId: string): void {
    const sync = this.d.requestSync;
    if (!sync || this.syncTimers.has(accountId)) return;
    this.syncTimers.set(
      accountId,
      this.d.scheduler.after(SYNC_DEBOUNCE_MS, () => {
        this.syncTimers.delete(accountId);
        sync(accountId);
      }),
    );
  }

  /* ================================================================ real cash effective */

  private settlement(rec: TradeRecord): void {
    if (rec.kind !== "fill" || rec.side === null) return;
    const st = rec.settlementStatus;
    const prev = this.unsettled.get(rec.id);
    if (st === "matched" || st === "mined") {
      this.setUnsettled(rec.id, rec.accountId, rec.side === "BUY" ? -rec.amount : rec.amount, prev?.timer);
    } else if (st === "confirmed" && prev) {
      // Final, but the last cash reading is older: the correction stays until a reading that contains the trade.
      this.d.scheduler.cancel(prev.timer);
      prev.timer = undefined;
      prev.confirmedAt ??= this.d.now();
    } else {
      this.clearUnsettled(rec.id);
    }
  }

  private setUnsettled(id: string, accountId: string, delta: bigint, timer: TimerHandle | undefined): void {
    const prev = this.unsettled.get(id);
    if (prev) this.adjustment.set(prev.accountId, (this.adjustment.get(prev.accountId) ?? 0n) - prev.delta);
    this.unsettled.set(id, { accountId, delta, timer });
    this.adjustment.set(accountId, (this.adjustment.get(accountId) ?? 0n) + delta);
    if (prev && prev.accountId !== accountId) this.recomputeCash(prev.accountId);
    this.recomputeCash(accountId);
  }

  private clearUnsettled(id: string): void {
    const prev = this.unsettled.get(id);
    if (!prev) return;
    this.d.scheduler.cancel(prev.timer);
    this.unsettled.delete(id);
    this.adjustment.set(prev.accountId, (this.adjustment.get(prev.accountId) ?? 0n) - prev.delta);
    this.recomputeCash(prev.accountId);
  }

  /**
   * Venue cash whose reading started at `readAt`. It replaces the corrections of the trades confirmed before that;
   * a reading older than the known one is ignored.
   */
  setRealCash(accountId: string, cash: bigint, readAt: number): void {
    if (readAt < (this.realCash.get(accountId)?.readAt ?? 0)) return;
    this.realCash.set(accountId, { cash, readAt });
    for (const [id, u] of this.unsettled) {
      if (u.accountId === accountId && u.confirmedAt !== undefined && u.confirmedAt <= readAt) this.clearUnsettled(id);
    }
    this.recomputeCash(accountId);
    this.ui.account(accountId);
  }

  private recomputeCash(accountId: string): void {
    const acc = this.accounts.get(accountId);
    if (!acc) return;
    acc.realCashEffective = (this.realCash.get(accountId)?.cash ?? 0n) + (this.adjustment.get(accountId) ?? 0n);
  }

  private accountOf(id: string): AccountRuntime {
    let acc = this.accounts.get(id);
    if (!acc) {
      acc = {
        id,
        status: "connected",
        error: null,
        closedOnly: false,
        realCashEffective: 0n,
        apiKey: "",
        wallet: "",
        kind: "live",
        suspended: false,
      };
      this.accounts.set(id, acc);
      this.recomputeCash(id);
    }
    return acc;
  }

  /* ================================================================ metrics, equity, stop-loss */

  liveMetrics(rt: BotRuntime): BotLiveMetrics {
    return computeLiveMetrics(rt.state.acct, rt.state.positions.values(), (t) => this.d.hub.mark(t));
  }

  counts(rt: BotRuntime): BotCounts {
    let open = 0;
    let awaiting = 0;
    for (const p of rt.state.positions.values()) {
      if (p.status !== "open" || p.shares <= 0n) continue;
      const m = this.d.catalog.get(p.marketId);
      // Dust under 0.01 share cannot be sold: like a closed market's position, it waits for resolution.
      if ((!m || m.status === "open") && p.shares >= SHARE_STEP) open++;
      else awaiting++;
    }
    return {
      openPositions: open,
      awaitingResolution: awaiting,
      openOrders: this.router.liveOrders(rt),
      pnlDayBase: this.dayBase.get(rt.id) ?? null,
    };
  }

  private metricsOf(rt: BotRuntime) {
    return metricsDto(rt.state, this.liveMetrics(rt), this.counts(rt));
  }

  /**
   * An equity point at `ts`: intermediate ones are droppable; drawdown moves with every point. A ledger
   * operation passes its own `ts`: downsampling keeps the points of ledger rows (matched on `ts`).
   */
  equityPoint(rt: BotRuntime, droppable: boolean, group = this.group, ts = this.d.now()): BotLiveMetrics {
    const s = rt.state;
    const m = this.liveMetrics(rt);
    const rec: PersistRecord = { kind: "equity", row: equityRow(s.id, ts, m.equity, s.acct.capital, "5s") };
    if (droppable) rec.droppable = true;
    this.d.persist.enqueue(rec, group);
    this.ui.equity(s.id, equityDto(s.id, ts, m.equity, s.acct.capital));
    if (updateDrawdown(s.acct, m.equity).maxChanged) this.persistBot(s, group);
    return m;
  }

  private equityTick(): void {
    try {
      const midnight = this.localMidnight();
      const rollover = midnight !== this.midnight;
      this.midnight = midnight;
      for (const rt of this.bots.values()) {
        if (rt.state.archived) continue;
        const lane = this.paperLaneOf(rt);
        if (lane) lane.run(() => this.equityOf(rt, rollover));
        else this.equityOf(rt, rollover);
      }
    } catch (err) {
      this.d.log.error({ err: err instanceof Error ? err.stack : String(err) }, "equity tick failed");
    }
    this.equityTimer = this.d.scheduler.after(EQUITY_INTERVAL_MS, () => this.equityTick());
  }

  private localMidnight(): number {
    try {
      return startOfLocalDay(new Date(this.d.now()), this.d.timezone()).getTime();
    } catch {
      return startOfLocalDay(new Date(this.d.now()), "UTC").getTime();
    }
  }

  /** `total_pnl == realized + unrealized`: one ERROR per violation episode. */
  private checkAccounting(rt: BotRuntime, m: BotLiveMetrics): void {
    const v = checkInvariant(rt.state.acct, m);
    if (v === null) {
      this.invariantBad.delete(rt.id);
      return;
    }
    if (this.invariantBad.has(rt.id)) return;
    this.invariantBad.add(rt.id);
    this.d.metrics?.invariantViolation("pnl");
    this.notify({
      severity: "error",
      title: `${rt.state.name}: accounting invariant violated`,
      message: `Total PnL ${fmtUsd(v.totalPnl)} ≠ realized ${fmtUsd(v.realizedPnl)} + unrealized ${fmtUsd(v.unrealizedPnl)}.`,
      link: `/bots/${rt.id}`,
      dedupeKey: `invariant:${rt.id}:${this.d.now()}`,
    });
    this.log(
      rt.id,
      "ERROR",
      "SYSTEM",
      `Accounting invariant violated: total PnL ${fmtSignedUsd(v.totalPnl)} ≠ realized ${fmtSignedUsd(v.realizedPnl)} + unrealized ${fmtSignedUsd(v.unrealizedPnl)}`,
      Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toDec(x)])),
    );
  }

  /** Stop-loss of a running bot: pause, or stop & close. */
  checkStopLoss(rt: BotRuntime, m?: BotLiveMetrics): void {
    const s = rt.state;
    const rule = rt.stopLoss;
    const sl = s.risk.stopLoss;
    if (s.status !== "running" || s.archived || rule === null || sl === null) return;
    const live = m ?? this.liveMetrics(rt);
    if (!isStopLossHit(rule, live.totalPnl, s.acct.peakCapital)) return;
    const threshold = rule.type === "usd" ? -rule.usd : -((rule.pct * s.acct.peakCapital) / ONE);
    const pause = sl.action === "pause";
    this.log(
      s.id,
      "ERROR",
      "RISK",
      `Stop-loss triggered: total PnL ${fmtSignedUsd(live.totalPnl)} ≤ ${fmtSignedUsd(threshold)} limit → ${pause ? "Pause" : "Stop & close"}`,
      { totalPnl: toDec(live.totalPnl), threshold: toDec(threshold), action: sl.action, reason: "stop_loss" },
      "stop_loss",
    );
    this.notify({
      severity: "warning",
      title: `${s.name} ${pause ? "paused" : "stopped"} by stop-loss`,
      message: `Total PnL ${fmtUsd(live.totalPnl)} reached the ${fmtUsd(threshold)} limit. ${
        pause ? "Open orders cancelled, positions kept." : "Open orders cancelled and positions closed."
      }`,
      link: `/bots/${s.id}`,
      dedupeKey: `stop-loss:${s.id}:${this.d.now()}`,
    });
    if (pause) this.pauseBot(rt, "stop_loss");
    else this.beginStop(rt, "stop_loss");
  }

  /* ================================================================ logs, activity, ledger */

  log(
    botId: string,
    level: LogLevel,
    category: LogCategory,
    message: string,
    context?: Record<string, unknown>,
    event?: BotLogEvent,
  ): void {
    const now = this.d.now();
    const rec: LogRecord = {
      id: this.d.newId(),
      botId,
      ts: now,
      level,
      category,
      message,
      context: context ?? null,
      event: event ?? null,
    };
    const row: PersistRecord = { kind: "log", row: logRow(rec) };
    if (level === "DEBUG") row.droppable = true;
    this.d.persist.enqueue(row, this.group);
    this.ui.log(botId, logDto(rec));
    if (level === "DEBUG") return;
    const rt = this.bots.get(botId);
    if (rt) rt.state.lastActiveAt = now;
    if (!ACTIVITY_CATEGORIES.has(category)) return;
    if (category === "BALANCE" && context && "ledgerId" in context) return;
    this.activity(botId, level === "ERROR" ? "error" : (category.toLowerCase() as ActivityKind), message, now);
  }

  private activity(botId: string, kind: ActivityKind, message: string, ts: number): void {
    const id = this.d.newId();
    this.d.persist.enqueue({ kind: "activity", row: { id, ts, botId, kind, message } }, this.group);
    // Published with the bot's other events (one write); the client routes the item to the bot's scope.
    this.ui.activity(botId, {
      id,
      ts: isoMs(ts),
      botId,
      kind,
      message,
      mode: this.bots.get(botId)?.state.mode ?? "live",
    });
  }

  notify(n: NotificationInput): void {
    this.d
      .notify(
        paperNotice(n, (kind, id) => (kind === "bots" ? this.bots.get(id)?.state.mode : this.accounts.get(id)?.kind)),
      )
      .catch((err: unknown) => this.d.log.warn({ err: String(err) }, "notification failed"));
  }

  /**
   * A budget ledger operation applied in memory in the same tick as its check: row, log, activity, an
   * equity point. A top up counts in `pendingCommand` until its group commits. Returns the undo for a dead letter.
   */
  ledger(rt: BotRuntime, type: LedgerType, amount: bigint, commandId: string): { settle(): void; undo(): void } {
    const s = rt.state;
    const op = { peakBefore: s.acct.peakCapital };
    rt.unsavedLedger.push(op);
    const eff = applyLedger(s.acct, type, amount);
    const adds = type !== "withdraw";
    if (adds) s.pendingCommand += amount;
    const now = this.d.now();
    const rec: LedgerRecord = {
      id: this.d.newId(),
      botId: s.id,
      type,
      amount,
      capitalAfter: eff.capitalAfter,
      ts: now,
      commandId,
    };
    this.d.persist.enqueue({ kind: "ledger", row: ledgerRow(rec) }, this.group);
    this.ui.ledger(s.id, ledgerDto(rec));
    const usd = fmtUsd(amount);
    const cap = fmtUsd(eff.capitalAfter);
    const ctx = { ledgerId: rec.id, amount: toDec(amount), capitalAfter: toDec(eff.capitalAfter) };
    if (type === "initial") {
      this.log(s.id, "INFO", "BALANCE", `Initial budget ${usd} allocated`, ctx);
      this.activity(s.id, "ledger", `Initial budget ${usd} allocated`, now);
    } else if (type === "top_up") {
      this.log(s.id, "INFO", "BALANCE", `Budget topped up +${usd} (capital ${cap})`, ctx, "top_up");
      this.activity(s.id, "ledger", `Top up +${usd} — budget topped up (capital ${cap})`, now);
    } else {
      this.log(s.id, "INFO", "BALANCE", `Withdrew ${usd} to account (capital ${cap})`, ctx, "withdraw");
      this.activity(s.id, "ledger", `Withdraw ${usd} to account (capital ${cap})`, now);
    }
    this.persistBot(s);
    this.equityPoint(rt, false, this.group, now);
    this.ui.bot(s.id);
    this.ui.account(s.accountId);
    let done = false;
    const unsaved = rt.unsavedLedger;
    const finish = (): void => {
      done = true;
      if (adds) s.pendingCommand -= amount;
      unsaved.splice(unsaved.indexOf(op), 1);
    };
    return {
      settle: () => {
        if (!done) finish();
      },
      undo: () => {
        if (done) return;
        const later = unsaved.slice(unsaved.indexOf(op) + 1);
        finish();
        const delta = type === "withdraw" ? amount : -amount;
        s.acct.cash += delta;
        s.acct.capital += delta;
        // Every capital since this operation moves by `delta`, and so does a peak reached since; the earlier peak stays.
        // Later operations still being saved may be undone too: the peak they would go back to moves the same way.
        const peak = (p: bigint): bigint => max(op.peakBefore, adds ? p - amount : p);
        s.acct.peakCapital = max(peak(s.acct.peakCapital), s.acct.capital);
        for (const o of later) o.peakBefore = peak(o.peakBefore);
        this.persistBot(s);
        // Another record of the group was dead-lettered: the ledger row itself may have committed (bisection).
        this.d.persist.enqueue({ kind: "ledger.delete", id: rec.id });
        this.log(s.id, "ERROR", "SYSTEM", `Budget operation could not be saved and was reverted (${fmtUsd(amount)})`, {
          ledgerId: rec.id,
        });
        this.ui.bot(s.id);
        this.ui.account(s.accountId);
      },
    };
  }

  /* ================================================================ persistence helpers */

  persistBot(s: BotState, group = this.group): void {
    this.d.persist.enqueue({ kind: "bot.update", id: s.id, set: botSet(s, this.d.now()) }, group);
  }

  enqueue(rec: PersistRecord, group = this.group): void {
    this.d.persist.enqueue(rec, group);
  }

  wait(group: string, timeoutMs: number): Promise<GroupOutcome> {
    return this.d.persist.waitGroup(group, timeoutMs);
  }

  /** Runs `fn` with the command's persist group set (synchronous sections only). */
  inGroup<T>(group: string, fn: () => T): T {
    const prev = this.group;
    this.group = group;
    try {
      return fn();
    } finally {
      this.group = prev;
    }
  }

  /** Serialises the commands of one key (a bot id, or `names` for create / rename). */
  async exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    this.locks.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  /* ================================================================ status procedures */

  setStatus(
    s: BotState,
    status: BotState["status"],
    reason: StatusReason | null = null,
    error: string | null = null,
    now = this.d.now(),
  ): void {
    if (s.status === "running" && status !== "running" && s.runningSince !== null) {
      s.runtimeMs += Math.max(0, now - s.runningSince);
      s.runningSince = null;
    }
    if (status === "running" && s.runningSince === null) s.runningSince = now;
    s.status = status;
    // A stop keeps its reason from the start: a restart in the middle of it finishes with the same one.
    s.statusReason = status === "paused" || status === "stopping" || status === "stopped" ? (reason ?? "manual") : null;
    s.errorMessage = status === "error" ? error : null;
    s.lastActiveAt = now;
    this.ui.bot(s.id);
  }

  strategyDef(strategyId: string, version: string): WritableStrategy | undefined {
    return this.d.strategy
      ? this.d.strategy(strategyId, version)
      : (getStrategyVersion(strategyId, version) as WritableStrategy | undefined);
  }

  manifest(strategyId: string): StrategyManifest | undefined {
    return this.d.manifest ? this.d.manifest(strategyId) : STRATEGIES.find((s) => s.id === strategyId);
  }

  /** The strategy is in the catalog: a new bot (create, clone, promote) may use it; a pinned bot runs regardless. */
  offered(strategyId: string): boolean {
    return this.d.offered?.(strategyId) ?? true;
  }

  /** The bot's selection resolved to markets: a series to its current window, a market loaded / refreshed. */
  async resolveMarkets(manifest: StrategyManifest, selection: readonly string[]): Promise<MarketRuntime[]> {
    const out: MarketRuntime[] = [];
    for (const id of selection) {
      const entry = manifest.markets.find((m) => m.id === id);
      if (entry?.kind === "series") {
        const m = await this.d.catalog.currentOfSeries(id);
        if (m) out.push(m);
      } else {
        out.push(await this.d.catalog.ensure(id));
      }
    }
    return out;
  }

  /**
   * Start / Resume (adds risk): checks, the status write committed (≤ 5 s), then the strategy runs.
   * Throws the `ApiError` of a failed check; `false` = the write timed out (applied anyway, `persisted: false`).
   */
  async startBot(
    rt: BotRuntime,
    kind: "start" | "resume",
    group: string,
    confirmKillSwitch: boolean,
  ): Promise<boolean> {
    const s = rt.state;
    const def = this.strategyDef(s.strategyId, s.strategyVersion);
    if (!def) throw notAllowed(STRATEGY_VERSION_MISSING(s.strategyVersion));
    const parsed = safeParseStrategyParams(def.manifest, s.params);
    if (!parsed.ok) {
      const i = parsed.issues[0];
      throw invalid(i ? `${i.key ? `${i.key}: ` : ""}${i.message}` : "Invalid params");
    }
    let markets: MarketRuntime[];
    try {
      markets = await this.resolveMarkets(def.manifest, s.marketSelection);
    } catch (err) {
      throw new ApiError(
        "EXCHANGE_ERROR",
        `Could not load the bot's markets: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const from = kind === "start" ? ["idle", "stopped"] : ["paused", "error"];
    if (s.archived || !from.includes(s.status)) throw notAllowed("Bot status changed — try again");
    this.ensureAllowed(kind, rt, { confirmKillSwitch });

    const now = this.d.now();
    const next: BotState = {
      ...s,
      status: "running",
      statusReason: null,
      errorMessage: null,
      runningSince: now,
      startedAt: s.startedAt ?? now,
      lastActiveAt: now,
      runtimeMs: s.runtimeMs + (s.runningSince !== null && s.status === "running" ? now - s.runningSince : 0),
    };
    this.enqueue({ kind: "bot.update", id: s.id, set: botSet(next, now) }, group);
    const outcome = await this.wait(group, RISK_INCREASING_WAIT_MS);
    if (outcome === "deadletter") throw new ApiError("INTERNAL", "Could not save the bot status");
    if (s.archived || !from.includes(s.status)) throw notAllowed("Bot status changed — try again");
    try {
      // The kill switch and the account may have changed during the wait; neither touches a bot that is not running.
      this.ensureAllowed(kind, rt, { confirmKillSwitch });
    } catch (err) {
      this.persistBot(s); // over the `running` row, which may be committed
      throw err;
    }

    this.inGroup(group, () => {
      s.halted = false;
      this.setStatus(s, "running", null, null, now);
      s.startedAt ??= now;
      rt.refreshRisk();
      this.bindMarkets(rt, markets);
      if (kind === "start") {
        this.log(
          s.id,
          "INFO",
          "SYSTEM",
          `Bot started (strategy ${s.strategyId} v${s.strategyVersion})`,
          { strategyId: s.strategyId, version: s.strategyVersion },
          "started",
        );
      } else {
        this.log(s.id, "INFO", "SYSTEM", "Bot resumed", undefined, "resumed");
      }
      rt.scheduleBlocked = 0; // before `onStart`: its refused BUYs count
      rt.start(def, parsed.params);
      this.armSchedule(rt);
      // Re-written after the apply: a bot write queued during the wait carried the old status.
      this.persistBot(s);
      this.syncTokens(rt);
      this.ui.metrics(s.id);
    });
    return outcome === "committed";
  }

  /**
   * After a restart of the engine: a `running` bot gets a new strategy instance on its markets, a `stopping` one
   * finishes its stop and closes its positions (every stop that passes through `stopping` is a stop & close; the pause
   * mode never does). The account reconciliation runs before it; a bot that is not running gets its live orders
   * (a cancel that never reached the venue before the restart) cancelled again by id.
   */
  async restore(rt: BotRuntime): Promise<void> {
    const s = rt.state;
    if (s.archived) return;
    if (s.status !== "running") this.cancelOrders(rt, `bot ${s.status}`);
    if (s.status === "stopping") {
      this.log(s.id, "INFO", "SYSTEM", "Resuming the stop after platform restart: closing positions");
      this.runStop(rt, s.statusReason ?? "manual").catch((err: unknown) => {
        this.d.log.error({ botId: rt.id, err: err instanceof Error ? err.stack : String(err) }, "stop failed");
        if (s.status === "stopping") this.finishStop(rt, s.statusReason ?? "manual");
      });
      return;
    }
    if (s.status !== "running") return;
    const def = this.strategyDef(s.strategyId, s.strategyVersion);
    if (!def) return this.errorBot(rt, STRATEGY_VERSION_MISSING(s.strategyVersion), "SYSTEM");
    const parsed = safeParseStrategyParams(def.manifest, s.params);
    if (!parsed.ok) return this.errorBot(rt, `Invalid params: ${parsed.issues[0]?.message ?? "unknown"}`, "SYSTEM");
    let markets: MarketRuntime[];
    try {
      markets = await this.resolveMarkets(def.manifest, s.marketSelection);
    } catch (err) {
      return this.errorBot(
        rt,
        `Could not load the bot's markets: ${err instanceof Error ? err.message : String(err)}`,
        "SYSTEM",
      );
    }
    if (s.status !== "running" || s.archived) return;
    s.halted = false;
    rt.refreshRisk();
    this.bindMarkets(rt, markets);
    const orders = this.router.liveOrders(rt);
    const positions = [...s.positions.values()].filter((p) => p.status === "open").length;
    this.log(
      s.id,
      "INFO",
      "SYSTEM",
      `Resumed after platform restart (reconciled ${plural(orders, "open order")}, ${plural(positions, "position")})`,
      { openOrders: orders, positions },
      "restart_resumed",
    );
    rt.scheduleBlocked = 0; // before `onStart`: its refused BUYs count
    rt.start(def, parsed.params);
    this.armSchedule(rt);
    this.syncTokens(rt);
    this.ui.metrics(s.id);
  }

  /** A real start / resume / restore: evaluate the schedule now, logging a start inside a block. */
  private armSchedule(rt: BotRuntime): void {
    rt.scheduleOpen = null;
    rt.scheduleStarted = true;
    this.scheduleStep(rt);
  }

  /** Pause: halted → `onStop` → `paused` → cancels by id. Positions stay. */
  pauseBot(rt: BotRuntime, reason: StatusReason): boolean {
    const s = rt.state;
    s.halted = true;
    rt.stopInstance(true);
    this.unsubscribe(rt);
    const cancelled = this.cancelOrders(rt, "bot paused");
    this.log(s.id, "INFO", "SYSTEM", `Bot paused (${reason})`, { reason }, "paused");
    this.setStatus(s, "paused", reason);
    this.persistBot(s);
    this.syncTokens(rt);
    return cancelled;
  }

  /** Stop & close: `stopping`, cancels, closing SELLs, then `stopped`. The closing part runs async. */
  beginStop(rt: BotRuntime, reason: StatusReason): void {
    const s = rt.state;
    if (s.status === "stopping") return;
    s.halted = true;
    rt.stopInstance(true);
    this.unsubscribe(rt);
    this.log(s.id, "INFO", "SYSTEM", "Stopping: cancelling open orders and closing positions", { reason });
    this.setStatus(s, "stopping", reason);
    this.cancelOrders(rt, "bot stopping");
    this.persistBot(s);
    this.syncTokens(rt);
    this.runStop(rt, reason).catch((err: unknown) => {
      this.d.log.error({ botId: rt.id, err: err instanceof Error ? err.stack : String(err) }, "stop failed");
      if (s.status === "stopping") this.finishStop(rt, reason);
    });
  }

  private async runStop(rt: BotRuntime, reason: StatusReason): Promise<void> {
    const s = rt.state;
    const until = this.d.now() + STOP_CANCEL_WAIT_MS;
    while (this.router.liveOrders(rt) > 0 && this.d.now() < until && s.status === "stopping") await this.sleep(POLL_MS);
    for (const p of [...s.positions.values()]) {
      if (s.status !== "stopping") return;
      if (p.status !== "open" || p.shares < SHARE_STEP) continue;
      const m = this.d.catalog.get(p.marketId);
      if (!m || m.status !== "open" || !m.acceptingOrders) continue;
      await this.closeLoop(rt, p.tokenId, "stop_close");
    }
    if (s.status !== "stopping") return;
    this.finishStop(rt, reason);
  }

  private finishStop(rt: BotRuntime, reason: StatusReason): void {
    const s = rt.state;
    const unsold: string[] = [];
    let awaiting = 0;
    for (const p of s.positions.values()) {
      if (p.status !== "open" || p.shares <= 0n) continue;
      const m = this.d.catalog.get(p.marketId);
      // Dust under 0.01 share (the rest of a taker BUY after a 2-decimal SELL) cannot be sold: it waits for resolution.
      if (m && m.status === "open" && p.shares >= SHARE_STEP) unsold.push(`${m.title} — ${p.outcome}`);
      else awaiting++;
    }
    if (unsold.length > 0) {
      this.log(s.id, "WARN", "SYSTEM", `Could not close ${plural(unsold.length, "position")}: ${unsold.join("; ")}`, {
        positions: unsold,
      });
    }
    if (awaiting > 0) {
      this.log(
        s.id,
        "INFO",
        "SYSTEM",
        `${plural(awaiting, "position")} in closed markets or under 0.01 share will be redeemed at resolution`,
        {
          positions: awaiting,
        },
      );
    }
    this.setStatus(s, "stopped", reason);
    this.log(s.id, "INFO", "SYSTEM", `Bot stopped (${reason})`, { reason }, "stopped");
    this.persistBot(s);
    this.syncTokens(rt);
  }

  /**
   * Closing SELL FAK loop for one position: ≤ 5 attempts 1 s apart while ≥ 0.01 share remains (the venue's
   * size step; free shares floored to it) and the market is open; worst price `best_bid − 5 ticks` (≥ 1 tick). Returns the matched shares.
   */
  async closeLoop(rt: BotRuntime, tokenId: string, action: CloseAction, deadlineMs = Infinity): Promise<bigint> {
    const s = rt.state;
    let matched = 0n;
    for (let attempt = 0; attempt < CLOSE_MAX_ATTEMPTS; attempt++) {
      if (attempt > 0) await this.sleep(CLOSE_RETRY_MS);
      if (this.d.now() >= deadlineMs) break;
      if (action === "stop_close" && s.status !== "stopping") break;
      const p = s.positions.get(tokenId);
      if (!p || p.status !== "open" || p.shares < SHARE_STEP) break;
      const m = this.d.catalog.byToken(tokenId);
      if (!m || m.status !== "open" || !m.acceptingOrders) break;
      const free = (freeShares(s, tokenId) / SHARE_STEP) * SHARE_STEP;
      const bid = this.d.hub.book(tokenId)?.bestBid ?? null;
      if (free <= 0n || bid === null) continue;
      const price = max(m.tickSize, bid - CLOSE_SLIPPAGE_TICKS * m.tickSize);
      const intent: OrderIntent = {
        tokenId,
        side: "SELL",
        type: "MARKET",
        tif: "FAK",
        price: asPrice(price),
        size: asShares(free),
      };
      const id = this.router.place(rt, intent, action);
      this.router.flush(rt);
      const o = await this.waitFinal(id, Math.min(CLOSE_ORDER_TIMEOUT_MS, deadlineMs - this.d.now()));
      if (o) matched += o.venueMatched > o.filled ? o.venueMatched : o.filled;
    }
    return matched;
  }

  /** Polls an order until it is final with every matched share booked (or the timeout). */
  private async waitFinal(clientOrderId: string, timeoutMs: number): Promise<EngineOrder | undefined> {
    const until = this.d.now() + Math.max(0, timeoutMs);
    for (;;) {
      const o = this.router.order(clientOrderId);
      if (!o || (isFinalStatus(o.status) && o.filled >= o.venueMatched)) return o;
      if (this.d.now() >= until) return o;
      await this.sleep(POLL_MS);
    }
  }

  /**
   * Error: no new orders, the open ones cancelled when the account can, positions kept.
   * `category` is `STRATEGY` for a strategy failure, `SYSTEM` for accounting / account errors.
   */
  errorBot(rt: BotRuntime, message: string, category: "STRATEGY" | "SYSTEM"): void {
    const s = rt.state;
    if (s.status === "error" || s.archived) return;
    s.halted = true;
    rt.stopInstance(false);
    this.unsubscribe(rt);
    this.log(s.id, "ERROR", category, `${message}. Bot moved to error state`, undefined, "error");
    const open = this.router.liveOrders(rt);
    const cancelled = this.cancelOrders(rt, "bot error");
    this.setStatus(s, "error", null, message);
    this.persistBot(s);
    this.syncTokens(rt);
    this.notify({
      severity: "error",
      title: `${s.name} moved to error`,
      message: `${message}.${!cancelled && open > 0 ? ` ${open} open orders could not be cancelled.` : ""}`,
      link: `/bots/${s.id}`,
      dedupeKey: `bot-error:${s.id}:${this.d.now()}`,
    });
  }

  /** Cancels every live order of the bot by id; `false` when the account cannot cancel (WARN logged). */
  cancelOrders(rt: BotRuntime, why: string): boolean {
    const n = this.router.liveOrders(rt);
    if (n === 0) return true;
    const acc = this.accounts.get(rt.state.accountId);
    if (!this.limiters.has(rt.state.accountId)) {
      const reason = acc?.error ?? "Account is not connected";
      this.log(rt.id, "WARN", "ORDER", `Could not cancel ${n} open orders: ${reason}`, { openOrders: n });
      return false;
    }
    if (this.cancelBatch) {
      const list = this.cancelBatch.get(rt.state.accountId);
      if (list) list.push({ rt, why });
      else this.cancelBatch.set(rt.state.accountId, [{ rt, why }]);
      return true;
    }
    this.router.cancelAll(rt, undefined, why);
    return true;
  }

  /** Cancels the bot's live orders in one market by id (market closed / resolved); returns how many were live. */
  cancelMarketOrders(rt: BotRuntime, m: MarketRuntime, why: string): number {
    const n = this.marketOrders(rt, m.id);
    if (n === 0 || !this.limiters.has(rt.state.accountId)) return n;
    for (const t of m.tokens) this.router.cancelAll(rt, t.tokenId, why);
    return n;
  }

  /** Non-final orders of the bot in one market. */
  marketOrders(rt: BotRuntime, marketId: string): number {
    let n = 0;
    for (const o of rt.state.orders.values()) if (o.marketId === marketId && !isFinalStatus(o.status)) n++;
    return n;
  }

  /** Runs `fn` with the cancels of `cancelOrders` batched per account, then sends them (≤ 60 ids per request). */
  batchCancels<T>(fn: () => T): T {
    const outer = this.cancelBatch;
    const batch = outer ?? new Map<string, { rt: BotRuntime; why: string }[]>();
    this.cancelBatch = batch;
    try {
      return fn();
    } finally {
      if (!outer) {
        this.cancelBatch = null;
        for (const entries of batch.values()) this.router.cancelMany(entries);
      }
    }
  }

  /** Non-final orders of the bot (incl. unsent ones). */
  liveOrders(rt: BotRuntime): number {
    return this.router.liveOrders(rt);
  }

  /** Non-archived bots of an account. */
  botsOf(accountId: string): BotRuntime[] {
    return [...(this.accountBots.get(accountId) ?? [])].filter((rt) => !rt.state.archived);
  }

  private timed(rt: BotRuntime, ns: bigint): void {
    const lat = this.d.latency!;
    lat.record("strategy_callback", ns, rt.id);
    lat.strategyCallback(rt.state.strategyId, ns);
  }

  private slow(rt: BotRuntime, callback: string, ns: bigint): void {
    const now = this.d.now();
    const last = this.slowWarnAt.get(rt.id);
    if (last !== undefined && now - last < SLOW_WARN_INTERVAL_MS) return;
    this.slowWarnAt.set(rt.id, now);
    const ms = Number(ns / 1_000n) / 1_000;
    this.log(rt.id, "WARN", "STRATEGY", `Slow strategy callback ${callback}: ${ms} ms (budget 0.5 ms)`, {
      callback,
      ms,
    });
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.d.scheduler.after(ms, resolve));
  }

  /* ================================================================ command support */

  clock(): number {
    return this.d.now();
  }

  id(): string {
    return this.d.newId();
  }

  catalogMarket(marketId: string): MarketRuntime | undefined {
    return this.d.catalog.get(marketId);
  }

  /** A risk-reducing write dead-lettered: applied in memory, not in the database. */
  writeFailed(botId: string, group: string): void {
    this.d.log.error({ botId, group }, "risk-reducing write dead-lettered; state applied in memory only");
  }

  runtime(botId: string): BotRuntime {
    const rt = this.bots.get(botId);
    if (!rt) throw notFound("Bot");
    return rt;
  }

  openPosition(botId: string, positionId: string) {
    const rt = this.bots.get(botId);
    if (!rt) return undefined;
    for (const p of rt.state.positions.values()) if (p.id === positionId) return p;
    return undefined;
  }

  openPositionsCount(rt: BotRuntime): number {
    let n = 0;
    for (const p of rt.state.positions.values()) if (p.status === "open" && p.shares > 0n) n++;
    return n;
  }

  isTradable(accountId: string): boolean {
    const a = this.accounts.get(accountId);
    return a !== undefined && TRADABLE_ACCOUNT_STATUSES.includes(a.status);
  }

  /**
   * The action matrix and its conditions against the live state; throws for a disabled action or a missing kill-switch
   * confirmation.
   */
  ensureAllowed(
    action: BotAction,
    rt: BotRuntime,
    opts: { confirmKillSwitch?: boolean; market?: MarketRuntime } = {},
  ): void {
    const s = rt.state;
    const m = this.liveMetrics(rt);
    const bot = {
      archived: s.archived,
      status: s.status,
      metrics: { cash: toDec(s.acct.cash), pendingRedemption: toDec(s.acct.pendingRedemption) },
    } as unknown as Bot;
    const acc = this.accounts.get(s.accountId);
    const account = acc ? ({ status: acc.status } as Account) : undefined;
    const av = getActionAvailability(
      action,
      {
        bot,
        account,
        openPositions: this.openPositionsCount(rt),
        stopLossBreached: isStopLossHit(rt.stopLoss, m.totalPnl, s.acct.peakCapital),
        ...(opts.market ? { market: { status: opts.market.status } as Market } : {}),
      },
      this.killSwitchActive,
    );
    if (!av.enabled) throw unavailable(av.reason ?? "Not available");
    if (av.needsKillSwitchConfirm && opts.confirmKillSwitch !== true) {
      throw new ApiError("KILL_SWITCH_CONFIRM_REQUIRED", "Kill switch is active — confirm to start the bot anyway");
    }
  }
}

type ActivityKind = "system" | "trade" | "risk" | "config" | "balance" | "ledger" | "error";
const ACTIVITY_CATEGORIES: ReadonlySet<LogCategory> = new Set(["SYSTEM", "TRADE", "RISK", "CONFIG", "BALANCE"]);
