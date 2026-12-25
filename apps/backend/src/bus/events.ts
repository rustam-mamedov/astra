import type { Redis } from "ioredis";
import { SNAPSHOT_EVENT_TYPES, type BusEvent } from "./envelope.js";
import { KEYS } from "./keys.js";

/**
 * Engine-side publisher of UI events. Only the engine publishes (plus the api "Engine unavailable"
 * alert with epoch `"api"`). `n` grows by one per non-snapshot event of a channel within the epoch; the
 * current `n` is mirrored in the hash `astra:seq:<epoch>` atomically with the `PUBLISH` (MULTI), so a
 * subscribe ack read after joining the room never misses an event.
 */
export class EventPublisher {
  private readonly counters = new Map<string, number>();

  constructor(
    private readonly redis: Redis,
    readonly epoch: string,
  ) {}

  async publish(channel: string, event: BusEvent["event"]): Promise<BusEvent> {
    const snapshot = SNAPSHOT_EVENT_TYPES.has(event.type);
    const prev = this.counters.get(channel) ?? 0;
    const n = snapshot ? prev : prev + 1;
    this.counters.set(channel, n);
    const msg: BusEvent = { channel, seq: { epoch: this.epoch, n }, event };
    const tx = this.redis.multi();
    if (!snapshot) tx.hset(KEYS.seq(this.epoch), channel, n);
    tx.publish(KEYS.evtChannel, JSON.stringify(msg));
    await tx.exec();
    return msg;
  }

  /**
   * Several events in one `MULTI` (one write to Redis): published in order, the channels' last `n` set
   * with them — the same as publishing them one by one, for a subscriber.
   */
  async publishMany(items: readonly (readonly [channel: string, event: BusEvent["event"]])[]): Promise<BusEvent[]> {
    const tx = this.redis.multi();
    const seqs: Record<string, number> = {};
    const out: BusEvent[] = [];
    for (const [channel, event] of items) {
      const snapshot = SNAPSHOT_EVENT_TYPES.has(event.type);
      const prev = this.counters.get(channel) ?? 0;
      const n = snapshot ? prev : prev + 1;
      this.counters.set(channel, n);
      if (!snapshot) seqs[channel] = n;
      const msg: BusEvent = { channel, seq: { epoch: this.epoch, n }, event };
      tx.publish(KEYS.evtChannel, JSON.stringify(msg));
      out.push(msg);
    }
    if (Object.keys(seqs).length > 0) tx.hset(KEYS.seq(this.epoch), seqs);
    await tx.exec();
    return out;
  }
}

/** Api-side subscription to `astra:evt` (one subscription, routed to socket.io rooms). */
export async function subscribeEvents(sub: Redis, onEvent: (e: BusEvent) => void): Promise<() => Promise<void>> {
  const listener = (channel: string, message: string) => {
    if (channel !== KEYS.evtChannel) return;
    try {
      const e = JSON.parse(message) as BusEvent;
      if (typeof e.channel === "string" && e.seq && typeof e.event?.type === "string") onEvent(e);
    } catch {
      // ignore malformed
    }
  };
  sub.on("message", listener);
  await sub.subscribe(KEYS.evtChannel);
  return async () => {
    sub.off("message", listener);
    await sub.unsubscribe(KEYS.evtChannel).catch(() => {});
  };
}

/** Current `n` of a channel in the epoch (0 when the channel had no events yet). */
export async function readSeq(redis: Redis, epoch: string, channel: string): Promise<number> {
  const v = await redis.hget(KEYS.seq(epoch), channel);
  return v ? Number(v) : 0;
}
