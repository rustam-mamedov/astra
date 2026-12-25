/**
 * Venue-side token buckets of the sim exchange: Standard tier per API key —
 * orders 40/s (burst 60), cancels 80/s (burst 120); a batch costs N tokens and passes or fails as a whole,
 * and a batch dearer than the burst never passes. Reads get a generous bucket of their own. Every limited
 * response carries `Poly-RateLimit-Remaining` / `-Reset` / `-Tier`; a refusal is 429 with `Retry-After`.
 */

export type BucketKind = "order" | "cancel" | "read";

export interface BucketSpec {
  /** Tokens per second. */
  rate: number;
  burst: number;
}

export const STANDARD_TIER: Record<BucketKind, BucketSpec> = {
  order: { rate: 40, burst: 60 },
  cancel: { rate: 80, burst: 120 },
  read: { rate: 100, burst: 300 },
};

export interface TakeResult {
  ok: boolean;
  /** Whole tokens left after this request. */
  remaining: number;
  /** Seconds until the bucket is full again. */
  resetSec: number;
  /** Seconds to wait before `cost` tokens are available (refusals only). */
  retryAfterSec: number;
}

class Bucket {
  private tokens: number;
  private at: number;

  constructor(
    private readonly spec: BucketSpec,
    now: number,
  ) {
    this.tokens = spec.burst;
    this.at = now;
  }

  take(cost: number, now: number): TakeResult {
    this.tokens = Math.min(this.spec.burst, this.tokens + ((now - this.at) / 1000) * this.spec.rate);
    this.at = now;
    const ok = cost <= this.spec.burst && this.tokens >= cost;
    if (ok) this.tokens -= cost;
    const missing = Math.max(0, Math.min(cost, this.spec.burst) - this.tokens);
    return {
      ok,
      remaining: Math.floor(this.tokens),
      resetSec: Math.ceil((this.spec.burst - this.tokens) / this.spec.rate),
      retryAfterSec: ok ? 0 : Math.max(1, Math.ceil(missing / this.spec.rate)),
    };
  }
}

export class SimRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly tier: Record<BucketKind, BucketSpec> = STANDARD_TIER,
    private readonly now: () => number = Date.now,
  ) {}

  take(apiKey: string, kind: BucketKind, cost = 1): TakeResult {
    const k = `${kind}\0${apiKey}`;
    let b = this.buckets.get(k);
    if (!b) this.buckets.set(k, (b = new Bucket(this.tier[kind], this.now())));
    return b.take(cost, this.now());
  }
}
