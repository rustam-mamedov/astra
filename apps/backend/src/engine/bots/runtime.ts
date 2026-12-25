/**
 * BotRuntime: hosts one bot's strategy instance on the engine thread — the SDK context,
 * the timers, the seeded PRNG and the guarded dispatch of callbacks.
 *
 * - Every callback runs in `try/catch`: a throw puts only this bot into `error` (`host.fail`). The callback time
 *   is measured on the monotonic clock; over `CALLBACK_BUDGET_NS` → `host.slow` (counter + WARN ≤ 1 / min),
 *   `SLOW_STREAK_LIMIT` overruns in a row → `error`.
 * - Events caused by the strategy's own calls (a synchronous risk-gate rejection of `place()`, …) are not delivered
 *   re-entrantly: they wait in a queue that is drained right after the current callback (`MAX_DRAIN` events at most,
 *   more is a feedback loop → `error`).
 * - Intents are handed to the host during the callback; the host flushes them to the router right after it
 *   (`host.afterCallback`), before the event reaches the next bot.
 * - A new strategy instance is created on every Start / Resume (the config takes effect then) and dropped
 *   after `onStop`; calls through the context of a dropped instance are ignored.
 */
import { ONE, divRound, price, shares, usd } from "@astra/shared";
import type { Scheduler, TimerHandle } from "../core/clock.js";
import type { PaperLane } from "../core/paper-lane.js";
import type { MarketRuntime, BotState } from "../model.js";
import { compileRiskLimits, type RiskLimits } from "../risk/gate.js";
import { freeCash, freeShares, isFinalStatus } from "../risk/reserves.js";
import { parseStopLoss, type StopLossRule } from "../accounting/stop-loss.js";
import type {
  BookView,
  FeedView,
  LogLevel,
  MarketInfo,
  OrderIntent,
  OrderView,
  PositionView,
  StrategyContext,
  StrategyDefinition,
  StrategyInstance,
} from "../strategy-sdk/types.js";

/** Strategy callback budget per bot per event. */
export const CALLBACK_BUDGET_NS = 500_000n;
/** Overruns in a row that put the bot into `error`. */
export const SLOW_STREAK_LIMIT = 100;
/** Events queued by one callback chain before it counts as a feedback loop. */
export const MAX_DRAIN = 1_000;
/** Timers one strategy instance may have pending. */
export const MAX_TIMERS = 1_000;

/** What a runtime needs from the trading core. */
export interface RuntimeHost {
  readonly scheduler: Scheduler;
  /** A paper bot's market data and timers wait here for the live work (absent: delivered at once). */
  readonly paperLane?: PaperLane;
  now(): number;
  mono(): bigint;
  book(tokenId: string): BookView | undefined;
  /** Reads a feed value; the first read of a key subscribes the bot to it. */
  feed(rt: BotRuntime, source: string, symbol: string): FeedView | undefined;
  place(rt: BotRuntime, intent: OrderIntent): string;
  cancel(rt: BotRuntime, clientOrderId: string): void;
  cancelAll(rt: BotRuntime, tokenId: string | undefined): void;
  prepare(rt: BotRuntime, intent: OrderIntent): string;
  submit(rt: BotRuntime, handle: string): string;
  log(
    botId: string,
    level: LogLevel,
    category: "STRATEGY" | "MARKET",
    message: string,
    context?: Record<string, unknown>,
  ): void;
  /** The strategy threw (or looped): the bot goes to `error`. */
  fail(rt: BotRuntime, message: string, err: unknown): void;
  /** A callback took `ns` > budget; `streak` overruns in a row. */
  slow(rt: BotRuntime, callback: string, ns: bigint, streak: number): void;
  /** Every completed callback's time (`strategy_callback` latency). */
  timed?(rt: BotRuntime, ns: bigint): void;
  /** Runs after every outermost callback of this bot (flushes its intents). */
  afterCallback(rt: BotRuntime): void;
}

export type StrategyEvent = keyof Omit<StrategyInstance, "onStart" | "onStop">;

export function marketInfoOf(m: MarketRuntime): MarketInfo {
  return {
    marketId: m.id,
    title: m.title,
    seriesId: m.seriesId,
    outcomes: m.tokens.map((t) => ({ outcome: t.outcome, tokenId: t.tokenId })),
    tickSize: price(m.tickSize),
    minOrderSize: shares(m.minOrderSize),
    negRisk: m.negRisk,
    startDate: m.startDate,
    endDate: m.endDate,
    status: m.status,
    acceptingOrders: m.acceptingOrders,
    winningOutcome: m.winningOutcome,
  };
}

/** mulberry32 over a 32-bit FNV-1a hash of the bot id: deterministic per bot, never for money. */
function prng(seed: string): () => number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193);
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class BotRuntime {
  limits: RiskLimits;
  stopLoss: StopLossRule | null;
  /** Current markets (a series resolves to its open window) as the strategy sees them. */
  markets: MarketInfo[] = [];
  /** Market ids of `markets` and the tokens of those markets. */
  readonly marketIds = new Set<string>();
  readonly tokens = new Set<string>();
  /** Feed keys (`source|symbol`) this bot reads. */
  readonly feeds = new Set<string>();

  private instance: StrategyInstance | null = null;
  private gen = 0;
  private readonly timers = new Map<string, TimerHandle>();
  private readonly random: () => number;
  private depth = 0;
  private readonly queue: (() => void)[] = [];
  /**
   * Trading schedule. `quiet`: a BUY of the current top-level callback (or the rejection being delivered)
   * was refused as off-hours — the strategy's INFO / WARN lines go to DEBUG until the callback ends.
   */
  quiet = false;
  /** Off-hours BUYs refused since the current block started (logged when entries are allowed again). */
  scheduleBlocked = 0;
  /** The schedule's state at the last equity tick; `null` while not running / without a schedule (core.ts). */
  scheduleOpen: boolean | null = null;
  /** A real start / resume / restore happened: the first evaluation logs "Started outside trading hours". */
  scheduleStarted = false;
  /** Budget operations whose write is not committed yet, oldest first (see `TradingCore.ledger`). */
  readonly unsavedLedger: { peakBefore: bigint }[] = [];
  private slowStreak = 0;

  constructor(
    readonly state: BotState,
    private readonly host: RuntimeHost,
  ) {
    this.limits = compileRiskLimits(state.risk);
    this.stopLoss = parseStopLoss(state.risk.stopLoss);
    this.random = prng(state.id);
  }

  get id(): string {
    return this.state.id;
  }

  get active(): boolean {
    return this.instance !== null;
  }

  /** Inside a strategy callback of this bot (intents are being collected). */
  get inCallback(): boolean {
    return this.depth > 0;
  }

  /** Risk settings changed (applies to the gate at once; the stop-loss too). */
  refreshRisk(): void {
    this.limits = compileRiskLimits(this.state.risk);
    this.stopLoss = parseStopLoss(this.state.risk.stopLoss);
  }

  setMarkets(markets: readonly MarketRuntime[]): void {
    this.markets = markets.map(marketInfoOf);
    this.marketIds.clear();
    this.tokens.clear();
    for (const m of markets) {
      this.marketIds.add(m.id);
      for (const t of m.tokens) this.tokens.add(t.tokenId);
    }
  }

  /** Replaces the view of one market (tick size / status change) without touching the set. */
  updateMarket(m: MarketRuntime): void {
    const i = this.markets.findIndex((x) => x.marketId === m.id);
    if (i >= 0) this.markets[i] = marketInfoOf(m);
  }

  /**
   * Creates a fresh instance and runs `onStart`. Returns `false` when `create` / `onStart` threw (the host was told
   * through `fail`).
   */
  start<P>(def: StrategyDefinition<P>, params: P): boolean {
    this.stopInstance(false);
    const gen = ++this.gen;
    this.slowStreak = 0;
    const ctx = this.context(params, gen);
    const created = this.guard("create", () => {
      this.instance = def.create(ctx);
    });
    if (!created || this.instance === null) {
      this.instance = null;
      return false;
    }
    return this.dispatch("onStart", (i) => i.onStart?.());
  }

  /** Runs `onStop` (when `notify`) and drops the instance, its timers and its queued events. */
  stopInstance(notify = true): void {
    if (this.instance !== null && notify) this.dispatch("onStop", (i) => i.onStop?.());
    this.instance = null;
    this.gen++;
    for (const h of this.timers.values()) this.host.scheduler.cancel(h);
    this.timers.clear();
    this.queue.length = 0;
  }

  /**
   * Delivers an event to the strategy: at once, or — while a callback of this bot is running — right after it.
   * Returns `false` when the strategy failed.
   */
  deliver(name: StrategyEvent, call: (i: StrategyInstance) => void, quiet = false): boolean {
    if (this.instance === null) return true;
    if (this.depth > 0) {
      const gen = this.gen;
      this.queue.push(() => {
        if (this.gen === gen) this.run(name, call, quiet);
      });
      return true;
    }
    return this.dispatch(name, call, quiet);
  }

  /**
   * Market data and timers: a paper bot's go through the paper lane, live first. Dropped when the
   * instance changed meanwhile, like the events queued behind a callback.
   */
  deliverData(name: StrategyEvent, call: (i: StrategyInstance) => void): void {
    const lane = this.host.paperLane;
    if (lane === undefined || this.state.mode !== "paper" || lane.running) {
      this.deliver(name, call);
      return;
    }
    const gen = this.gen;
    lane.defer(() => {
      if (this.gen === gen) this.deliver(name, call);
    });
  }

  private dispatch(name: string, call: (i: StrategyInstance) => void, quiet = false): boolean {
    if (!this.run(name, call, quiet)) return false;
    let n = 0;
    while (this.queue.length > 0) {
      if (++n > MAX_DRAIN) {
        this.queue.length = 0;
        this.host.fail(this, "Strategy error: too many events in one callback chain", new Error("event loop"));
        return false;
      }
      this.queue.shift()!();
      if (this.instance === null) {
        this.queue.length = 0;
        return false;
      }
    }
    return true;
  }

  /** One guarded, timed callback; intents it produced are flushed right after. */
  private run(name: string, call: (i: StrategyInstance) => void, quiet = false): boolean {
    const inst = this.instance;
    if (inst === null) return false;
    return this.guard(name, () => call(inst), quiet);
  }

  private guard(name: string, fn: () => void, quiet = false): boolean {
    if (this.depth === 0) this.quiet = quiet;
    try {
      return this.guarded(name, fn);
    } finally {
      if (this.depth === 0) this.quiet = false;
    }
  }

  private guarded(name: string, fn: () => void): boolean {
    const t0 = this.host.mono();
    this.depth++;
    try {
      fn();
    } catch (err) {
      this.depth--;
      this.instance = null;
      this.gen++;
      // `fail` halts the bot first: intents of the failed callback still in the outbox are dropped by the flush.
      this.host.fail(this, `Strategy error in ${name}: ${err instanceof Error ? err.message : String(err)}`, err);
      if (this.depth === 0) this.host.afterCallback(this);
      return false;
    }
    this.depth--;
    const ns = this.host.mono() - t0;
    this.host.timed?.(this, ns);
    if (this.depth === 0) this.host.afterCallback(this);
    if (ns > CALLBACK_BUDGET_NS) {
      this.slowStreak++;
      this.host.slow(this, name, ns, this.slowStreak);
      if (this.slowStreak >= SLOW_STREAK_LIMIT && this.instance !== null) {
        this.host.fail(
          this,
          `Strategy error: callback budget exceeded ${SLOW_STREAK_LIMIT} times in a row`,
          new Error("callback budget"),
        );
        return false;
      }
    } else {
      this.slowStreak = 0;
    }
    return true;
  }

  private context<P>(params: P, gen: number): StrategyContext<P> {
    const host = this.host;
    const bot = this.state;
    const live = () => this.gen === gen && this.instance !== null;
    // During `create` the instance is not set yet: calls are allowed while the generation is current.
    const current = () => this.gen === gen;
    const ctx: StrategyContext<P> = {
      botId: bot.id,
      params,
      now: () => host.now(),
      random: () => this.random(),
      markets: () => this.markets,
      book: (tokenId) => host.book(tokenId),
      feed: (source, symbol) => host.feed(this, source, symbol),
      position: (tokenId) => positionView(bot, tokenId),
      positions: () => {
        const out: PositionView[] = [];
        for (const t of bot.positions.keys()) {
          const v = positionView(bot, t);
          if (v) out.push(v);
        }
        return out;
      },
      openOrders: (tokenId) => {
        const out: OrderView[] = [];
        for (const o of bot.orders.values()) {
          if (isFinalStatus(o.status) || (tokenId !== undefined && o.tokenId !== tokenId)) continue;
          out.push({
            clientOrderId: o.id,
            tokenId: o.tokenId,
            side: o.side,
            type: o.type,
            tif: o.tif,
            price: price(o.price),
            size: shares(o.size),
            amount: o.amount === null ? null : usd(o.amount),
            filled: shares(o.filled),
            postOnly: o.postOnly,
            status:
              o.status === "partially_filled" ||
              (o.status === "pending_cancel" && o.statusBeforeCancel === "partially_filled")
                ? "partially_filled"
                : "open",
            createdAt: o.createdAt,
          });
        }
        return out;
      },
      cash: () => usd(freeCash(bot)),
      place: (intent) => (current() ? host.place(this, intent) : ""),
      cancel: (id) => {
        if (live()) host.cancel(this, id);
      },
      cancelAll: (tokenId) => {
        if (live()) host.cancelAll(this, tokenId);
      },
      prepare: (intent) => (current() ? host.prepare(this, intent) : ""),
      submit: (handle) => (live() ? host.submit(this, handle) : ""),
      setTimer: (id, delayMs) => {
        if (!current()) return;
        const prev = this.timers.get(id);
        if (prev) host.scheduler.cancel(prev);
        else if (this.timers.size >= MAX_TIMERS) throw new Error(`too many timers (${MAX_TIMERS})`);
        const h = host.scheduler.after(Math.max(0, delayMs), () => {
          this.timers.delete(id);
          if (this.gen === gen) this.deliverData("onTimer", (i) => i.onTimer?.(id));
        });
        this.timers.set(id, h);
      },
      clearTimer: (id) => {
        const h = this.timers.get(id);
        if (h) {
          host.scheduler.cancel(h);
          this.timers.delete(id);
        }
      },
      log: (level, category, message, context) => {
        if (!current()) return;
        // Off-hours retry chatter is kept, but at DEBUG (hidden by default, droppable); ERROR never.
        const lvl = this.quiet && level !== "ERROR" ? "DEBUG" : level;
        host.log(bot.id, lvl, category === "MARKET" ? "MARKET" : "STRATEGY", String(message), context);
      },
    };
    return ctx;
  }
}

function positionView(bot: BotState, tokenId: string): PositionView | undefined {
  const p = bot.positions.get(tokenId);
  if (!p || p.status !== "open" || p.shares <= 0n) return undefined;
  const free = freeShares(bot, tokenId);
  return {
    tokenId: p.tokenId,
    marketId: p.marketId,
    outcome: p.outcome,
    shares: shares(p.shares),
    freeShares: shares(free > 0n ? free : 0n),
    costBasis: usd(p.costBasis),
    avgPrice: price(divRound(p.costBasis * ONE, p.shares, "halfEven")),
    realizedPnl: usd(p.realizedPnl),
  };
}
