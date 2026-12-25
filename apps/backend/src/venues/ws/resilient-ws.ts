import WebSocket, { type ClientOptions, type RawData } from "ws";
import { parseJson } from "../json.js";
import { venueMetrics, type VenueMetrics } from "../metrics.js";

/**
 * Self-healing WebSocket: reconnect with exponential backoff and jitter, a keepalive strategy
 * (text `PING` / `PONG` or protocol ping frames), close-code policies, metrics (`astra_ws_*`, label `ws`)
 * and an `onOpen` hook where the owner (re)subscribes. Frames that are sent are never logged — they may
 * carry credentials.
 */

export type WsState = "idle" | "connecting" | "open" | "reconnecting" | "stopped";

export type Keepalive =
  /** Application-level text ping (CLOB): reconnect after `maxMissed` pings in a row without a pong. */
  | { kind: "text"; ping: string; pong: string; intervalMs: number; maxMissed: number }
  /**
   * Protocol ping frames (PolyBolt, Binance): `ws` answers server pings by itself. With `silenceMs` the
   * connection is recycled when nothing (message or ping) arrived for that long; `pingIntervalMs` sends
   * client pings as well.
   */
  | { kind: "frames"; silenceMs?: number; pingIntervalMs?: number }
  | { kind: "none" };

export const CLOB_KEEPALIVE: Keepalive = { kind: "text", ping: "PING", pong: "PONG", intervalMs: 10_000, maxMissed: 2 };

export interface BackoffOptions {
  initialMs?: number;
  maxMs?: number;
  /** A connection that stayed open this long resets the backoff. */
  stableMs?: number;
}

/** What to do after a close; `undefined` from a policy = default reconnect with backoff. */
export type CloseDecision = { action: "stop" } | { action: "reconnect"; delayMs?: number };

/** The subset of the `ws` client used here (tests inject fakes). */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(): void;
  on(event: "open", listener: () => void): this;
  on(event: "message", listener: (data: RawData, isBinary: boolean) => void): this;
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  on(event: "ping" | "pong", listener: (data: Buffer) => void): this;
  removeAllListeners(): this;
}

export type SocketFactory = (url: string, opts: ClientOptions) => WebSocketLike;

/** Structural pino subset (`logger.warn({ ... }, "msg")`). */
export interface WsLogger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/**
 * Hot-path parse failures: the event is dropped, counted, and logged as WARN at most once per
 * `intervalMs`; the WARN carries how many drops it stands for.
 */
export class DropReporter {
  private lastWarnAt = -Infinity;
  private suppressed = 0;
  private readonly metrics: VenueMetrics;

  constructor(
    private readonly ws: string,
    private readonly logger: WsLogger | undefined,
    metrics: VenueMetrics | undefined,
    private readonly intervalMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {
    this.metrics = metrics ?? venueMetrics();
  }

  drop(fields: object, msg: string): void {
    this.metrics.wsDropped.inc({ ws: this.ws });
    const t = this.now();
    if (t - this.lastWarnAt < this.intervalMs) {
      this.suppressed++;
      return;
    }
    this.logger?.warn({ ...fields, ws: this.ws, dropped: this.suppressed + 1 }, msg);
    this.lastWarnAt = t;
    this.suppressed = 0;
  }
}

/** Transport knobs shared by the venue WS clients; tests shorten intervals and inject sockets. */
export interface WsTuning {
  keepalive?: Keepalive;
  backoff?: BackoffOptions;
  connectTimeoutMs?: number;
  createSocket?: SocketFactory;
  random?: () => number;
  logger?: WsLogger;
  metrics?: VenueMetrics;
}

export interface ResilientWsOptions extends WsTuning {
  /** Metric label and log context. */
  name: string;
  /** Evaluated on every (re)connect, so it can carry the current subscriptions. */
  url: string | (() => string);
  closePolicy?: (code: number, reason: string) => CloseDecision | undefined;
  maxPayload?: number;
  /** Frames larger than this are refused by `send` (bytes). */
  maxSendBytes?: number;
  onOpen?: () => void;
  /** Every text frame except the keepalive pong. */
  onMessage?: (text: string) => void;
  /** Frames that parse as JSON (lossless: decimals stay strings). */
  onJson?: (value: unknown) => void;
  onClose?: (code: number, reason: string) => void;
  onStateChange?: (state: WsState, prev: WsState) => void;
  /** The close policy stopped the socket for good. */
  onStopped?: (code: number, reason: string) => void;
}

const DEFAULT_BACKOFF = { initialMs: 100, maxMs: 5_000, stableMs: 5_000 };

/** Exponential backoff with "equal jitter": `[cap/2, cap]`, `cap = min(max, initial·2^attempt)`, never below `initial`. */
export function backoffDelay(
  attempt: number,
  initialMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const cap = Math.min(maxMs, initialMs * 2 ** Math.min(attempt, 30));
  return Math.max(initialMs, Math.floor(cap / 2 + (random() * cap) / 2));
}

/**
 * Monotonic time (`process.hrtime.bigint()`) the frame being handled was received: readable from any handler
 * run synchronously by `onMessage` / `onJson` (the engine's latency measurements start there).
 */
let rxNs = 0n;
export function frameReceivedNs(): bigint {
  return rxNs;
}

export class ResilientWs {
  readonly name: string;
  private _state: WsState = "idle";
  private socket: WebSocketLike | null = null;
  private attempt = 0;
  private openedAt = 0;
  private opens = 0;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private keepTimer: NodeJS.Timeout | undefined;
  private silenceTimer: NodeJS.Timeout | undefined;
  private missed = 0;
  private awaitingPong = false;
  private lastInbound = 0;
  private closeWaiters: (() => void)[] = [];
  private readonly metrics: VenueMetrics;
  private readonly backoff: Required<BackoffOptions>;
  private readonly keepalive: Keepalive;
  private readonly random: () => number;

  constructor(private readonly opts: ResilientWsOptions) {
    this.name = opts.name;
    this.metrics = opts.metrics ?? venueMetrics();
    this.backoff = { ...DEFAULT_BACKOFF, ...opts.backoff };
    this.keepalive = opts.keepalive ?? { kind: "none" };
    this.random = opts.random ?? Math.random;
  }

  get state(): WsState {
    return this._state;
  }

  get isOpen(): boolean {
    return this._state === "open" && this.socket?.readyState === WebSocket.OPEN;
  }

  /** Number of successful opens so far; a per-connection generation for sequence tracking. */
  get connectionCount(): number {
    return this.opens;
  }

  start(): void {
    if (this._state !== "idle") return;
    this.connect();
  }

  /** Sends a text frame; `false` when not open (the owner replays on the next `onOpen`). */
  send(text: string): boolean {
    const s = this.socket;
    if (!this.isOpen || !s) return false;
    if (this.opts.maxSendBytes !== undefined && Buffer.byteLength(text) > this.opts.maxSendBytes) {
      this.opts.logger?.error({ ws: this.name, bytes: Buffer.byteLength(text) }, "ws frame too large, not sent");
      return false;
    }
    s.send(text, (err) => {
      if (err) this.opts.logger?.warn({ ws: this.name, err: err.message }, "ws send failed");
    });
    return true;
  }

  /** Like `send`, resolving once the frame was handed to the OS; rejects when not open or on error. */
  sendAsync(text: string): Promise<void> {
    const s = this.socket;
    if (!this.isOpen || !s) return Promise.reject(new Error(`${this.name}: not connected`));
    return new Promise((resolve, reject) =>
      s.send(text, (err) => (err ? reject(new Error(`${this.name}: send failed (${err.message})`)) : resolve())),
    );
  }

  /** Records venue-timestamp lag (ms since epoch) for this socket. */
  observeLag(venueTsMs: number | null): void {
    if (venueTsMs === null || !Number.isFinite(venueTsMs)) return;
    this.metrics.wsLag.observe({ ws: this.name }, Math.max(0, Date.now() - venueTsMs) / 1000);
  }

  /** Drops the current connection and reconnects right away (backoff still applies to failures). */
  reconnect(reason: string): void {
    if (this._state === "stopped" || this._state === "idle") return;
    this.opts.logger?.info({ ws: this.name, reason }, "ws reconnect requested");
    if (this.socket) this.socket.terminate();
    else if (this._state === "reconnecting") {
      clearTimeout(this.reconnectTimer);
      this.connect();
    }
  }

  /** Graceful close, no reconnect. Resolves when the socket is closed (terminated after `timeoutMs`). */
  close(code = 1000, reason = "", timeoutMs = 1_000): Promise<void> {
    clearTimeout(this.reconnectTimer);
    this.stopKeepalive();
    const s = this.socket;
    this.setState("stopped");
    if (!s) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(() => s.terminate(), timeoutMs);
      this.closeWaiters.push(() => {
        clearTimeout(t);
        resolve();
      });
      try {
        if (s.readyState === WebSocket.CONNECTING) s.terminate();
        else s.close(code, reason);
      } catch {
        s.terminate();
      }
    });
  }

  private setState(next: WsState): void {
    const prev = this._state;
    if (prev === next) return;
    this._state = next;
    this.opts.onStateChange?.(next, prev);
  }

  private connect(): void {
    if (this._state === "stopped") return;
    if (this._state === "idle") this.setState("connecting");
    let sock: WebSocketLike;
    try {
      const url = typeof this.opts.url === "function" ? this.opts.url() : this.opts.url;
      const clientOpts: ClientOptions = {
        handshakeTimeout: this.opts.connectTimeoutMs ?? 10_000,
        maxPayload: this.opts.maxPayload ?? 16 * 1024 * 1024,
        perMessageDeflate: false,
      };
      sock = this.opts.createSocket ? this.opts.createSocket(url, clientOpts) : new WebSocket(url, clientOpts);
    } catch (err) {
      this.opts.logger?.error({ ws: this.name, err: (err as Error).message }, "ws connect failed");
      this.scheduleReconnect(undefined);
      return;
    }
    this.socket = sock;
    sock.on("open", () => this.handleOpen(sock));
    sock.on("message", (data, isBinary) => this.handleMessage(sock, data, isBinary));
    sock.on("ping", () => {
      if (sock === this.socket) this.lastInbound = Date.now();
    });
    sock.on("pong", () => {
      if (sock === this.socket) this.lastInbound = Date.now();
    });
    sock.on("error", (err) => {
      if (sock === this.socket) this.opts.logger?.warn({ ws: this.name, err: err.message }, "ws error");
    });
    sock.on("close", (code, reason) => this.handleClose(sock, code, reason.toString("utf8")));
  }

  private handleOpen(sock: WebSocketLike): void {
    if (sock !== this.socket) return;
    if (this._state === "stopped") {
      sock.close(1000);
      return;
    }
    if (this.opens > 0) this.metrics.wsReconnects.inc({ ws: this.name });
    this.opens++;
    this.openedAt = Date.now();
    this.lastInbound = this.openedAt;
    this.metrics.wsConnected.inc({ ws: this.name });
    this.setState("open");
    this.startKeepalive(sock);
    try {
      this.opts.onOpen?.();
    } catch (err) {
      this.opts.logger?.error({ ws: this.name, err: (err as Error).message }, "ws onOpen handler failed");
    }
  }

  private handleMessage(sock: WebSocketLike, data: RawData, isBinary: boolean): void {
    if (sock !== this.socket) return;
    rxNs = process.hrtime.bigint();
    this.lastInbound = Date.now();
    const text = isBinary ? null : rawToString(data);
    if (text === null) return;
    const ka = this.keepalive;
    if (ka.kind === "text" && text === ka.pong) {
      this.awaitingPong = false;
      this.missed = 0;
      return;
    }
    this.metrics.wsMessages.inc({ ws: this.name });
    try {
      this.opts.onMessage?.(text);
      if (this.opts.onJson) {
        let value: unknown;
        try {
          value = parseJson(text);
        } catch {
          return;
        }
        this.opts.onJson(value);
      }
    } catch (err) {
      this.opts.logger?.error({ ws: this.name, err: (err as Error).message }, "ws message handler failed");
    }
  }

  private handleClose(sock: WebSocketLike, code: number, reason: string): void {
    if (sock !== this.socket) return;
    sock.removeAllListeners();
    // Swallow late errors of the dead socket.
    sock.on("error", () => {});
    this.socket = null;
    this.stopKeepalive();
    const wasOpen = this.openedAt > 0;
    if (wasOpen) this.metrics.wsConnected.dec({ ws: this.name });
    if (wasOpen && Date.now() - this.openedAt >= this.backoff.stableMs) this.attempt = 0;
    this.openedAt = 0;
    const waiters = this.closeWaiters.splice(0);
    for (const w of waiters) w();
    try {
      this.opts.onClose?.(code, reason);
    } catch (err) {
      this.opts.logger?.error({ ws: this.name, err: (err as Error).message }, "ws onClose handler failed");
    }
    if (this._state === "stopped") return;
    const decision = this.opts.closePolicy?.(code, reason);
    if (decision?.action === "stop") {
      this.opts.logger?.error({ ws: this.name, code, reason }, "ws stopped by close code");
      this.setState("stopped");
      this.opts.onStopped?.(code, reason);
      return;
    }
    this.opts.logger?.warn({ ws: this.name, code, reason }, "ws closed, reconnecting");
    this.scheduleReconnect(decision?.delayMs);
  }

  private scheduleReconnect(delayMs: number | undefined): void {
    if (this._state === "stopped") return;
    this.setState("reconnecting");
    const delay = delayMs ?? backoffDelay(this.attempt, this.backoff.initialMs, this.backoff.maxMs, this.random);
    this.attempt++;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private startKeepalive(sock: WebSocketLike): void {
    this.stopKeepalive();
    const ka = this.keepalive;
    if (ka.kind === "text") {
      this.missed = 0;
      this.awaitingPong = false;
      this.keepTimer = setInterval(() => {
        if (sock !== this.socket) return;
        if (this.awaitingPong && ++this.missed >= ka.maxMissed) {
          this.opts.logger?.warn({ ws: this.name, missed: this.missed }, "ws pong missed, reconnecting");
          sock.terminate();
          return;
        }
        this.awaitingPong = true;
        this.send(ka.ping);
      }, ka.intervalMs);
    } else if (ka.kind === "frames") {
      if (ka.pingIntervalMs) {
        this.keepTimer = setInterval(() => {
          if (sock === this.socket && sock.readyState === WebSocket.OPEN) sock.ping();
        }, ka.pingIntervalMs);
      }
      if (ka.silenceMs) {
        const silence = ka.silenceMs;
        const check = Math.max(10, Math.floor(silence / 4));
        this.silenceTimer = setInterval(() => {
          if (sock !== this.socket) return;
          if (Date.now() - this.lastInbound >= silence) {
            this.opts.logger?.warn({ ws: this.name, silenceMs: silence }, "ws silent, reconnecting");
            sock.terminate();
          }
        }, check);
      }
    }
  }

  private stopKeepalive(): void {
    clearInterval(this.keepTimer);
    clearInterval(this.silenceTimer);
    this.keepTimer = undefined;
    this.silenceTimer = undefined;
  }
}

function rawToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}
