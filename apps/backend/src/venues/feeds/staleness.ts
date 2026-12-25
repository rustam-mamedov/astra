/**
 * Feed staleness: a key (feed symbol, channel) is stale when it had no update for longer than
 * `STALE_FEED_MS` (default 3000) or never had one. `check()` (or the `start()` timer) reports keys that
 * went stale; `touch()` reports a stale key that became fresh again, both through `onChange`.
 */

export interface StalenessOptions {
  staleMs?: number;
  now?: () => number;
  onChange?: (keys: string[], stale: boolean) => void;
}

export class StalenessTracker {
  readonly staleMs: number;
  private readonly last = new Map<string, number>();
  private readonly flagged = new Set<string>();
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly opts: StalenessOptions = {}) {
    this.staleMs = opts.staleMs ?? 3_000;
    this.now = opts.now ?? Date.now;
  }

  /** Records an update of `key` (local receive time by default). */
  touch(key: string, at = this.now()): void {
    const prev = this.last.get(key);
    if (prev === undefined || at >= prev) this.last.set(key, at);
    if (this.flagged.delete(key)) this.opts.onChange?.([key], false);
  }

  lastUpdateMs(key: string): number | null {
    return this.last.get(key) ?? null;
  }

  isStale(key: string, now = this.now()): boolean {
    const t = this.last.get(key);
    return t === undefined || now - t > this.staleMs;
  }

  /** Starts tracking `key` without an update (it is stale until the first `touch`). */
  track(key: string): void {
    if (!this.last.has(key)) this.last.set(key, -Infinity);
  }

  delete(key: string): void {
    this.last.delete(key);
    this.flagged.delete(key);
  }

  /** Flags keys that went stale since the last check and reports them. */
  check(now = this.now()): string[] {
    const out: string[] = [];
    for (const [k, t] of this.last) {
      if (now - t > this.staleMs && !this.flagged.has(k)) {
        this.flagged.add(k);
        out.push(k);
      }
    }
    if (out.length) this.opts.onChange?.(out, true);
    return out;
  }

  start(intervalMs = Math.max(50, Math.floor(this.staleMs / 3))): void {
    this.stop();
    this.timer = setInterval(() => this.check(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
