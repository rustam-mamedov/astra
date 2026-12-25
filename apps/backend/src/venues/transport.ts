import diagnosticsChannel from "node:diagnostics_channel";
import type { LookupFunction } from "node:net";
import { errors as undiciErrors, Pool, type Dispatcher } from "undici";
import { classifyVenueError, errorMessageOf, VenueError } from "./errors.js";
import { parseJson } from "./json.js";
import { venueMetrics, type VenueMetrics } from "./metrics.js";

/**
 * HTTP transport of the venue clients: one undici `Pool` per origin with keep-alive,
 * `pipelining: 1`, connect 2 s / headers 3 s / body 5 s, optional HTTP/2, lossless JSON, rate-limit
 * headers and errors normalised to `VenueError`.
 */

export type HttpMethod = "GET" | "POST" | "DELETE" | "PUT";
export type Query = Record<string, string | number | boolean | undefined | null>;

export interface HttpRequest {
  method: HttpMethod;
  /** Path without the query string — the one that is signed. */
  path: string;
  query?: Query;
  /** Serialised body: the exact bytes that are sent (and signed). */
  body?: string;
  headers?: Record<string, string>;
  /** Metric label; defaults to `path` with ids collapsed. */
  route?: string;
  signal?: AbortSignal;
  /** Statuses that are returned instead of thrown (e.g. 400 on a heartbeat carries the expected id). */
  accept?: readonly number[];
}

export interface RateLimitInfo {
  remaining: number | null;
  /** Seconds until the bucket refills, as reported. */
  reset: number | null;
  tier: string | null;
  warning: boolean;
  retryAfterMs: number | null;
}

export interface HttpResponse<T = unknown> {
  status: number;
  headers: Record<string, string>;
  body: T;
  text: string;
  rateLimit: RateLimitInfo;
  durationMs: number;
}

export interface TransportOptions {
  origin: string;
  /** Metric / log label: `clob`, `gamma`, `data`, `relayer`, `geoblock`. */
  service: string;
  connections?: number;
  allowH2?: boolean;
  connectTimeoutMs?: number;
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
  metrics?: VenueMetrics;
  /** Called with the rate-limit headers of every response (`AccountRateLimiter`). */
  onRateLimit?: (info: RateLimitInfo, req: HttpRequest, status: number) => void;
  /** Custom DNS resolver of the pool's sockets (execution workers cache answers for 60 s). */
  lookup?: LookupFunction;
  /** Tests: a mock dispatcher instead of a real pool. */
  dispatcher?: Dispatcher;
  userAgent?: string;
}

const DEFAULTS = { connections: 16, connectTimeoutMs: 2_000, headersTimeoutMs: 3_000, bodyTimeoutMs: 5_000 };

export function buildQuery(q: Query | undefined): string {
  if (!q) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null) continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join("&")}` : "";
}

/** `/data/order/0xabc…` → `/data/order/:id` so metric labels stay bounded. */
export function routeOf(path: string): string {
  return path
    .replace(/\/0x[0-9a-fA-F]{8,}/g, "/:id")
    .replace(/\/\d{6,}/g, "/:id")
    .replace(/\/[0-9a-f-]{36}(?=\/|$)/gi, "/:id");
}

function parseRetryAfter(h: string | undefined, body: unknown): number | null {
  if (h !== undefined && h !== "") {
    const s = Number(h);
    if (Number.isFinite(s) && s >= 0) return Math.ceil(s * 1000);
    const at = Date.parse(h);
    if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  }
  if (body && typeof body === "object") {
    const r = (body as Record<string, unknown>).retry_after_seconds;
    const s = typeof r === "number" ? r : typeof r === "string" ? Number(r) : NaN;
    if (Number.isFinite(s) && s >= 0) return Math.ceil(s * 1000);
  }
  return null;
}

function intHeader(v: string | undefined): number | null {
  if (v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function parseRateLimit(headers: Record<string, string>, body: unknown): RateLimitInfo {
  return {
    remaining: intHeader(headers["poly-ratelimit-remaining"]),
    reset: intHeader(headers["poly-ratelimit-reset"]),
    tier: headers["poly-ratelimit-tier"] ?? null,
    warning: (headers["poly-ratelimit-warning"] ?? "").toLowerCase() === "true",
    retryAfterMs: parseRetryAfter(headers["retry-after"], body),
  };
}

function flattenHeaders(h: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

function networkError(err: unknown, service: string): VenueError {
  if (err instanceof VenueError) return err;
  const timeout =
    err instanceof undiciErrors.ConnectTimeoutError ||
    err instanceof undiciErrors.HeadersTimeoutError ||
    err instanceof undiciErrors.BodyTimeoutError ||
    (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
  const msg = err instanceof Error ? err.message : String(err);
  return new VenueError(
    "network",
    `${service}: ${timeout ? "timeout" : "network error"} (${msg})`,
    null,
    null,
    timeout ? "timeout" : null,
  );
}

// Queue wait = request created → headers written to a socket. Requests are matched by identity (undici
// shares one request object across its channels); only origins of our transports are measured. Several transports
// may share an origin (the engine's CLOB clients): the entry lives while any of them is open and measures under the
// first one's service.
const queueStart = new WeakMap<object, number>();
const originServices = new Map<string, { service: string; metrics: VenueMetrics; refs: number }>();
let channelsHooked = false;
function hookQueueWait(): void {
  if (channelsHooked) return;
  channelsHooked = true;
  diagnosticsChannel.channel("undici:request:create").subscribe((msg) => {
    const { request } = msg as { request: { origin: string | URL } };
    if (originServices.has(String(request.origin).replace(/\/$/, ""))) queueStart.set(request, performance.now());
  });
  diagnosticsChannel.channel("undici:client:sendHeaders").subscribe((msg) => {
    const { request } = msg as { request: { origin: string | URL } };
    const t0 = queueStart.get(request);
    if (t0 === undefined) return;
    queueStart.delete(request);
    const s = originServices.get(String(request.origin).replace(/\/$/, ""));
    s?.metrics.httpQueueWait.observe({ service: s.service }, (performance.now() - t0) / 1000);
  });
}

export class HttpTransport {
  readonly origin: string;
  readonly service: string;
  private readonly dispatcher: Dispatcher;
  private readonly ownsDispatcher: boolean;
  private readonly metrics: VenueMetrics;
  private readonly userAgent: string;
  private closed = false;

  constructor(private readonly opts: TransportOptions) {
    const url = new URL(opts.origin);
    this.origin = url.origin;
    this.service = opts.service;
    this.metrics = opts.metrics ?? venueMetrics();
    this.userAgent = opts.userAgent ?? "astra/1";
    if (opts.dispatcher) {
      this.dispatcher = opts.dispatcher;
      this.ownsDispatcher = false;
    } else {
      this.dispatcher = new Pool(this.origin, {
        connections: opts.connections ?? DEFAULTS.connections,
        pipelining: 1,
        connectTimeout: opts.connectTimeoutMs ?? DEFAULTS.connectTimeoutMs,
        headersTimeout: opts.headersTimeoutMs ?? DEFAULTS.headersTimeoutMs,
        bodyTimeout: opts.bodyTimeoutMs ?? DEFAULTS.bodyTimeoutMs,
        keepAliveTimeout: 60_000,
        keepAliveMaxTimeout: 600_000,
        allowH2: opts.allowH2 ?? false,
        ...(opts.lookup ? { connect: { lookup: opts.lookup } } : {}),
      });
      this.ownsDispatcher = true;
    }
    const entry = originServices.get(this.origin);
    if (entry) entry.refs++;
    else originServices.set(this.origin, { service: this.service, metrics: this.metrics, refs: 1 });
    hookQueueWait();
  }

  async request<T = unknown>(req: HttpRequest): Promise<HttpResponse<T>> {
    const route = req.route ?? `${req.method} ${routeOf(req.path)}`;
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": this.userAgent,
      ...req.headers,
    };
    if (req.body !== undefined) headers["content-type"] ??= "application/json";
    const t0 = performance.now();
    try {
      const res = await this.dispatcher.request({
        origin: this.origin,
        method: req.method,
        path: req.path + buildQuery(req.query),
        headers,
        body: req.body,
        signal: req.signal,
      });
      const status = res.statusCode;
      const text = await res.body.text();
      const hdrs = flattenHeaders(res.headers);
      let body: unknown = text;
      if (text !== "") {
        try {
          body = parseJson(text);
        } catch {
          body = text;
        }
      }
      const rateLimit = parseRateLimit(hdrs, body);
      const durationMs = performance.now() - t0;
      this.metrics.httpDuration.observe({ service: this.service, route, status: String(status) }, durationMs / 1000);
      if (rateLimit.warning) this.metrics.rateLimitWouldReject.inc({ service: this.service, route });
      this.opts.onRateLimit?.(rateLimit, req, status);
      if ((status >= 200 && status < 300) || req.accept?.includes(status)) {
        return { status, headers: hdrs, body: body as T, text, rateLimit, durationMs };
      }
      const code = body && typeof body === "object" ? (body as Record<string, unknown>).code : undefined;
      throw classifyVenueError({
        status,
        message: errorMessageOf(body, text),
        retryAfterMs: rateLimit.retryAfterMs,
        code: typeof code === "string" ? code : null,
        body,
      });
    } catch (err) {
      if (err instanceof VenueError) throw err;
      this.metrics.httpDuration.observe(
        { service: this.service, route, status: "error" },
        (performance.now() - t0) / 1000,
      );
      throw networkError(err, this.service);
    }
  }

  get<T = unknown>(path: string, query?: Query, extra: Partial<HttpRequest> = {}): Promise<HttpResponse<T>> {
    return this.request<T>({ ...extra, method: "GET", path, query });
  }

  /**
   * Opens `n` connections ahead of the first order (TLS handshake off the hot path) by firing
   * `n` concurrent GETs of a cheap path. Errors are ignored: warm-up is best effort.
   */
  async warmup(path: string, n: number): Promise<number> {
    const results = await Promise.allSettled(
      Array.from({ length: n }, () => this.get(path, undefined, { route: "warmup" })),
    );
    return results.filter((r) => r.status === "fulfilled").length;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const entry = originServices.get(this.origin);
    if (entry && --entry.refs === 0) originServices.delete(this.origin);
    if (this.ownsDispatcher) await this.dispatcher.close();
  }
}

/**
 * Venue clock: `GET /time` every 60 s → offset to local time; `POLY_TIMESTAMP` and the order
 * `timestamp` use it. The CLOB reports whole seconds, so the offset is only corrected when it is off by
 * more than the measurement error.
 */
export class ServerClock {
  private offsetMs = 0;

  now(): number {
    return Date.now() + this.offsetMs;
  }

  nowSec(): number {
    return Math.floor(this.now() / 1000);
  }

  get offset(): number {
    return this.offsetMs;
  }

  /** `serverSec` observed between local `t0` and `t1` (ms). */
  observe(serverSec: number, t0: number, t1: number): void {
    // The server read its clock somewhere in [t0, t1] and truncated it to a second, so the true offset
    // lies in [serverSec·1000 − t1, serverSec·1000 + 1000 − t0]. Keep the current one if it fits.
    const lo = serverSec * 1000 - t1;
    const hi = serverSec * 1000 + 1000 - t0;
    if (this.offsetMs < lo || this.offsetMs > hi) this.offsetMs = Math.floor((lo + hi) / 2);
  }
}
