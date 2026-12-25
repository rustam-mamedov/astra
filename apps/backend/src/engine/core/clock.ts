/**
 * Engine clock and scheduler. `now()` is wall time (epoch ms) for business logic; `mono()` is the
 * monotonic clock (`process.hrtime.bigint()`, ns) for latency segments. The scheduler keeps every engine timer
 * (bot timers, retries, flushes) in one min-heap behind a single `setTimeout` for the earliest due time.
 */

export interface Clock {
  /** Epoch ms. */
  now(): number;
  /** Monotonic ns. */
  mono(): bigint;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  mono: () => process.hrtime.bigint(),
};

export interface TimerHandle {
  readonly id: number;
}

interface Entry extends TimerHandle {
  due: number;
  seq: number;
  fn: () => void;
  cancelled: boolean;
}

/** The longest `setTimeout`: Node fires a longer one after 1 ms. `fire` finds nothing due and arms the rest of the wait. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** Callback errors are reported, never thrown into the timer loop. */
export type SchedulerErrorHandler = (err: unknown) => void;

export class Scheduler {
  private readonly heap: Entry[] = [];
  private nextId = 1;
  private seq = 0;
  private timer: NodeJS.Timeout | undefined;
  private armedFor = Infinity;
  private stopped = false;
  private live = 0;

  constructor(
    private readonly clock: Clock,
    private readonly onError: SchedulerErrorHandler = () => {},
  ) {}

  /** Number of pending (not cancelled) timers. */
  get size(): number {
    return this.live;
  }

  at(dueMs: number, fn: () => void): TimerHandle {
    const e: Entry = { id: this.nextId++, due: dueMs, seq: this.seq++, fn, cancelled: false };
    this.push(e);
    this.live++;
    if (dueMs < this.armedFor) this.arm();
    return e;
  }

  after(delayMs: number, fn: () => void): TimerHandle {
    return this.at(this.clock.now() + Math.max(0, delayMs), fn);
  }

  cancel(h: TimerHandle | undefined | null): void {
    const e = h as Entry | undefined | null;
    if (!e || e.cancelled) return;
    e.cancelled = true;
    this.live--;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.heap.length = 0;
    this.live = 0;
  }

  /** Due time of the earliest pending timer, `null` when none (a virtual-time driver jumps to it). */
  nextDue(): number | null {
    while (this.heap[0]?.cancelled) this.pop();
    return this.heap[0]?.due ?? null;
  }

  /** Runs every timer due at `now()` (tests / replay drive this directly). */
  runDue(): void {
    const now = this.clock.now();
    for (;;) {
      const top = this.heap[0];
      if (!top || top.due > now) break;
      this.pop();
      if (top.cancelled) continue;
      top.cancelled = true;
      this.live--;
      try {
        top.fn();
      } catch (err) {
        this.onError(err);
      }
    }
  }

  private arm(): void {
    if (this.stopped) return;
    while (this.heap[0]?.cancelled) this.pop();
    const top = this.heap[0];
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!top) {
      this.armedFor = Infinity;
      return;
    }
    this.armedFor = top.due;
    this.timer = setTimeout(this.fire, Math.min(MAX_TIMEOUT_MS, Math.max(0, top.due - this.clock.now())));
    this.timer.unref?.();
  }

  private readonly fire = (): void => {
    this.timer = undefined;
    this.armedFor = Infinity;
    this.runDue();
    this.arm();
  };

  private less(a: Entry, b: Entry): boolean {
    return a.due < b.due || (a.due === b.due && a.seq < b.seq);
  }

  private push(e: Entry): void {
    const h = this.heap;
    h.push(e);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(h[i] as Entry, h[p] as Entry)) break;
      [h[i], h[p]] = [h[p] as Entry, h[i] as Entry];
      i = p;
    }
  }

  private pop(): void {
    const h = this.heap;
    const last = h.pop();
    if (!last || h.length === 0) return;
    h[0] = last;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < h.length && this.less(h[l] as Entry, h[m] as Entry)) m = l;
      if (r < h.length && this.less(h[r] as Entry, h[m] as Entry)) m = r;
      if (m === i) break;
      [h[i], h[m]] = [h[m] as Entry, h[i] as Entry];
      i = m;
    }
  }
}
