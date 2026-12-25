/**
 * REST budget of the paper worker: Gamma / Data API / CLOB reads share ≤ `perSec` requests per
 * second so the worker never competes with live trading for the host's IP rate limit. A token bucket of `perSec`
 * tokens refilled continuously; `take` waits (FIFO) until the tokens are there.
 */
export class RestBudget {
  private tokens: number;
  private last: number;
  private readonly queue: { cost: number; resolve: () => void }[] = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(
    readonly perSec = 5,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = perSec;
    this.last = now();
  }

  /** Resolves once `cost` requests may go out. */
  take(cost = 1): Promise<void> {
    const c = Math.min(Math.max(cost, 0), this.perSec);
    return new Promise((resolve) => {
      this.queue.push({ cost: c, resolve });
      this.pump();
    });
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const w of this.queue.splice(0)) w.resolve();
  }

  private refill(): void {
    const t = this.now();
    this.tokens = Math.min(this.perSec, this.tokens + ((t - this.last) / 1000) * this.perSec);
    this.last = t;
  }

  private pump(): void {
    if (this.timer) return;
    this.refill();
    while (this.queue.length > 0 && this.tokens >= this.queue[0]!.cost) {
      const w = this.queue.shift()!;
      this.tokens -= w.cost;
      w.resolve();
    }
    if (this.queue.length === 0) return;
    const need = this.queue[0]!.cost - this.tokens;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.pump();
      },
      Math.max(1, Math.ceil((need / this.perSec) * 1000)),
    );
    this.timer.unref();
  }
}
