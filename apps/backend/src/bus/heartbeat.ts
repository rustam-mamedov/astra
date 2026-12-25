import type { Redis } from "ioredis";
import { HEARTBEAT_INTERVAL_MS, HEARTBEAT_TTL_MS, KEYS, SEQ_TTL_SEC } from "./keys.js";

/** Readiness signal of the engine: `astra:engine:ready`, refreshed every 2 s, TTL 6 s. */
export interface EngineHeartbeat {
  instanceId: string;
  /** Epoch of the current engine run: the `seq.epoch` of every event it publishes. */
  epoch: string;
  ts: number;
}

const DEL_IF_OURS = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

export class HeartbeatWriter {
  private timer: NodeJS.Timeout | undefined;
  private current = "";

  constructor(
    private readonly redis: Redis,
    private readonly beat: Omit<EngineHeartbeat, "ts">,
    private readonly onError: (err: unknown) => void = () => {},
  ) {}

  async start(): Promise<void> {
    await this.write();
    this.timer = setInterval(() => void this.write().catch(this.onError), HEARTBEAT_INTERVAL_MS);
    this.timer.unref();
  }

  private async write(): Promise<void> {
    this.current = JSON.stringify({ ...this.beat, ts: Date.now() } satisfies EngineHeartbeat);
    await this.redis
      .multi()
      .set(KEYS.engineReady, this.current, "PX", HEARTBEAT_TTL_MS)
      .expire(KEYS.seq(this.beat.epoch), SEQ_TTL_SEC)
      .exec();
  }

  /** Stops the heartbeat and removes the key if it is still ours. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.current) await this.redis.eval(DEL_IF_OURS, 1, KEYS.engineReady, this.current).catch(() => {});
  }
}

export async function readHeartbeat(redis: Redis): Promise<EngineHeartbeat | null> {
  const raw = await redis.get(KEYS.engineReady);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as EngineHeartbeat;
    return typeof v.epoch === "string" && typeof v.instanceId === "string" ? v : null;
  } catch {
    return null;
  }
}
