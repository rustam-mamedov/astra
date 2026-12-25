import { isVenueError } from "../../venues/errors.js";
import type { HeartbeatReply } from "../../venues/types.js";

/** Heartbeat cadence: the venue cancels after ~10 s of silence and checks every ~5 s. */
export const HEARTBEAT_INTERVAL_MS = 4_000;
const HEARTBEAT_RETRY_400_MS = 300;
const HEARTBEAT_RETRY_NETWORK_MS = 1_000;
const HEARTBEAT_AUTH_BACKOFF_MAX_MS = 60_000;
const HEARTBEAT_WARN_AFTER = 3;
const HEARTBEAT_WARN_EVERY_MS = 60_000;
export const HEARTBEAT_NOT_ARMED = "Dead-man switch is not armed: heartbeats are failing";

export interface HeartbeatChainOptions {
  send(heartbeatId: string): Promise<HeartbeatReply>;
  /** Called after `HEARTBEAT_WARN_AFTER` consecutive failures, at most once per `HEARTBEAT_WARN_EVERY_MS`. */
  onWarn(failures: number, err: unknown): void;
  /** Called on a `401` (credentials revoked); the account service re-derives or marks the account `error`. */
  onAuthError?(err: unknown): void;
  intervalMs?: number;
  now?: () => number;
}

/**
 * One account's dead-man switch chain. Runs from account open (before any order) until the
 * account is deleted or the engine stops, in every account status. The venue's switch is per API key and
 * one-shot: once it fires, a new order is not protected until the next accepted heartbeat, so
 * the chain never pauses on its own.
 *
 * - `200` → the returned id is used next, after `intervalMs` (4 s);
 * - `400` with the expected id → retry with it after 300 ms;
 * - network / 5xx → retry after 1 s;
 * - `401` → the interval doubles up to 60 s until a heartbeat is accepted again.
 */
export class HeartbeatChain {
  private id = "";
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private inFlight: Promise<void> | undefined;
  private failures = 0;
  private authBackoffMs = 0;
  private lastWarnAt = Number.NEGATIVE_INFINITY;
  /** Wall time of the last accepted heartbeat, `null` before the first. */
  lastAcceptedAt: number | null = null;

  constructor(private readonly o: HeartbeatChainOptions) {}

  private get interval(): number {
    return this.o.intervalMs ?? HEARTBEAT_INTERVAL_MS;
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  get consecutiveFailures(): number {
    return this.failures;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.inFlight?.catch(() => {});
  }

  private schedule(ms: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.inFlight = this.beat().finally(() => (this.inFlight = undefined));
    }, ms);
    this.timer.unref?.();
  }

  private async beat(): Promise<void> {
    let next: number;
    try {
      const r = await this.o.send(this.id);
      this.id = r.heartbeatId;
      if (r.accepted) {
        this.failures = 0;
        this.authBackoffMs = 0;
        this.lastAcceptedAt = this.now();
        next = this.interval;
      } else {
        next = this.fail(new Error("Heartbeat id rejected (400)"), HEARTBEAT_RETRY_400_MS);
      }
    } catch (err) {
      if (isVenueError(err) && err.kind === "auth") {
        this.authBackoffMs = Math.min(
          HEARTBEAT_AUTH_BACKOFF_MAX_MS,
          this.authBackoffMs ? this.authBackoffMs * 2 : this.interval * 2,
        );
        next = this.fail(err, this.authBackoffMs);
        try {
          this.o.onAuthError?.(err);
        } catch {
          // The callback's own failures are the account service's concern.
        }
      } else if (isVenueError(err) && err.kind === "rate_limit" && err.retryAfterMs) {
        next = this.fail(err, Math.max(err.retryAfterMs, HEARTBEAT_RETRY_NETWORK_MS));
      } else {
        next = this.fail(err, HEARTBEAT_RETRY_NETWORK_MS);
      }
    }
    this.schedule(next);
  }

  private fail(err: unknown, retryMs: number): number {
    this.failures++;
    if (this.failures >= HEARTBEAT_WARN_AFTER && this.now() - this.lastWarnAt >= HEARTBEAT_WARN_EVERY_MS) {
      this.lastWarnAt = this.now();
      this.o.onWarn(this.failures, err);
    }
    return retryMs;
  }
}
