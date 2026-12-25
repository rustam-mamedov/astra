import { sleep } from "../common/sleep.js";
import { KEYS, LOCK_ACQUIRE_TIMEOUT_MS, LOCK_RENEW_MS, LOCK_TTL_MS } from "./keys.js";

/** Minimal Redis surface used by the lock (lets unit tests use an in-memory fake). */
export interface LockRedis {
  set(key: string, value: string, px: "PX", ttl: number, nx: "NX"): Promise<"OK" | null>;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

/** 1 = renewed, 2 = the key had expired and was re-acquired, 0 = held by another instance. */
export const RENEW_SCRIPT = `
local v = redis.call('GET', KEYS[1])
if v == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
if not v then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 2
end
return 0`;

export const RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

export type RenewResult = "renewed" | "reacquired" | "lost" | "error";

export interface EngineLockOptions {
  ttlMs?: number;
  renewMs?: number;
  acquireTimeoutMs?: number;
  retryMs?: number;
  /** Called once when another instance holds the key: the engine must shut down. */
  onLost: (holder: "other") => void;
  onRenewError?: (err: unknown) => void;
}

/**
 * Single-instance lock of the engine: `SET astra:engine:lock <instanceId> NX PX 10000`, renewed every 3 s. A second
 * instance retries for up to 15 s and then fails. If renewal fails because Redis is unreachable, the engine keeps
 * trading and keeps trying; it shuts down only when the key is held by a *different* instance id.
 *
 * It is not a fencing token: Postgres and the venue do not check who holds it. A process that was paused for longer
 * than the TTL while another engine started learns of it only at its next renewal, and can act on its old state until
 * then. From that point it writes nothing more (`Persister.abandon`) and exits.
 */
export class EngineLock {
  private timer: NodeJS.Timeout | undefined;
  private lost = false;
  readonly ttlMs: number;
  readonly renewMs: number;

  constructor(
    private readonly redis: LockRedis,
    readonly instanceId: string,
    private readonly opts: EngineLockOptions,
    private readonly key: string = KEYS.engineLock,
  ) {
    this.ttlMs = opts.ttlMs ?? LOCK_TTL_MS;
    this.renewMs = opts.renewMs ?? LOCK_RENEW_MS;
  }

  async tryAcquire(): Promise<boolean> {
    return (await this.redis.set(this.key, this.instanceId, "PX", this.ttlMs, "NX")) === "OK";
  }

  /** Waits for the lock up to `acquireTimeoutMs`; throws when another instance keeps it. */
  async acquire(signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + (this.opts.acquireTimeoutMs ?? LOCK_ACQUIRE_TIMEOUT_MS);
    const retry = this.opts.retryMs ?? 500;
    for (;;) {
      try {
        if (await this.tryAcquire()) break;
      } catch {
        // Redis not reachable yet: keep trying until the deadline
      }
      if (signal?.aborted) throw new Error("Engine lock acquisition aborted");
      if (Date.now() >= deadline) throw new Error("Engine lock is held by another instance");
      await sleep(Math.min(retry, Math.max(0, deadline - Date.now())), signal);
    }
    this.timer = setInterval(() => void this.renew(), this.renewMs);
    this.timer.unref();
  }

  async renew(): Promise<RenewResult> {
    if (this.lost) return "lost";
    let r: unknown;
    try {
      r = await this.redis.eval(RENEW_SCRIPT, 1, this.key, this.instanceId, this.ttlMs);
    } catch (err) {
      this.opts.onRenewError?.(err);
      return "error";
    }
    if (Number(r) === 1) return "renewed";
    if (Number(r) === 2) return "reacquired";
    this.lost = true;
    this.stopTimer();
    this.opts.onLost("other");
    return "lost";
  }

  get isLost(): boolean {
    return this.lost;
  }

  /** Compare-and-delete: never removes the lock of another instance. */
  async release(): Promise<void> {
    this.stopTimer();
    if (this.lost) return;
    await this.redis.eval(RELEASE_SCRIPT, 1, this.key, this.instanceId).catch(() => {});
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
