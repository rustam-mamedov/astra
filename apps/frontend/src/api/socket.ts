import type {
  Channel,
  ChannelEvent,
  ConnectionState,
  RealtimeClient,
  RtEvent,
  RtSeq,
  RtSubscribeAck,
  Unsubscribe,
} from "@astra/shared";
import { RT_EVENTS, RT_NAMESPACE, RT_PATH } from "@astra/shared";
import { io, type Socket } from "socket.io-client";

/*
 * socket.io realtime client of the real backend: namespace `/rt`, path `/socket.io`, websocket only, cookie
 * session. Every channel is subscribed with an ack carrying its `{ epoch, n }`; from there on events are applied
 * only in sequence, and a gap or a new epoch re-subscribes the channel. Events before the ack are never seen, so
 * every ack calls `onResync(channel)` and the app reads the state they led to over REST. That includes the very
 * first one: the page usually loads its data before the socket is up, and an event in between would be lost.
 */

/** Event types that are periodic snapshots: they carry the channel's current `n` without advancing it. */
export const SNAPSHOT_TYPES: ReadonlySet<string> = new Set(["metrics", "markets"]);
/** Epoch of out-of-band events published by the api itself (e.g. the "Engine unavailable" alert). */
export const API_EPOCH = "api";

export type SeqVerdict = "apply" | "skip" | "resync";

/**
 * The per-channel ordering rule, pure for testing.
 *
 * - `last` is the channel's acked / last applied seq; `undefined` while the subscribe ack is pending —
 *   events before the ack are ≤ the ack by construction (the server joins the room before reading it).
 * - Api-epoch events are outside the engine's sequence and always applied (their effects are idempotent).
 * - A different epoch (engine restart, or the first engine after an `"none"` ack) → resync.
 * - A regular event applies when `n === last.n + 1`; `n ≤ last.n` is a duplicate; a jump is a gap → resync.
 * - A snapshot applies when `n ≤ last.n`; `n > last.n` means a regular event was missed → resync.
 */
export function classifySeq(last: RtSeq | undefined, incoming: RtSeq, snapshot: boolean): SeqVerdict {
  if (incoming.epoch === API_EPOCH) return "apply";
  if (!last) return "skip";
  if (incoming.epoch !== last.epoch) return "resync";
  if (snapshot) return incoming.n > last.n ? "resync" : "apply";
  if (incoming.n <= last.n) return "skip";
  return incoming.n === last.n + 1 ? "apply" : "resync";
}

/** Seq to remember after applying an event (snapshots and api events leave it unchanged). */
export function advanceSeq(last: RtSeq, incoming: RtSeq, snapshot: boolean): RtSeq {
  if (snapshot || incoming.epoch === API_EPOCH || incoming.epoch !== last.epoch) return last;
  return incoming.n > last.n ? { epoch: last.epoch, n: incoming.n } : last;
}

type AnyHandler = (event: unknown) => void;
export type AckResponse = RtSubscribeAck | { error: { code: string; message: string } };

interface Sub {
  channel: string;
  handlers: Set<AnyHandler>;
  /** Acked / last applied seq; `undefined` while (re)subscribing. */
  seq: RtSeq | undefined;
  /** Bumped on every (re)subscribe so a late ack of an older attempt is ignored. */
  gen: number;
}

/** Minimal socket surface used by the client (a fake implements it in tests). */
export interface RtSocketLike {
  readonly connected: boolean;
  readonly active: boolean;
  connect(): unknown;
  disconnect(): unknown;
  on(event: string, listener: (...args: never[]) => void): unknown;
  timeout(ms: number): {
    emit(event: string, payload: unknown, ack: (err: Error | null, res: AckResponse) => void): unknown;
  };
  emit(event: string, payload: unknown): unknown;
}

export interface SocketRealtimeOptions {
  /** Creates the (not yet connected) socket. Default: socket.io-client against the page origin. */
  createSocket?: () => RtSocketLike;
  /** Receives every connection state change (`useConnectionStore`). */
  onState?: (state: ConnectionState) => void;
  /** The channel is subscribed (again) and its events flow from now on: refetch the queries it feeds. */
  onResync?: (channel: Channel) => void;
  /** The server refused the session (handshake or subscribe `UNAUTHORIZED`). */
  onUnauthorized?: () => void;
  /** Subscribe ack timeout. */
  ackTimeoutMs?: number;
}

const RETRY_MS = 2_000;
/** Consecutive failed connection attempts after which the indicator shows `offline`. */
export const OFFLINE_AFTER_FAILURES = 3;

export function defaultSocket(): RtSocketLike {
  return io(RT_NAMESPACE, {
    path: RT_PATH,
    transports: ["websocket"],
    withCredentials: true,
    autoConnect: false,
  }) satisfies Socket as unknown as RtSocketLike;
}

export class SocketRealtime implements RealtimeClient {
  private readonly subs = new Map<string, Sub>();
  private socket: RtSocketLike | null = null;
  private enabled = false;
  private ackedSinceConnect = false;
  private authFailed = false;
  /** Consecutive `connect_error`s since the last successful connect. */
  private connectFailures = 0;
  private state: ConnectionState | null = null;
  private readonly opts: Required<Omit<SocketRealtimeOptions, "onState" | "onResync" | "onUnauthorized">> &
    SocketRealtimeOptions;

  constructor(opts: SocketRealtimeOptions = {}) {
    this.opts = { createSocket: defaultSocket, ackTimeoutMs: 10_000, ...opts };
  }

  subscribe<C extends Channel>(channel: C, handler: (event: ChannelEvent<C>) => void): Unsubscribe {
    let sub = this.subs.get(channel);
    if (!sub) {
      sub = { channel, handlers: new Set(), seq: undefined, gen: 0 };
      this.subs.set(channel, sub);
      if (this.socket?.connected) this.sendSubscribe(sub);
    }
    const h = handler as AnyHandler;
    sub.handlers.add(h);
    return () => {
      const s = this.subs.get(channel);
      if (!s) return;
      s.handlers.delete(h);
      if (s.handlers.size > 0) return;
      this.subs.delete(channel);
      if (this.socket?.connected) this.socket.emit(RT_EVENTS.unsubscribe, { channel });
    };
  }

  /** Connects while a session exists (the handshake needs the cookie); disconnects on logout. */
  setEnabled(on: boolean): void {
    if (on === this.enabled) return;
    this.enabled = on;
    this.authFailed = false;
    if (on) {
      this.ensureSocket().connect();
    } else {
      this.socket?.disconnect();
      for (const sub of this.subs.values()) sub.seq = undefined;
    }
    this.updateState();
  }

  /** Browser `online` / `offline` events. */
  handleNetwork(online: boolean): void {
    if (online && this.enabled && !this.authFailed && this.socket && !this.socket.connected && !this.socket.active) {
      this.socket.connect();
    }
    this.updateState();
  }

  get connectionState(): ConnectionState {
    return this.computeState();
  }

  private ensureSocket(): RtSocketLike {
    if (this.socket) return this.socket;
    const socket = this.opts.createSocket();
    this.socket = socket;

    socket.on("connect", () => {
      this.authFailed = false;
      this.connectFailures = 0;
      this.ackedSinceConnect = false;
      for (const sub of this.subs.values()) this.sendSubscribe(sub);
      this.updateState();
    });

    socket.on("disconnect", (reason: string) => {
      for (const sub of this.subs.values()) sub.seq = undefined;
      this.ackedSinceConnect = false;
      // `io server disconnect` (logout elsewhere, session expiry) is not retried by socket.io itself:
      // try again; a dead session then fails the handshake with UNAUTHORIZED.
      if (reason === "io server disconnect" && this.enabled) {
        setTimeout(() => {
          if (this.enabled && !this.authFailed && !socket.connected) socket.connect();
        }, RETRY_MS);
      }
      this.updateState();
    });

    socket.on("connect_error", (err: Error) => {
      if (err.message === "UNAUTHORIZED") {
        this.authFailed = true;
        this.updateState();
        this.opts.onUnauthorized?.();
        return;
      }
      this.connectFailures++;
      // Middleware refusals stop socket.io's own retries; transport errors keep retrying.
      if (!socket.active && this.enabled) {
        setTimeout(() => {
          if (this.enabled && !this.authFailed && !socket.connected && !socket.active) socket.connect();
        }, RETRY_MS);
      }
      this.updateState();
    });

    socket.on(RT_EVENTS.event, (msg: RtEvent) => this.onEvent(msg));
    return socket;
  }

  private sendSubscribe(sub: Sub): void {
    const socket = this.socket;
    if (!socket?.connected) return;
    sub.seq = undefined;
    const gen = ++sub.gen;
    socket.timeout(this.opts.ackTimeoutMs).emit(RT_EVENTS.subscribe, { channel: sub.channel }, (err, res) => {
      if (this.subs.get(sub.channel) !== sub || sub.gen !== gen) return;
      if (err || !res || "error" in res) {
        if (res && "error" in res && res.error.code === "UNAUTHORIZED") {
          this.authFailed = true;
          this.updateState();
          this.opts.onUnauthorized?.();
          return;
        }
        // Timeout or a transient server error: retry while still connected.
        setTimeout(() => {
          if (this.subs.get(sub.channel) === sub && sub.gen === gen) this.sendSubscribe(sub);
        }, RETRY_MS);
        return;
      }
      sub.seq = { epoch: res.seq.epoch, n: res.seq.n };
      this.ackedSinceConnect = true;
      this.updateState();
      this.opts.onResync?.(sub.channel as Channel);
    });
  }

  private onEvent(msg: RtEvent): void {
    if (!msg || typeof msg.channel !== "string" || !msg.seq || !msg.event) return;
    const sub = this.subs.get(msg.channel);
    if (!sub) return;
    const snapshot = SNAPSHOT_TYPES.has((msg.event as { type?: string }).type ?? "");
    const verdict = classifySeq(sub.seq, msg.seq, snapshot);
    if (verdict === "skip") return;
    if (verdict === "resync") {
      this.sendSubscribe(sub);
      return;
    }
    if (sub.seq) sub.seq = advanceSeq(sub.seq, msg.seq, snapshot);
    for (const h of [...sub.handlers]) {
      try {
        h(msg.event);
      } catch (err) {
        console.error(`[realtime] handler for ${msg.channel} failed`, err);
      }
    }
  }

  private computeState(): ConnectionState {
    if (!this.enabled || this.authFailed) return "offline";
    if (typeof navigator !== "undefined" && navigator.onLine === false) return "offline";
    if (this.socket?.connected && (this.ackedSinceConnect || this.subs.size === 0)) return "live";
    // Retries continue while it shows `offline`; a successful connect resets the count.
    if (this.connectFailures >= OFFLINE_AFTER_FAILURES) return "offline";
    return "reconnecting";
  }

  private updateState(): void {
    const next = this.computeState();
    if (next === this.state) return;
    this.state = next;
    this.opts.onState?.(next);
  }
}
