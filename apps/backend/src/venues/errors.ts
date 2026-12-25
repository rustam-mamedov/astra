/**
 * Normalised venue errors. The venue answers with free-text messages; `classifyVenueError`
 * maps them through `ERROR_RULES`, first match wins.
 */

export type VenueErrorKind =
  | "auth"
  | "rate_limit"
  | "validation"
  | "balance"
  | "market_closed"
  | "restart"
  | "post_only_mode"
  | "trading_disabled"
  | "cancel_only"
  | "close_only"
  | "fok_killed"
  | "network"
  | "unknown";

/** Finer reason inside a kind, where the engine reacts differently. */
export type VenueErrorReason =
  | "tick_size"
  | "min_size"
  | "duplicated"
  | "invalid_expiration"
  | "post_only_crosses"
  | "self_trade"
  | "not_ready"
  | "order_timed_out"
  | "no_matching_orders"
  | "banned"
  | "invalid_heartbeat"
  | "too_many_orders"
  | "timeout"
  | "unsupported_token";

export class VenueError extends Error {
  override readonly name = "VenueError";
  constructor(
    readonly kind: VenueErrorKind,
    message: string,
    readonly httpStatus: number | null = null,
    readonly retryAfterMs: number | null = null,
    readonly reason: VenueErrorReason | null = null,
    /** Raw response body (never contains credentials — the venue does not echo them). */
    readonly body?: unknown,
  ) {
    super(message);
  }
}

export const isVenueError = (e: unknown): e is VenueError => e instanceof VenueError;

interface Rule {
  test: RegExp;
  kind: VenueErrorKind;
  reason?: VenueErrorReason;
}

/** Order matters: the more specific message first. Messages come from the venue docs, live answers and the reference client. */
export const ERROR_RULES: readonly Rule[] = [
  { test: /order couldn't be fully filled|FOK orders are fully filled or killed/i, kind: "fok_killed" },
  { test: /no orders found to match with FAK order|FAK orders are partially filled or killed/i, kind: "fok_killed" },
  /** Self-trade prevention: the order would meet a resting order of the same API key. */
  { test: /^order \S+ crosses the book/i, kind: "validation", reason: "self_trade" },
  { test: /invalid post-only order|order crosses book/i, kind: "validation", reason: "post_only_crosses" },
  { test: /breaks minimum tick size rule/i, kind: "validation", reason: "tick_size" },
  { test: /lower than the minimum/i, kind: "validation", reason: "min_size" },
  { test: /^duplicated|duplicated order/i, kind: "validation", reason: "duplicated" },
  { test: /invalid expiration/i, kind: "validation", reason: "invalid_expiration" },
  { test: /too many orders in payload/i, kind: "validation", reason: "too_many_orders" },
  { test: /not enough balance|allowance/i, kind: "balance" },
  { test: /address in closed only mode|closed[- ]only/i, kind: "close_only" },
  { test: /address banned/i, kind: "close_only", reason: "banned" },
  { test: /cancel-only/i, kind: "cancel_only" },
  { test: /post_only_mode|post-only mode/i, kind: "post_only_mode" },
  { test: /trading is disabled/i, kind: "trading_disabled" },
  { test: /market is not yet ready/i, kind: "market_closed", reason: "not_ready" },
  {
    test: /market (is )?(closed|not active|resolved)|orderbook .* does not exist|not accepting orders/i,
    kind: "market_closed",
  },
  { test: /order timed out/i, kind: "network", reason: "order_timed_out" },
  { test: /there are no matching orders/i, kind: "validation", reason: "no_matching_orders" },
  { test: /invalid heartbeat id/i, kind: "validation", reason: "invalid_heartbeat" },
  { test: /unauthorized|invalid api key|invalid l1 request headers|invalid signature|api key/i, kind: "auth" },
];

export interface ErrorContext {
  status: number | null;
  message: string;
  retryAfterMs?: number | null;
  /** JSON `code` (e.g. `post_only_mode`). */
  code?: string | null;
  body?: unknown;
}

export function classifyVenueError(ctx: ErrorContext): VenueError {
  const { status, message } = ctx;
  const retry = ctx.retryAfterMs ?? null;
  if (ctx.code === "post_only_mode") return new VenueError("post_only_mode", message, status, retry, null, ctx.body);
  if (status === 425)
    return new VenueError("restart", message || "Matching engine is restarting", status, retry, null, ctx.body);
  for (const r of ERROR_RULES) {
    if (r.test.test(message)) return new VenueError(r.kind, message, status, retry, r.reason ?? null, ctx.body);
  }
  if (status === 429) return new VenueError("rate_limit", message || "Rate limited", status, retry, null, ctx.body);
  if (status === 401 || status === 403)
    return new VenueError("auth", message || "Unauthorized", status, retry, null, ctx.body);
  // 408 comes from a proxy that gave up waiting: like a 5xx it does not say what the venue did with the request.
  if (status !== null && (status >= 500 || status === 408))
    return new VenueError("network", message || `HTTP ${status}`, status, retry, null, ctx.body);
  if (status !== null && status >= 400)
    return new VenueError("validation", message || `HTTP ${status}`, status, retry, null, ctx.body);
  return new VenueError("unknown", message || "Unknown venue error", status, retry, null, ctx.body);
}

/** `error` / `errorMsg` / `message` from a JSON error body, else the raw text (truncated). */
export function errorMessageOf(body: unknown, text: string): string {
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    for (const k of ["error", "errorMsg", "error_msg", "message"]) {
      const v = b[k];
      if (typeof v === "string" && v) return v;
    }
  }
  if (typeof body === "string" && body) return body.slice(0, 500);
  return text.slice(0, 500);
}
