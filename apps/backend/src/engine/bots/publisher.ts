/**
 * UI events of the bots: the hot path only marks things dirty; a flush builds the DTOs and publishes one delta per
 * channel and kind (`orders` / `positions` / `trades` upserts, `logs`; `activity` items one by one). Deltas go out
 * right away (DEC-043): the first dirty mark arms a flush `UI_DELTA_MS` later, which only coalesces a burst.
 * `metrics` — and the open positions whose mark moved (`positionMark`) — are coalesced to ≤ 4 / s per bot by the
 * `UI_FLUSH_MS` tick; the metrics are mirrored into the Redis live snapshot (`bus/live.ts`), which the api overlays on
 * GET responses. Publishing is fire-and-forget: a Redis error never reaches the trading code. The events of a paper bot or a paper account are built and sent in the paper
 * lane (`UiLanes`), one task per bot or account, so a flush never holds a live event behind the paper bots' DTOs.
 */
import type {
  Account,
  ActivityItem,
  Bot,
  BotLog,
  BotMetrics,
  BudgetLedgerEntry,
  EquityPoint,
  Order,
  Position,
  Trade,
} from "@astra/shared";
import type { BusEvent } from "../../bus/envelope.js";
import type { AccountCash, LiveSnapshotWriter } from "../../bus/live.js";
import type { Scheduler, TimerHandle } from "../core/clock.js";

export const UI_FLUSH_MS = 100;
/** Delay of a delta after its first dirty mark: coalesces a burst, bounds the delta flushes at 50 / s. */
export const UI_DELTA_MS = 20;
/** Metrics of a bot at most every 250 ms (4 / s). */
export const METRICS_INTERVAL_MS = 250;

export interface UiEventSink {
  publish(channel: string, event: BusEvent["event"]): Promise<unknown>;
  /** The events of one flush together, in order (one Redis write); absent → one `publish` each. */
  publishMany?(items: readonly (readonly [string, BusEvent["event"]])[]): Promise<unknown>;
}

/** Lazily builds the DTOs at flush time (the engine state is the source of truth). */
export interface UiSource {
  bot(botId: string): Bot | undefined;
  metrics(botId: string): BotMetrics | undefined;
  order(botId: string, orderId: string): Order | undefined;
  position(botId: string, positionId: string): Position | undefined;
  /** Both sides of the account's balance in memory (live `unallocated`); `null`: not published. */
  cash(accountId: string): AccountCash | null;
  /** `Account` entity for the `account:<id>` channel; `undefined` → not published. */
  account?(accountId: string): Account | undefined;
}

/** Where the events of a paper bot / account are built (`PaperLane`); `undefined`: right away (live). */
export interface UiLanes {
  bot(botId: string): { run(fn: () => void): void } | undefined;
  account(accountId: string): { run(fn: () => void): void } | undefined;
}

interface BotDirty {
  bot: boolean;
  metrics: boolean;
  orders: Set<string>;
  positions: Set<string>;
  /** Open positions whose mark moved: re-published with the metrics, not as a delta. */
  marked: Set<string>;
  trades: Trade[];
  ledger: BudgetLedgerEntry[];
  equity: EquityPoint[];
  logs: BotLog[];
  activity: ActivityItem[];
  lastMetricsAt: number;
}

export class UiPublisher {
  private readonly dirty = new Map<string, BotDirty>();
  private readonly accounts = new Set<string>();
  private readonly prices = new Map<string, bigint>();
  private timer: TimerHandle | undefined;
  private soon: TimerHandle | undefined;
  private stopped = false;
  /** Bots / accounts whose flush waits in their lane. */
  private readonly queuedBots = new Set<string>();
  private readonly queuedAccounts = new Set<string>();
  /** Events of the flush in progress (`batch`), sent together at its end. */
  private out: [string, BusEvent["event"]][] | null = null;

  constructor(
    private readonly sink: UiEventSink,
    private readonly source: UiSource,
    private readonly live: LiveSnapshotWriter | null,
    private readonly scheduler: Scheduler,
    private readonly now: () => number,
    private readonly onError: (err: unknown) => void = () => {},
    private readonly lanes?: UiLanes,
  ) {}

  start(): void {
    this.stopped = false;
    this.arm();
  }

  /** Flushes what is pending and stops the timer. */
  stop(): void {
    this.stopped = true;
    this.scheduler.cancel(this.timer);
    this.scheduler.cancel(this.soon);
    this.timer = undefined;
    this.soon = undefined;
    this.flush(true);
  }

  bot(botId: string): void {
    this.of(botId).bot = true;
    this.delta();
  }

  metrics(botId: string): void {
    this.of(botId).metrics = true;
  }

  order(botId: string, orderId: string): void {
    this.of(botId).orders.add(orderId);
    this.delta();
  }

  position(botId: string, positionId: string): void {
    this.of(botId).positions.add(positionId);
    this.delta();
  }

  /** The mark of an open position moved: its `currentPrice` / unrealized PnL go out with the metrics (≤ 4 / s). */
  positionMark(botId: string, positionId: string): void {
    this.of(botId).marked.add(positionId);
  }

  trade(botId: string, t: Trade): void {
    this.of(botId).trades.push(t);
    this.delta();
  }

  ledger(botId: string, e: BudgetLedgerEntry): void {
    this.of(botId).ledger.push(e);
    this.delta();
  }

  equity(botId: string, p: EquityPoint): void {
    this.of(botId).equity.push(p);
    this.delta();
  }

  log(botId: string, l: BotLog): void {
    this.of(botId).logs.push(l);
    this.delta();
  }

  /** An item of the activity feed (the `activity` channel), sent with the bot's other events. */
  activity(botId: string, item: ActivityItem): void {
    this.of(botId).activity.push(item);
    this.delta();
  }

  /** The account's `unallocated` changed (bot cash moved). */
  account(accountId: string): void {
    this.accounts.add(accountId);
    this.delta();
  }

  /** Mark price of a token for the live snapshot. */
  price(tokenId: string, mark: bigint): void {
    this.prices.set(tokenId, mark);
  }

  /** No bot holds the token any more: its live mark is withdrawn. */
  dropPrice(tokenId: string): void {
    this.prices.delete(tokenId);
    this.live?.dropPrice(tokenId);
  }

  /** Stops publishing a bot (deleted): pending events are dropped. */
  drop(botId: string): void {
    this.dirty.delete(botId);
    this.live?.dropBot(botId);
  }

  /** Publishes everything dirty; `force` ignores the metrics interval (and the lanes: all of it right away). */
  flush(force = false): void {
    this.batch(() => this.flushNow(force));
  }

  private flushNow(force: boolean): void {
    const now = this.now();
    for (const [botId, d] of this.dirty) {
      const lane = force ? undefined : this.lanes?.bot(botId);
      if (!lane) this.flushBot(botId, d, now, force);
      else if (!this.queuedBots.has(botId)) {
        this.queuedBots.add(botId);
        lane.run(() => {
          this.queuedBots.delete(botId);
          const q = this.dirty.get(botId);
          if (q && !this.stopped) this.sliceBatch(() => this.flushBot(botId, q, this.now(), false));
        });
      }
    }
    for (const accountId of this.accounts) {
      const lane = force ? undefined : this.lanes?.account(accountId);
      if (!lane) this.flushAccount(accountId);
      else if (!this.queuedAccounts.has(accountId)) {
        this.queuedAccounts.add(accountId);
        lane.run(() => {
          this.queuedAccounts.delete(accountId);
          if (!this.stopped) this.sliceBatch(() => this.flushAccount(accountId));
        });
      }
    }
    this.accounts.clear();
    for (const [tokenId, mark] of this.prices) this.live?.price(tokenId, mark);
    this.prices.clear();
  }

  private flushBot(botId: string, d: BotDirty, now: number, force: boolean): void {
    const ch = `bot:${botId}`;
    if (d.bot) {
      d.bot = false;
      const bot = this.source.bot(botId);
      if (bot) {
        this.send(ch, { type: "bot", bot });
        // The `bot` event carries the metrics: they count as published.
        d.metrics = false;
        d.lastMetricsAt = now;
        this.live?.bot(botId, bot.metrics);
      }
    }
    if (d.orders.size > 0) {
      const upsert = collect(d.orders, (id) => this.source.order(botId, id));
      if (upsert.length > 0) this.send(ch, { type: "orders", botId, upsert });
    }
    if (d.positions.size > 0) {
      for (const id of d.positions) d.marked.delete(id);
      const upsert = collect(d.positions, (id) => this.source.position(botId, id));
      if (upsert.length > 0) this.send(ch, { type: "positions", botId, upsert });
    }
    if (d.trades.length > 0) this.send(ch, { type: "trades", botId, upsert: d.trades.splice(0) });
    for (const entry of d.ledger.splice(0)) this.send(ch, { type: "ledger", botId, entry });
    for (const point of d.equity.splice(0)) this.send(ch, { type: "equity", botId, point });
    if (d.logs.length > 0) this.send(`bot:${botId}:logs`, { type: "logs", botId, logs: d.logs.splice(0) });
    for (const item of d.activity.splice(0)) this.send("activity", { type: "activity", item });
    if ((d.metrics || d.marked.size > 0) && (force || now - d.lastMetricsAt >= METRICS_INTERVAL_MS)) {
      d.lastMetricsAt = now;
      if (d.marked.size > 0) {
        const upsert = collect(d.marked, (id) => this.source.position(botId, id));
        if (upsert.length > 0) this.send(ch, { type: "positions", botId, upsert });
      }
      if (d.metrics) {
        d.metrics = false;
        const metrics = this.source.metrics(botId);
        if (metrics) {
          this.send(ch, { type: "metrics", botId, metrics });
          this.live?.bot(botId, metrics);
        }
      }
    }
    if (!d.metrics && isEmpty(d) && now - d.lastMetricsAt >= METRICS_INTERVAL_MS) this.dirty.delete(botId);
  }

  private flushAccount(accountId: string): void {
    const cash = this.source.cash(accountId);
    if (cash) this.live?.account(accountId, cash);
    const account = this.source.account?.(accountId);
    if (account) this.send(`account:${accountId}`, { type: "account", account });
  }

  private of(botId: string): BotDirty {
    let d = this.dirty.get(botId);
    if (!d) {
      d = {
        bot: false,
        metrics: false,
        orders: new Set(),
        positions: new Set(),
        marked: new Set(),
        trades: [],
        ledger: [],
        equity: [],
        logs: [],
        activity: [],
        lastMetricsAt: 0,
      };
      this.dirty.set(botId, d);
    }
    return d;
  }

  private send(channel: string, event: BusEvent["event"]): void {
    if (this.out) this.out.push([channel, event]);
    else this.sink.publish(channel, event).catch(this.onError);
  }

  /** Runs `fn` with its events collected, then sends them in one go (nested: they join the outer batch). */
  private batch(fn: () => void): void {
    if (this.out) return fn();
    const out: [string, BusEvent["event"]][] = [];
    this.out = out;
    try {
      fn();
    } finally {
      this.out = null;
      this.emit(out);
    }
  }

  /**
   * A lane task: its events join those of the other tasks of the same slice and go out when the slice ends (a
   * microtask), one Redis write for the paper bots of a slice instead of one per bot.
   */
  private sliceBatch(fn: () => void): void {
    if (!this.out) {
      const out: [string, BusEvent["event"]][] = [];
      this.out = out;
      queueMicrotask(() => {
        if (this.out === out) this.out = null;
        this.emit(out);
      });
    }
    fn();
  }

  private emit(out: readonly [string, BusEvent["event"]][]): void {
    if (out.length === 1) this.sink.publish(out[0]![0], out[0]![1]).catch(this.onError);
    else if (out.length > 1) {
      if (this.sink.publishMany) this.sink.publishMany(out).catch(this.onError);
      else for (const [ch, ev] of out) this.sink.publish(ch, ev).catch(this.onError);
    }
  }

  /** A delta is pending: flush it shortly (metrics stay on their own interval). */
  private delta(): void {
    if (this.stopped || this.soon) return;
    this.soon = this.scheduler.after(UI_DELTA_MS, () => {
      this.soon = undefined;
      try {
        this.flush();
      } catch (err) {
        this.onError(err);
      }
    });
  }

  private arm(): void {
    if (this.stopped) return;
    this.timer = this.scheduler.after(UI_FLUSH_MS, () => {
      try {
        this.flush();
      } catch (err) {
        this.onError(err);
      }
      this.arm();
    });
  }
}

function collect<T>(ids: Set<string>, build: (id: string) => T | undefined): T[] {
  const out: T[] = [];
  for (const id of ids) {
    const v = build(id);
    if (v !== undefined) out.push(v);
  }
  ids.clear();
  return out;
}

const isEmpty = (d: BotDirty) =>
  !d.bot &&
  d.orders.size === 0 &&
  d.positions.size === 0 &&
  d.marked.size === 0 &&
  d.trades.length === 0 &&
  d.ledger.length === 0 &&
  d.equity.length === 0 &&
  d.logs.length === 0 &&
  d.activity.length === 0;
