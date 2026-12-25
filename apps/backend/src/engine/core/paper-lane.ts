/**
 * The paper lane: paper work on the engine thread yields to live work (DEC-047).
 *
 * A paper bot's market data and timers and a paper account's execution callbacks and user-WS events do not run
 * where they arrive: they are queued here and run FIFO in `setImmediate` slices of at most `PAPER_SLICE_NS` (20 µs; at
 * least one task each). Between two slices libuv polls, so a live frame, worker message or HTTP response that
 * arrived meanwhile is handled first: a live event waits for at most one slice of paper work instead of the whole
 * fan-out of a market frame or a batch of due timers to the paper bots. The order of the paper tasks is kept (one
 * queue), and a task queued while a slice runs (a paper callback's own events) runs in that slice or the next.
 *
 * The wait of the oldest task per slice is reported (`astra_paper_lane_wait_seconds`): a paper bot's view of the
 * market is that much later than a live bot's. The lane has no limit: paper work only waits for live work, never
 * for nothing.
 */

/** Longest stretch of paper work between two polls of the event loop. */
export const PAPER_SLICE_NS = 20_000n;

export interface PaperLaneOptions {
  mono?: () => bigint;
  /** A task threw (the lane goes on with the next). */
  onError(err: unknown): void;
  /** Queue wait of the first task of every slice, ns. */
  onSlice?(waitNs: bigint, depth: number): void;
}

export class PaperLane {
  private tasks: (() => void)[] = [];
  private queued: bigint[] = [];
  private head = 0;
  private scheduled = false;
  private draining = false;
  private readonly mono: () => bigint;

  constructor(private readonly o: PaperLaneOptions) {
    this.mono = o.mono ?? (() => process.hrtime.bigint());
  }

  /** A slice is running: paper work found here is already in the lane and runs at once. */
  get running(): boolean {
    return this.draining;
  }

  get size(): number {
    return this.tasks.length - this.head;
  }

  /** Runs `fn` now when a slice is running, otherwise after the pending I/O. */
  run(fn: () => void): void {
    if (this.draining) fn();
    else this.defer(fn);
  }

  defer(fn: () => void): void {
    this.tasks.push(fn);
    this.queued.push(this.mono());
    if (!this.scheduled) {
      this.scheduled = true;
      setImmediate(this.slice);
    }
  }

  /** Runs every queued task now (shutdown: the paper results are booked before the persister's last flush). */
  flush(): void {
    while (this.size > 0) this.drain(-1n);
  }

  private readonly slice = (): void => {
    this.scheduled = false;
    if (this.size === 0) return;
    this.drain(PAPER_SLICE_NS);
    if (this.size > 0) {
      this.scheduled = true;
      setImmediate(this.slice);
    }
  };

  /** `budget` < 0: until the queue is empty. */
  private drain(budget: bigint): void {
    const t0 = this.mono();
    this.o.onSlice?.(t0 - this.queued[this.head]!, this.size);
    this.draining = true;
    try {
      while (this.head < this.tasks.length) {
        const fn = this.tasks[this.head]!;
        this.head++;
        try {
          fn();
        } catch (err) {
          this.o.onError(err);
        }
        if (budget >= 0n && this.mono() - t0 >= budget) break;
      }
    } finally {
      this.draining = false;
    }
    if (this.head === this.tasks.length) {
      this.tasks = [];
      this.queued = [];
      this.head = 0;
    } else if (this.head >= 1024) {
      this.tasks = this.tasks.slice(this.head);
      this.queued = this.queued.slice(this.head);
      this.head = 0;
    }
  }
}
