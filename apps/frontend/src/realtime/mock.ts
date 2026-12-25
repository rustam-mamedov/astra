import type { Channel, ChannelEvent, ConnectionState, RealtimeClient, Unsubscribe } from "@astra/shared";
import { useConnectionStore } from "@/stores/connection";

type AnyHandler = (event: unknown) => void;

interface Pending {
  channel: Channel;
  event: unknown;
}

/** Max events held while `reconnecting` (older ones are dropped first). */
const MAX_HELD = 5000;

/**
 * In-memory pub/sub standing in for a WebSocket.
 *
 * - `bot:*` receives the `bot` / `metrics` events of every `bot:{id}` channel and `account:*` every
 *   `account:{id}` event (the `bot:{id}:logs` channels are only delivered to exact subscribers).
 * - While the connection is `reconnecting`, events are held and flushed in order once it is `live` again;
 *   while `offline`, events are dropped.
 * - Payloads are deep-cloned at publish time, so handlers never share objects with the mock DB.
 *
 * This module must not import `@/mock` (the mock backend imports it to publish).
 */
class MockRealtime implements RealtimeClient {
  private readonly handlers = new Map<string, Set<AnyHandler>>();
  private held: Pending[] = [];
  private flushScheduled = false;
  private outbox: Pending[] = [];
  /** Called on the first subscription (lets `@/realtime` lazily boot the mock backend). */
  onFirstSubscribe: (() => void) | null = null;

  subscribe<C extends Channel>(channel: C, handler: (event: ChannelEvent<C>) => void): Unsubscribe {
    if (this.onFirstSubscribe) {
      const boot = this.onFirstSubscribe;
      this.onFirstSubscribe = null;
      boot();
    }
    let set = this.handlers.get(channel);
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
    }
    const h = handler as AnyHandler;
    set.add(h);
    return () => {
      const s = this.handlers.get(channel);
      if (!s) return;
      s.delete(h);
      if (s.size === 0) this.handlers.delete(channel);
    };
  }

  publish<C extends Channel>(channel: C, event: ChannelEvent<C>): void {
    const state = useConnectionStore.getState().state;
    if (state === "offline") return;
    const item: Pending = { channel, event: structuredClone(event) };
    if (state === "reconnecting") {
      this.held.push(item);
      if (this.held.length > MAX_HELD) this.held.splice(0, this.held.length - MAX_HELD);
      return;
    }
    // Deliver asynchronously so publishers never re-enter UI code mid-mutation.
    this.outbox.push(item);
    this.scheduleFlush();
  }

  setConnection(state: ConnectionState): void {
    useConnectionStore.getState().setState(state);
    if (state === "live" && this.held.length) {
      this.outbox.push(...this.held);
      this.held = [];
      this.scheduleFlush();
    } else if (state === "offline") {
      this.held = [];
    }
  }

  /** Drops everything queued (used by Reset demo data). */
  clearQueues(): void {
    this.held = [];
    this.outbox = [];
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      const items = this.outbox;
      this.outbox = [];
      for (const it of items) this.deliver(it);
    });
  }

  private deliver({ channel, event }: Pending): void {
    const targets: AnyHandler[] = [...(this.handlers.get(channel) ?? [])];
    const wildcard =
      /^bot:[^:]+$/.test(channel) && channel !== "bot:*"
        ? "bot:*"
        : /^account:[^:]+$/.test(channel) && channel !== "account:*"
          ? "account:*"
          : null;
    // `bot:*` (list pages) receives only the lightweight `bot` / `metrics` events.
    const botListEvent = (event as { type?: string }).type === "bot" || (event as { type?: string }).type === "metrics";
    if (wildcard && (wildcard !== "bot:*" || botListEvent)) targets.push(...(this.handlers.get(wildcard) ?? []));
    for (const h of targets) {
      try {
        h(event);
      } catch (err) {
        console.error(`[realtime] handler for ${channel} failed`, err);
      }
    }
  }
}

export const mockRealtime = new MockRealtime();

/** Publishes an event on a channel (mock backend → UI). */
export function publish<C extends Channel>(channel: C, event: ChannelEvent<C>): void {
  mockRealtime.publish(channel, event);
}
