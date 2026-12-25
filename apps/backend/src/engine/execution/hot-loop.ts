/**
 * Keeps a thread's event loop busy for `spinMs` after the last request (DEC-030).
 *
 * A thread that sleeps in `epoll_wait` between sporadic orders lets its core idle into a deep C-state, which
 * flushes the core's caches: the next build + sign runs ~2.7× slower (8-vCPU dedicated VM: sign p50 0.46 → 1.26 ms after a
 * 20 ms gap; a dummy sign every 2 ms does not help, every 1 ms does). While hot, the loop re-arms itself with
 * `setImmediate`, so libuv polls with a zero timeout instead of sleeping: I/O and port messages are still handled
 * on every turn, the core stays in C0 — at the price of one core per hot thread (the pool concentrates the load
 * on the fewest workers, `WorkerExecutionPool.route`). `spinMs = 0` disables it.
 */
export class HotLoop {
  private until = 0;
  private spinning = false;
  private stopped = false;

  constructor(
    private readonly spinMs: number,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** A request arrived: stay hot for another `spinMs`. */
  touch(): void {
    if (this.spinMs <= 0 || this.stopped) return;
    this.until = this.now() + this.spinMs;
    if (this.spinning) return;
    this.spinning = true;
    setImmediate(this.spin);
  }

  get hot(): boolean {
    return this.spinning;
  }

  stop(): void {
    this.stopped = true;
  }

  private readonly spin = (): void => {
    if (!this.stopped && this.now() < this.until) setImmediate(this.spin);
    else this.spinning = false;
  };
}
