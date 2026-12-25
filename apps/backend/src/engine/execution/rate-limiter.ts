/**
 * Per-account rate limiter, the last step before an order leaves the engine. Two local token buckets mirror the venue's
 * per-signer buckets (`order`, `cancel`): Standard tier until the first response, then `Poly-RateLimit-Tier`
 * picks the tier and `-Remaining` clamps the local count — the limiter never grants more than the venue reported.
 *
 * Fairness: each bucket has a priority lane (cancels, closing SELLs) served strictly before its normal lane.
 * Inside a lane every bot has a FIFO queue and tokens go to the bot with the smallest virtual time (start-time fair
 * queuing): serving a bot advances its virtual time by the tokens spent; a bot whose queue becomes non-empty and is
 * not ahead of the lane is rebased to the lane's virtual time and joins the current round first (idle bots bank
 * nothing, a quiet bot does not wait for a whole round). Otherwise ties go to the least recently served bot. With
 * equal costs this is plain round-robin; with batches (cost N) it is round-robin in tokens: every bot with a queue
 * gets ≥ 1/N of the budget, a noisy bot gets more only when nobody else waits. The selected head waits for its full
 * cost (a batch is never starved by singles of other bots).
 *
 * Headroom: a grant to a bot that keeps a backlog in the bucket leaves `IDLE_RESERVE` tokens per known bot
 * with nothing queued there, so a saturating bot cannot drain the bucket to zero and the next order of a quiet bot
 * within its share goes out at once instead of waiting a refill interval. The reserve only delays the noisy bot once:
 * after it is built the whole refill goes to it (the free remainder). Known bots = bots that requested since their
 * last `removeBot`.
 *
 * Hot path: `request()` is synchronous, O(active bots of the lane) and allocation-free on the fast path;
 * queued requests use pooled nodes. One `Scheduler` timer per limiter covers the next refill and the next deadline.
 */
import type { RateLimitInfo } from "../../venues/transport.js";
import type { Clock, Scheduler, TimerHandle } from "../core/clock.js";
import type { AccountRateLimiter, RateBucket, RateRequest } from "../ports.js";

export interface BucketLimits {
  /** Tokens per second. */
  rate: number;
  /** Capacity (burst). */
  burst: number;
}

export interface RateTier {
  order: BucketLimits;
  cancel: BucketLimits;
}

/** The venue's published per-signer tiers, keyed by the lower-cased `Poly-RateLimit-Tier` value. */
const RATE_TIERS: Readonly<Record<string, RateTier>> = {
  standard: { order: { rate: 40, burst: 60 }, cancel: { rate: 80, burst: 120 } },
  elite: { order: { rate: 600, burst: 900 }, cancel: { rate: 1200, burst: 1800 } },
};

const DEFAULT_RATE_TIER = "standard";

/** Tokens held back per idle known bot (capped at half the burst and at `burst − cost`, so nothing deadlocks). */
const IDLE_RESERVE = 1;

/** Float slack of the continuous refill (tokens / ms). */
const EPS = 1e-6;
const NODE_POOL_MAX = 1024;

/** A queued request; pooled. `deadline` is `Infinity` for requests that never expire. */
interface Node {
  req: RateRequest | null;
  cost: number;
  deadline: number;
  owner: BotLane | null;
  prev: Node | null;
  next: Node | null;
  /** Index in the expiry heap, −1 when not in it. */
  heapIdx: number;
}

/** One bot's FIFO in one lane. */
interface BotLane {
  readonly bot: BotQueues;
  /** 0 = order, 1 = cancel. */
  readonly bi: number;
  readonly lane: Lane;
  head: Node | null;
  tail: Node | null;
  size: number;
  /** Virtual time: tokens served, rebased on activation. */
  vt: number;
  /** Activation / last-served order (tie-break: least recently served first). */
  seq: number;
  /** Index in `lane.active`, −1 while the queue is empty. */
  activeIdx: number;
}

interface Lane {
  /** Bots with a non-empty queue in this lane. */
  readonly active: BotLane[];
  /** Start tag of the last grant (monotone). */
  vtime: number;
  /** Served / activated-behind order; `fresh` (far below `seq`) puts bots joining a round before its waiting bots. */
  seq: number;
  fresh: number;
}

interface Bucket {
  readonly name: RateBucket;
  rate: number;
  burst: number;
  /** Local count (negative after a clamp below what was already granted); refilled lazily at `last`. */
  tokens: number;
  last: number;
  readonly priority: Lane;
  readonly normal: Lane;
  queued: number;
  /** Bots with something queued in this bucket (either lane). */
  activeBots: number;
  dispatching: boolean;
}

interface BotQueues {
  readonly id: string;
  /** [order/priority, order/normal, cancel/priority, cancel/normal]. */
  readonly lanes: BotLane[];
  /** Queued per bucket [order, cancel]. */
  readonly queued: [number, number];
  /** `removeBot` was called; the state lives on while cancels drain. */
  removed: boolean;
}

export interface TokenBucketRateLimiterOptions {
  /** Initial tier (default Standard). */
  tier?: string;
  /** `run` / `expire` of a queued request threw; the limiter keeps going. */
  onError?: (err: unknown) => void;
}

function newBucket(name: RateBucket, limits: BucketLimits, now: number): Bucket {
  return {
    name,
    rate: limits.rate,
    burst: limits.burst,
    tokens: limits.burst,
    last: now,
    priority: { active: [], vtime: 0, seq: 0, fresh: Number.MIN_SAFE_INTEGER },
    normal: { active: [], vtime: 0, seq: 0, fresh: Number.MIN_SAFE_INTEGER },
    queued: 0,
    activeBots: 0,
    dispatching: false,
  };
}

function tierOf(name: string): RateTier | undefined {
  const key = name.trim().toLowerCase();
  return Object.hasOwn(RATE_TIERS, key) ? RATE_TIERS[key] : undefined;
}

/** `AccountRateLimiter` of one account (one signer). */
export class TokenBucketRateLimiter implements AccountRateLimiter {
  private readonly order: Bucket;
  private readonly cancel: Bucket;
  private readonly buckets: readonly Bucket[];
  private readonly bots = new Map<string, BotQueues>();
  /** Known (not removed) bots. */
  private known = 0;
  /** Min-heap of queued nodes with a deadline. */
  private readonly heap: Node[] = [];
  private readonly pool: Node[] = [];
  private readonly onError: (err: unknown) => void;
  private tierName: string;
  private pausedUntil = -Infinity;
  private timer: TimerHandle | null = null;
  private timerDue = Infinity;
  private stopped = false;

  constructor(
    private readonly clock: Clock,
    private readonly scheduler: Scheduler,
    opts: TokenBucketRateLimiterOptions = {},
  ) {
    const name = (opts.tier ?? DEFAULT_RATE_TIER).trim().toLowerCase();
    const tier = tierOf(name);
    if (!tier) throw new Error(`rate limiter: unknown tier "${opts.tier}"`);
    this.tierName = name;
    const now = clock.now();
    this.order = newBucket("order", tier.order, now);
    this.cancel = newBucket("cancel", tier.cancel, now);
    this.buckets = [this.order, this.cancel];
    this.onError = opts.onError ?? (() => {});
  }

  /* ------------------------------------------------------------------ AccountRateLimiter */

  request(req: RateRequest): void {
    if (this.stopped) {
      req.expire();
      return;
    }
    const b = req.bucket === "order" ? this.order : this.cancel;
    const cost = req.cost;
    // A request above the capacity could never run: the caller splits (orders ≤ 15, cancels by `cancelChunk()`).
    if (!(cost >= 1 && Number.isInteger(cost) && cost <= b.burst)) {
      throw new RangeError(`rate limiter: ${req.bucket} cost ${cost} outside 1..${b.burst}`);
    }
    const bot = this.botOf(req.botId);
    const bi = b === this.order ? 0 : 1;
    const now = this.clock.now();
    this.refill(b, now);
    if (
      now >= this.pausedUntil &&
      b.priority.active.length === 0 &&
      (req.lane === "priority" || b.normal.active.length === 0) &&
      b.tokens + EPS >= cost + (bot.queued[bi] > 0 ? this.reserve(b, cost) : 0)
    ) {
      b.tokens -= cost;
      req.run();
      return;
    }
    this.enqueue(req, bot, bi);
    this.dispatch(b, now);
    this.arm(now);
  }

  /** Takes tokens only when nothing of the bucket is queued (never jumps a queue). */
  tryAcquire(_botId: string, bucket: RateBucket, cost: number): boolean {
    if (this.stopped) return false;
    const b = bucket === "order" ? this.order : this.cancel;
    const now = this.clock.now();
    this.refill(b, now);
    if (now < this.pausedUntil || b.queued > 0 || b.tokens + EPS < cost) return false;
    b.tokens -= cost;
    return true;
  }

  /**
   * `Poly-RateLimit-Tier` (account-wide) switches both buckets to the tier of the table; an unknown tier keeps the
   * current limits. `-Remaining` clamps the bucket of the response down (never up). `-Reset` is not used: whole
   * seconds with unknown rounding would either over-grant or throttle, the tier rate drives the refill.
   */
  observe(bucket: RateBucket, info: RateLimitInfo): void {
    if (this.stopped) return;
    const now = this.clock.now();
    const upgraded = info.tier !== null && this.setTier(info.tier, now);
    if (info.remaining !== null) {
      const b = bucket === "order" ? this.order : this.cancel;
      this.refill(b, now);
      if (info.remaining < b.tokens) b.tokens = info.remaining;
    }
    if (upgraded) {
      this.dispatch(this.order, now);
      this.dispatch(this.cancel, now);
    }
    this.arm(now);
  }

  /**
   * 429 `Retry-After`: no grants on the account for `ms`; the local count restarts from 0 (what the venue refills
   * during the pause is what is available after it). Queued requests keep their deadlines, cancels wait.
   */
  retryAfter(ms: number): void {
    if (this.stopped) return;
    const now = this.clock.now();
    for (const b of this.buckets) {
      this.refill(b, now);
      if (b.tokens > 0) b.tokens = 0;
    }
    this.pausedUntil = Math.max(this.pausedUntil, now + Math.max(0, ms));
    this.arm(now);
  }

  /** Queued orders of the bot (both lanes) expire now; its cancels stay queued and run as usual. */
  removeBot(botId: string): void {
    const bot = this.bots.get(botId);
    if (!bot) return;
    if (!bot.removed) {
      bot.removed = true;
      this.known--;
    }
    for (let i = 0; i < 2; i++) {
      const bl = bot.lanes[i];
      while (bl.head) this.expireNode(bl.head);
    }
    if (bot.removed && bot.queued[0] + bot.queued[1] === 0 && this.bots.get(botId) === bot) this.bots.delete(botId);
    if (this.stopped) return;
    const now = this.clock.now();
    for (const b of this.buckets) {
      this.refill(b, now);
      this.dispatch(b, now);
    }
    this.arm(now);
  }

  queued(bucket?: RateBucket): number {
    if (bucket === "order") return this.order.queued;
    if (bucket === "cancel") return this.cancel.queued;
    return this.order.queued + this.cancel.queued;
  }

  /** Engine shutdown: the timer is cancelled and queued requests are dropped without callbacks. */
  stop(): void {
    this.stopped = true;
    this.scheduler.cancel(this.timer);
    this.timer = null;
    this.timerDue = Infinity;
    this.heap.length = 0;
    this.bots.clear();
    this.known = 0;
    for (const b of this.buckets) {
      b.priority.active.length = 0;
      b.normal.active.length = 0;
      b.queued = 0;
      b.activeBots = 0;
    }
  }

  /* ------------------------------------------------------------------ introspection (metrics, callers) */

  /** Current tier key (`standard`, `elite`). */
  tier(): string {
    return this.tierName;
  }

  limits(bucket: RateBucket): BucketLimits {
    const b = bucket === "order" ? this.order : this.cancel;
    return { rate: b.rate, burst: b.burst };
  }

  /** Whole tokens in the local bucket now (ignores queues, headroom and the pause). */
  available(bucket: RateBucket): number {
    const b = bucket === "order" ? this.order : this.cancel;
    this.refill(b, this.clock.now());
    return Math.max(0, Math.floor(b.tokens + EPS));
  }

  /** Ids per `DELETE /orders`: `min(1000, cancel burst / 2)` (Standard → 60). */
  cancelChunk(): number {
    return Math.min(1000, Math.floor(this.cancel.burst / 2));
  }

  /* ------------------------------------------------------------------ buckets */

  private refill(b: Bucket, now: number): void {
    const dt = now - b.last;
    if (dt > 0 && b.tokens < b.burst) {
      const t = b.tokens + (dt * b.rate) / 1000;
      b.tokens = t < b.burst ? t : b.burst;
    }
    b.last = now;
  }

  /** Headroom a grant of `cost` to a bot with a backlog must leave: `IDLE_RESERVE` per idle known bot. */
  private reserve(b: Bucket, cost: number): number {
    const idle = this.known - b.activeBots;
    if (idle <= 0) return 0;
    const cap = Math.min(Math.floor(b.burst / 2), b.burst - cost);
    const r = idle * IDLE_RESERVE;
    return r < cap ? r : cap;
  }

  /** Switches to a known tier; returns whether a limit went up. Tokens are never raised by a tier change. */
  private setTier(name: string, now: number): boolean {
    const tier = tierOf(name);
    const key = name.trim().toLowerCase();
    if (!tier || key === this.tierName) return false;
    this.tierName = key;
    let up = false;
    for (const [b, l] of [
      [this.order, tier.order],
      [this.cancel, tier.cancel],
    ] as const) {
      this.refill(b, now);
      if (l.rate > b.rate || l.burst > b.burst) up = true;
      b.rate = l.rate;
      b.burst = l.burst;
      if (b.tokens > b.burst) b.tokens = b.burst;
    }
    return up;
  }

  /* ------------------------------------------------------------------ queues */

  private botOf(id: string): BotQueues {
    let bot = this.bots.get(id);
    if (!bot) {
      bot = { id, lanes: [], queued: [0, 0], removed: false };
      for (let bi = 0; bi < 2; bi++) {
        const b = this.buckets[bi];
        for (const lane of [b.priority, b.normal]) {
          bot.lanes.push({ bot, bi, lane, head: null, tail: null, size: 0, vt: 0, seq: 0, activeIdx: -1 });
        }
      }
      this.bots.set(id, bot);
      this.known++;
    } else if (bot.removed) {
      bot.removed = false;
      this.known++;
    }
    return bot;
  }

  private enqueue(req: RateRequest, bot: BotQueues, bi: number): void {
    const b = this.buckets[bi];
    const bl = bot.lanes[bi * 2 + (req.lane === "priority" ? 0 : 1)];
    const n = this.pool.pop() ?? { req: null, cost: 0, deadline: 0, owner: null, prev: null, next: null, heapIdx: -1 };
    n.req = req;
    n.cost = req.cost;
    n.deadline = req.deadlineMs ?? Infinity;
    n.owner = bl;
    n.prev = bl.tail;
    n.next = null;
    if (bl.tail) bl.tail.next = n;
    else bl.head = n;
    bl.tail = n;
    bl.size++;
    b.queued++;
    if (bot.queued[bi]++ === 0) b.activeBots++;
    if (bl.activeIdx < 0) {
      const lane = bl.lane;
      // Not ahead of the lane → first in the current round; ahead (served more than its share) → keeps its place.
      if (bl.vt <= lane.vtime) {
        bl.vt = lane.vtime;
        bl.seq = lane.fresh++;
      } else {
        bl.seq = ++lane.seq;
      }
      bl.activeIdx = lane.active.length;
      lane.active.push(bl);
    }
    if (n.deadline !== Infinity) this.heapPush(n);
  }

  /** Bot of the lane with the smallest (virtual time, seq). */
  private select(lane: Lane): BotLane {
    const a = lane.active;
    let best = a[0];
    for (let i = 1; i < a.length; i++) {
      const c = a[i];
      if (c.vt < best.vt || (c.vt === best.vt && c.seq < best.seq)) best = c;
    }
    return best;
  }

  /** Grants queued heads while tokens allow; re-entrant calls (from `run` / `expire`) fall through to the outer loop. */
  private dispatch(b: Bucket, now: number): void {
    if (b.dispatching) return;
    b.dispatching = true;
    try {
      for (;;) {
        if (this.stopped || now < this.pausedUntil) return;
        const lane = b.priority.active.length > 0 ? b.priority : b.normal.active.length > 0 ? b.normal : null;
        if (!lane) return;
        const bl = this.select(lane);
        const n = bl.head as Node;
        // Nothing runs from the queue at / after its deadline; a head above a lowered capacity can never run.
        if (n.deadline <= now || n.cost > b.burst) {
          this.expireNode(n);
          continue;
        }
        if (b.tokens + EPS < n.cost + (bl.bot.queued[bl.bi] > 1 ? this.reserve(b, n.cost) : 0)) return;
        b.tokens -= n.cost;
        if (bl.vt > lane.vtime) lane.vtime = bl.vt;
        bl.vt += n.cost;
        bl.seq = ++lane.seq;
        const req = this.unlink(n);
        try {
          req.run();
        } catch (err) {
          this.onError(err);
        }
      }
    } finally {
      b.dispatching = false;
    }
  }

  private expireNode(n: Node): void {
    const req = this.unlink(n);
    try {
      req.expire();
    } catch (err) {
      this.onError(err);
    }
  }

  /** Removes a node from its queue, the heap and the counters; returns its request and recycles the node. */
  private unlink(n: Node): RateRequest {
    const bl = n.owner as BotLane;
    if (n.prev) n.prev.next = n.next;
    else bl.head = n.next;
    if (n.next) n.next.prev = n.prev;
    else bl.tail = n.prev;
    bl.size--;
    const b = this.buckets[bl.bi];
    b.queued--;
    const bot = bl.bot;
    if (--bot.queued[bl.bi] === 0) b.activeBots--;
    if (bl.size === 0) {
      const a = bl.lane.active;
      const last = a.pop() as BotLane;
      if (last !== bl) {
        a[bl.activeIdx] = last;
        last.activeIdx = bl.activeIdx;
      }
      bl.activeIdx = -1;
    }
    if (bot.removed && bot.queued[0] + bot.queued[1] === 0 && this.bots.get(bot.id) === bot) this.bots.delete(bot.id);
    if (n.heapIdx >= 0) this.heapRemove(n);
    const req = n.req as RateRequest;
    n.req = null;
    n.owner = null;
    n.prev = null;
    n.next = null;
    if (this.pool.length < NODE_POOL_MAX) this.pool.push(n);
    return req;
  }

  /* ------------------------------------------------------------------ timer */

  private readonly onTimer = (): void => {
    this.timer = null;
    this.timerDue = Infinity;
    if (this.stopped) return;
    const now = this.clock.now();
    const h = this.heap;
    while (h.length > 0 && h[0].deadline <= now) this.expireNode(h[0]);
    for (const b of this.buckets) {
      this.refill(b, now);
      this.dispatch(b, now);
    }
    this.arm(now);
  };

  /** Keeps the single timer at the earliest of: next deadline, end of the pause, refill for the waiting head. */
  private arm(now: number): void {
    if (this.stopped) return;
    let due = this.heap.length > 0 ? this.heap[0].deadline : Infinity;
    for (const b of this.buckets) {
      if (b.queued === 0) continue;
      if (now < this.pausedUntil) {
        if (this.pausedUntil < due) due = this.pausedUntil;
        continue;
      }
      this.refill(b, now);
      const bl = this.select(b.priority.active.length > 0 ? b.priority : b.normal);
      const cost = Math.min((bl.head as Node).cost, b.burst);
      const need = cost + (bl.bot.queued[bl.bi] > 1 ? this.reserve(b, cost) : 0) - b.tokens;
      // Whole ms, with a float slack; a timer a hair early just re-arms.
      const at = need <= EPS ? now : now + Math.ceil((need * 1000) / b.rate - EPS);
      if (at < due) due = at;
    }
    if (due >= this.timerDue) return;
    this.scheduler.cancel(this.timer);
    this.timerDue = due;
    this.timer = this.scheduler.at(due, this.onTimer);
  }

  /* ------------------------------------------------------------------ expiry heap (indexed min-heap by deadline) */

  private heapPush(n: Node): void {
    n.heapIdx = this.heap.length;
    this.heap.push(n);
    this.siftUp(n.heapIdx);
  }

  private heapRemove(n: Node): void {
    const h = this.heap;
    const i = n.heapIdx;
    const last = h.pop() as Node;
    n.heapIdx = -1;
    if (last === n) return;
    h[i] = last;
    last.heapIdx = i;
    this.siftUp(i);
    this.siftDown(last.heapIdx);
  }

  private siftUp(i: number): void {
    const h = this.heap;
    const n = h[i];
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (h[p].deadline <= n.deadline) break;
      h[i] = h[p];
      h[i].heapIdx = i;
      i = p;
    }
    h[i] = n;
    n.heapIdx = i;
  }

  private siftDown(i: number): void {
    const h = this.heap;
    const n = h[i];
    for (;;) {
      const l = 2 * i + 1;
      if (l >= h.length) break;
      const r = l + 1;
      const c = r < h.length && h[r].deadline < h[l].deadline ? r : l;
      if (h[c].deadline >= n.deadline) break;
      h[i] = h[c];
      h[i].heapIdx = i;
      i = c;
    }
    h[i] = n;
    n.heapIdx = i;
  }
}
