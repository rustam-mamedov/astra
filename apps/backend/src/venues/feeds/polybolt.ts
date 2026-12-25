import { REF_SCALE } from "@astra/shared";
import { decOfRound } from "../json.js";
import type { ClobCredentials } from "../types.js";
import {
  DropReporter,
  ResilientWs,
  type CloseDecision,
  type WsLogger,
  type WsState,
  type WsTuning,
} from "../ws/resilient-ws.js";
import { LingeringInterest } from "./interest.js";
import { StalenessTracker } from "./staleness.js";

/**
 * PolyBolt realtime prices (`POLYBOLT_URL`): the Chainlink-style reference prices that
 * Polymarket crypto markets resolve against.
 *
 * Protocol (as implemented by the official client):
 * - `{"op":"auth","rid","auth":{apiKey,secret,passphrase}}` → `{"op":"authed","rid"}`; only then
 *   `{"op":"subscribe"|"unsubscribe","rid","subscriptions":[{channel,filter}]}`, acknowledged per item
 *   in request order by `{"op":"subscribed"|"unsubscribed","rid","channel"}` or
 *   `{"op":"error","rid","channel"?,"code"}`.
 * - Data frames: `{"v":1,"channel","seq","ts","snapshot"?,"dropped"?,"payload"}`; an update payload is
 *   `{symbol,value,full_accuracy_value,timestamp,…}`, a snapshot payload is `{symbol,data:[points]}`.
 *   `full_accuracy_value` is used (8 dp, half-even), never the float `value`.
 * - `seq` is dense per channel and connection: a gap resubscribes that channel's keys for a fresh
 *   snapshot.
 * - Limits: 64 subscriptions, 20 operation frames/s (a sliding-window throttle, adjacent operations
 *   coalesced), frames ≤ 64 KB (split).
 * - Close codes: 4001 stops (auth / policy), 4003 reconnects after a random ≤ 10 s, 4008 reconnects
 *   after a long backoff (logged as an error), 4002 and anything else use the normal backoff.
 *
 * Subscriptions are lazy and ref-counted: the last `unsubscribe` lingers (60 s) before the upstream
 * unsubscribe. Credentials are kept in a private field and never logged.
 */

export const POLYBOLT_MAX_SUBSCRIPTIONS = 64;

export type PolyboltFilter = Record<string, string | number>;

export interface PolyboltSubscription {
  channel: string;
  filter: PolyboltFilter;
}

/** BTC reference price and its 60 s TWAP. */
export const POLYBOLT_BTC: readonly PolyboltSubscription[] = [
  { channel: "price.crypto", filter: { symbol: "btcusd" } },
  { channel: "price.crypto.twap", filter: { symbol: "btcusd", window_seconds: 60 } },
];

export interface PolyboltPoint {
  /** Point time, unix ms. */
  timestamp: number;
  /** REF_SCALE (8 dp) fixed point. */
  value: bigint;
}

export interface PolyboltPrice extends PolyboltPoint {
  /** Subscription key (`subscriptionKey(channel, filter)`). */
  key: string;
  channel: string;
  symbol: string;
  windowSeconds: number | null;
  receivedAt: number | null;
  carriedForward: boolean | null;
  /** From a subscribe snapshot: `history` holds its points, the fields above are the latest one. */
  snapshot: boolean;
  history: PolyboltPoint[];
  seq: number;
  /** Envelope time, unix ms. */
  ts: number;
}

export interface PolyboltOptions extends WsTuning {
  url: string;
  /** A getter is read on every (re)connect (the engine takes the CLOB key of any open account). */
  credentials: ClobCredentials | (() => ClobCredentials | null);
  lingerMs?: number;
  maxSubscriptions?: number;
  maxFramesPerSec?: number;
  maxFrameBytes?: number;
  authTimeoutMs?: number;
  /** App-level `{"op":"ping"}` interval (the server also treats any frame as liveness). */
  pingIntervalMs?: number;
  /** `STALE_FEED_MS`. */
  staleMs?: number;
  /** Delay before retrying an operation rejected with `rate_limited`. */
  rateLimitRetryMs?: number;
  onPrice?: (p: PolyboltPrice) => void;
  /** A rejected operation; `key` is set when the rejection names a subscription (it is dropped). */
  onError?: (code: string, key: string | null) => void;
  onGap?: (channel: string, expected: number, got: number) => void;
  /** The server dropped frames for this connection (slow consumer). */
  onDropped?: (channel: string, dropped: number) => void;
  onStale?: (keys: string[], stale: boolean) => void;
  onAuthed?: () => void;
  onStateChange?: (state: WsState, prev: WsState) => void;
  /** The connection stopped for good (4001, fatal auth error). */
  onStopped?: (code: number, reason: string) => void;
}

/** 4001 stop; 4003 random ≤ 10 s; 4008 long backoff (30–60 s); others → default backoff. */
export function polyboltClosePolicy(code: number, random: () => number = Math.random): CloseDecision | undefined {
  if (code === 4001) return { action: "stop" };
  if (code === 4003) return { action: "reconnect", delayMs: Math.floor(random() * 10_000) };
  if (code === 4008) return { action: "reconnect", delayMs: 30_000 + Math.floor(random() * 30_000) };
  return undefined;
}

/** Canonical key: channel plus the filter with sorted keys and a lower-case symbol. */
export function subscriptionKey(channel: string, filter: PolyboltFilter): string {
  return `${channel}|${JSON.stringify(canonicalFilter(filter))}`;
}

function canonicalFilter(filter: PolyboltFilter): PolyboltFilter {
  const out: PolyboltFilter = {};
  for (const k of Object.keys(filter).sort()) {
    const v = filter[k];
    out[k] = k === "symbol" && typeof v === "string" ? v.toLowerCase() : (v as string | number);
  }
  return out;
}

type Op = "subscribe" | "unsubscribe";

interface Pending {
  op: Op | "auth";
  /** Remaining per-item acks: key and channel, `null` once acknowledged. */
  items: ({ key: string; channel: string } | null)[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const FATAL_AUTH = new Set(["auth_invalid", "auth_expired", "auth_attempts", "auth_required"]);

export class PolyboltClient {
  readonly #creds: () => ClobCredentials | null;
  private readonly ws: ResilientWs;
  private readonly interest: LingeringInterest<PolyboltSubscription>;
  private readonly staleness: StalenessTracker;
  private readonly logger: WsLogger | undefined;
  private readonly drops: DropReporter;
  private readonly maxSubs: number;
  private readonly maxFrames: number;
  private readonly maxBytes: number;
  private readonly random: () => number;
  private authed = false;
  private rid = 0;
  private readonly pending = new Map<string, Pending>();
  private queue: { op: Op; keys: string[] }[] = [];
  private readonly sentAt: number[] = [];
  private flushTimer: NodeJS.Timeout | undefined;
  private authTimer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private readonly seq = new Map<string, number>();
  private readonly retryTimers = new Set<NodeJS.Timeout>();
  private readonly opts: Omit<PolyboltOptions, "credentials">;

  constructor(options: PolyboltOptions) {
    // The credentials are not kept in `opts`.
    const { credentials: creds, ...opts } = options;
    if (typeof creds === "function") this.#creds = creds;
    else {
      const fixed = { apiKey: creds.apiKey, secret: creds.secret, passphrase: creds.passphrase };
      this.#creds = () => fixed;
    }
    this.opts = opts;
    this.logger = opts.logger;
    this.drops = new DropReporter("polybolt", opts.logger, opts.metrics);
    this.maxSubs = opts.maxSubscriptions ?? POLYBOLT_MAX_SUBSCRIPTIONS;
    this.maxFrames = opts.maxFramesPerSec ?? 20;
    this.maxBytes = opts.maxFrameBytes ?? 64 * 1024;
    this.random = opts.random ?? Math.random;
    this.staleness = new StalenessTracker({ staleMs: opts.staleMs, onChange: opts.onStale });
    this.interest = new LingeringInterest<PolyboltSubscription>({
      lingerMs: opts.lingerMs,
      onAdd: (key) => {
        this.staleness.track(key);
        this.enqueue("subscribe", [key]);
      },
      onRemove: (key) => {
        this.staleness.delete(key);
        this.enqueue("unsubscribe", [key]);
      },
    });
    this.ws = new ResilientWs({
      name: "polybolt",
      url: opts.url,
      keepalive: opts.keepalive ?? { kind: "frames", silenceMs: 90_000 },
      backoff: opts.backoff,
      connectTimeoutMs: opts.connectTimeoutMs,
      createSocket: opts.createSocket,
      random: opts.random,
      logger: opts.logger,
      metrics: opts.metrics,
      maxSendBytes: this.maxBytes,
      closePolicy: (code) => polyboltClosePolicy(code, this.random),
      onOpen: () => this.onOpen(),
      onClose: (code, reason) => this.onClose(code, reason),
      onStateChange: opts.onStateChange,
      onStopped: (code, reason) => this.opts.onStopped?.(code, reason),
      onJson: (v) => this.onJson(v),
    });
  }

  get state(): WsState {
    return this.ws.state;
  }

  get isAuthed(): boolean {
    return this.authed;
  }

  /**
   * Adds a reference to `channel` + `filter` and returns its key; connects on first use.
   * @throws RangeError past `maxSubscriptions` (lingering keys count: they are still subscribed).
   */
  subscribe(channel: string, filter: PolyboltFilter): string {
    const f = canonicalFilter(filter);
    const key = subscriptionKey(channel, f);
    if (!this.interest.has(key) && this.interest.size >= this.maxSubs) {
      throw new RangeError(`PolyBolt subscription limit (${this.maxSubs}) reached`);
    }
    this.interest.acquire(key, { channel, filter: f });
    if (this.ws.state === "idle") {
      this.ws.start();
      this.staleness.start();
    }
    return key;
  }

  /** Drops a reference; the upstream unsubscribe follows after the linger period. */
  unsubscribe(channel: string, filter: PolyboltFilter): void {
    this.interest.release(subscriptionKey(channel, filter));
  }

  /** `POLYBOLT_BTC` convenience. */
  subscribeBtc(): string[] {
    return POLYBOLT_BTC.map((s) => this.subscribe(s.channel, s.filter));
  }

  lastUpdateMs(key: string): number | null {
    const t = this.staleness.lastUpdateMs(key);
    return t === null || t === -Infinity ? null : t;
  }

  isStale(key: string): boolean {
    return this.staleness.isStale(key);
  }

  subscriptions(): string[] {
    return this.interest.entriesList().map(([k]) => k);
  }

  async close(): Promise<void> {
    this.interest.clear();
    this.staleness.stop();
    this.resetConnection();
    await this.ws.close();
  }

  /** Keeps credentials out of `JSON.stringify` of the client. */
  toJSON(): object {
    return { ws: "polybolt", state: this.ws.state, subscriptions: this.interest.size };
  }

  /* ------------------------------------------------------------ connection */

  private onOpen(): void {
    this.resetConnection();
    // Also the retry while there are no credentials yet: the auth timeout reconnects.
    this.authTimer = setTimeout(() => {
      this.logger?.warn({ ws: this.ws.name }, "polybolt auth timed out, reconnecting");
      this.ws.reconnect("auth timeout");
    }, this.opts.authTimeoutMs ?? 10_000);
    const creds = this.#creds();
    if (!creds) return;
    const rid = `a${++this.rid}`;
    this.pending.set(rid, { op: "auth", items: [] });
    const { apiKey, secret, passphrase } = creds;
    this.ws.send(JSON.stringify({ op: "auth", rid, auth: { apiKey, secret, passphrase } }));
    const ping = this.opts.pingIntervalMs ?? 30_000;
    if (ping > 0) this.pingTimer = setInterval(() => this.ws.send('{"op":"ping"}'), ping);
  }

  private onClose(code: number, reason: string): void {
    this.resetConnection();
    if (code === 4008) this.logger?.error({ ws: this.ws.name, code, reason }, "polybolt closed 4008, long backoff");
  }

  private resetConnection(): void {
    this.authed = false;
    this.pending.clear();
    this.queue = [];
    this.seq.clear();
    clearTimeout(this.authTimer);
    clearInterval(this.pingTimer);
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    for (const t of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
  }

  private onAuthed(): void {
    clearTimeout(this.authTimer);
    this.authed = true;
    this.opts.onAuthed?.();
    const keys = this.subscriptions();
    if (keys.length) this.enqueue("subscribe", keys);
  }

  /* ------------------------------------------------------------ operations */

  private enqueue(op: Op, keys: string[]): void {
    if (!this.authed || keys.length === 0) return; // After auth every live key is subscribed anyway.
    const last = this.queue[this.queue.length - 1];
    if (last && last.op === op) last.keys.push(...keys);
    else this.queue.push({ op, keys: [...keys] });
    this.scheduleFlush();
  }

  /** Sliding-window throttle: at most `maxFramesPerSec` operation frames in any 1 s. */
  private scheduleFlush(): void {
    if (this.flushTimer || this.queue.length === 0) return;
    const now = Date.now();
    while (this.sentAt.length && now - this.sentAt[0]! >= 1_000) this.sentAt.shift();
    const wait = this.sentAt.length < this.maxFrames ? 0 : 1_000 - (now - this.sentAt[0]!);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushOne();
      this.scheduleFlush();
    }, wait);
  }

  private flushOne(): void {
    const item = this.queue[0];
    if (!item || !this.authed) return;
    const subs: { key: string; sub: PolyboltSubscription }[] = [];
    for (const key of new Set(item.keys)) {
      // Subscribe only keys still wanted; unsubscribe whatever was asked.
      const sub = this.interest.get(key) ?? (item.op === "unsubscribe" ? parseKey(key) : undefined);
      if (sub) subs.push({ key, sub });
    }
    const rid = `${item.op === "subscribe" ? "s" : "u"}${this.rid + 1}`;
    const frameOf = (batch: typeof subs) =>
      JSON.stringify({
        op: item.op,
        rid,
        subscriptions: batch.map((s) => ({ channel: s.sub.channel, filter: s.sub.filter })),
      });
    // Largest prefix that fits the frame limit; the rest stays queued.
    let n = subs.length;
    while (n > 1 && Buffer.byteLength(frameOf(subs.slice(0, n))) > this.maxBytes) n = Math.max(1, Math.floor(n / 2));
    const batch = subs.slice(0, n);
    item.keys = subs.slice(n).map((s) => s.key);
    if (item.keys.length === 0) this.queue.shift();
    if (batch.length === 0) return;
    this.rid++;
    this.pending.set(rid, { op: item.op, items: batch.map((s) => ({ key: s.key, channel: s.sub.channel })) });
    this.sentAt.push(Date.now());
    if (!this.ws.send(frameOf(batch))) this.pending.delete(rid);
  }

  /* ------------------------------------------------------------ inbound */

  private onJson(v: unknown): void {
    if (!isObj(v)) return;
    const op = v.op;
    if (typeof op === "string") return this.onControl(op, v);
    if (v.v !== 1 || typeof v.channel !== "string") return;
    try {
      this.onData(v);
    } catch (err) {
      this.drops.drop({ channel: v.channel, err: (err as Error).message }, "polybolt frame dropped");
    }
  }

  private onControl(op: string, m: Obj): void {
    if (op === "pong") return;
    const rid = typeof m.rid === "string" ? m.rid : null;
    const p = rid === null ? undefined : this.pending.get(rid);
    const channel = typeof m.channel === "string" ? m.channel : null;
    if (op === "authed") {
      if (p?.op === "auth") {
        this.pending.delete(rid!);
        this.onAuthed();
      }
      return;
    }
    if (op === "subscribed" || op === "unsubscribed") {
      // A (re)subscribe starts with a snapshot; do not compare its seq with older frames.
      if (op === "subscribed" && channel) this.seq.delete(channel);
      if (p) this.consume(rid!, p, channel);
      return;
    }
    if (op !== "error") return;
    const code = typeof m.code === "string" ? m.code : "unknown";
    if (p?.op === "auth" || code.startsWith("auth_")) {
      if (rid) this.pending.delete(rid);
      this.opts.onError?.(code, null);
      if (FATAL_AUTH.has(code)) {
        this.logger?.error({ ws: this.ws.name, code }, "polybolt auth rejected, stopping");
        void this.ws.close(1000, "auth rejected").then(() => this.opts.onStopped?.(4001, code));
      } else {
        this.logger?.warn({ ws: this.ws.name, code }, "polybolt auth unavailable, reconnecting");
        this.ws.reconnect(code);
      }
      return;
    }
    if (!p) {
      this.opts.onError?.(code, null);
      this.logger?.warn({ ws: this.ws.name, code }, "polybolt error");
      return;
    }
    const item = channel === null ? null : this.consume(rid!, p, channel);
    const keys = item ? [item.key] : p.items.filter((i) => i !== null).map((i) => i.key);
    if (!item) this.pending.delete(rid!);
    if (code === "rate_limited") {
      const t = setTimeout(() => {
        this.retryTimers.delete(t);
        this.enqueue(
          p.op as Op,
          keys.filter((k) => (p.op === "subscribe" ? this.interest.has(k) : !this.interest.has(k))),
        );
      }, this.opts.rateLimitRetryMs ?? 1_000);
      this.retryTimers.add(t);
      return;
    }
    this.logger?.warn({ ws: this.ws.name, code, keys }, "polybolt subscription rejected");
    for (const k of keys) {
      this.opts.onError?.(code, k);
      if (p.op === "subscribe") {
        this.interest.forget(k);
        this.staleness.delete(k);
      }
    }
  }

  /** Marks the next unacknowledged item of `channel` in request `rid` as answered. */
  private consume(rid: string, p: Pending, channel: string | null): { key: string; channel: string } | null {
    const i = p.items.findIndex((it) => it !== null && (channel === null || it.channel === channel));
    const item = i >= 0 ? p.items[i]! : null;
    if (i >= 0) p.items[i] = null;
    if (p.items.every((it) => it === null)) this.pending.delete(rid);
    return item;
  }

  private onData(m: Obj): void {
    const channel = m.channel as string;
    const seq = typeof m.seq === "number" ? m.seq : Number(m.seq);
    if (!Number.isSafeInteger(seq) || seq < 0) throw new TypeError("bad seq");
    const snapshot = m.snapshot === true;
    // A snapshot (after a subscribe) sets a new baseline.
    const last = snapshot ? undefined : this.seq.get(channel);
    if (last !== undefined && seq <= last) return; // duplicate / replay
    this.seq.set(channel, seq);
    if (last !== undefined && seq !== last + 1) {
      this.logger?.warn({ ws: this.ws.name, channel, expected: last + 1, got: seq }, "polybolt seq gap, resubscribing");
      this.opts.onGap?.(channel, last + 1, seq);
      this.resubscribeChannel(channel);
    }
    const dropped = typeof m.dropped === "number" ? m.dropped : 0;
    if (dropped > 0) {
      this.logger?.warn({ ws: this.ws.name, channel, dropped }, "polybolt frames dropped by server");
      this.opts.onDropped?.(channel, dropped);
    }
    const payload = m.payload;
    if (!isObj(payload) || typeof payload.symbol !== "string") throw new TypeError("bad payload");
    const symbol = payload.symbol.toLowerCase();
    const windowSeconds = payload.window_seconds === undefined ? null : Number(payload.window_seconds);
    const key = this.keyFor(channel, symbol, windowSeconds);
    if (!key) return;
    const history = snapshot ? (Array.isArray(payload.data) ? payload.data.filter(isObj).map(pointOf) : []) : [];
    const point = snapshot ? history[history.length - 1] : pointOf(payload);
    if (!point) return;
    const ts = typeof m.ts === "number" ? m.ts : point.timestamp;
    this.ws.observeLag(point.timestamp);
    this.staleness.touch(key);
    this.opts.onPrice?.({
      ...point,
      key,
      channel,
      symbol,
      windowSeconds,
      receivedAt: typeof payload.received_at === "number" ? payload.received_at : null,
      carriedForward: typeof payload.is_carried_forward === "boolean" ? payload.is_carried_forward : null,
      snapshot,
      history,
      seq,
      ts,
    });
  }

  private keyFor(channel: string, symbol: string, windowSeconds: number | null): string | null {
    for (const [key, sub] of this.interest.entriesList()) {
      if (sub.channel !== channel || sub.filter.symbol !== symbol) continue;
      const w = sub.filter.window_seconds;
      if (w !== undefined && windowSeconds !== null && Number(w) !== windowSeconds) continue;
      return key;
    }
    return null;
  }

  private resubscribeChannel(channel: string): void {
    this.seq.delete(channel);
    const keys = this.interest
      .entriesList()
      .filter(([, s]) => s.channel === channel)
      .map(([k]) => k);
    this.enqueue("unsubscribe", keys);
    this.enqueue("subscribe", keys);
  }
}

function pointOf(p: Obj): PolyboltPoint {
  const raw = p.full_accuracy_value ?? p.value;
  const timestamp = typeof p.timestamp === "number" ? p.timestamp : Number(p.timestamp);
  if (!Number.isFinite(timestamp)) throw new TypeError("bad point timestamp");
  return { timestamp, value: decOfRound(raw, REF_SCALE, "halfEven") };
}

function parseKey(key: string): PolyboltSubscription {
  const i = key.indexOf("|");
  return { channel: key.slice(0, i), filter: JSON.parse(key.slice(i + 1)) as PolyboltFilter };
}
