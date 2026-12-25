/**
 * HTTP contract shared by the frontend client and the backend: route table, error codes,
 * error body, pagination, headers and the NDJSON test-connection stream.
 */
import { z } from "zod";
import type { AstraApi, ConnectionProgress, TestConnectionResult } from "./api.js";

export const API_PREFIX = "/api/v1";

/** Required on every non-GET request: a cross-site form cannot set it (CSRF protection). */
export const CLIENT_HEADER = "X-Astra-Client";
export const CLIENT_HEADER_VALUE = "web";
/** Sent by money mutations; one uuid per dialog opening. */
export const IDEMPOTENCY_HEADER = "Idempotency-Key";
export const SESSION_COOKIE = "astra_sid";

/* ---------------------------------------------------------------- errors */

export const API_ERROR_CODES = [
  "UNAUTHORIZED",
  "VALIDATION",
  "NOT_FOUND",
  "NAME_TAKEN",
  "ACTION_NOT_ALLOWED",
  "INSUFFICIENT_UNALLOCATED",
  "INSUFFICIENT_FREE_CASH",
  "ACCOUNT_NOT_TRADABLE",
  "ACCOUNT_IN_USE",
  "STOP_LOSS_BREACHED",
  "KILL_SWITCH_CONFIRM_REQUIRED",
  "VERIFICATION_EXPIRED",
  "PENDING_REDEMPTION",
  "IDEMPOTENCY_CONFLICT",
  "EXCHANGE_ERROR",
  "ENGINE_UNAVAILABLE",
  "TIMEOUT",
  "RATE_LIMITED",
  "INTERNAL",
] as const;
export const ApiErrorCodeSchema = z.enum(API_ERROR_CODES);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

/** HTTP status per error code. */
export const API_ERROR_STATUS: Record<ApiErrorCode, number> = {
  UNAUTHORIZED: 401,
  VALIDATION: 400,
  NOT_FOUND: 404,
  NAME_TAKEN: 409,
  ACTION_NOT_ALLOWED: 409,
  INSUFFICIENT_UNALLOCATED: 409,
  INSUFFICIENT_FREE_CASH: 409,
  ACCOUNT_NOT_TRADABLE: 409,
  ACCOUNT_IN_USE: 409,
  STOP_LOSS_BREACHED: 409,
  KILL_SWITCH_CONFIRM_REQUIRED: 409,
  VERIFICATION_EXPIRED: 409,
  PENDING_REDEMPTION: 409,
  IDEMPOTENCY_CONFLICT: 409,
  EXCHANGE_ERROR: 502,
  ENGINE_UNAVAILABLE: 503,
  TIMEOUT: 504,
  RATE_LIMITED: 429,
  INTERNAL: 500,
};

/** `details` of `ACTION_NOT_ALLOWED`: the same text the UI shows as the disabled-action tooltip. */
export interface ActionNotAllowedDetails {
  reason: string;
}

/** Error body: `{ error: { code, message, details? } }`; `message` is ready toast text. */
export const ApiErrorBodySchema = z.object({
  error: z.object({ code: ApiErrorCodeSchema, message: z.string(), details: z.unknown().optional() }),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

/** Error every `AstraApi` implementation throws; `message` is user-facing (toast text). */
export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly details?: unknown;
  constructor(code: ApiErrorCode, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
    this.name = "ApiError";
  }
}

/* ---------------------------------------------------------------- pagination */

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  /** Number of items matching the filters across all pages, when the server can count them cheaply. */
  total?: number;
}
export const pageSchema = <T extends z.ZodType>(item: T) =>
  z.object({
    items: z.array(item),
    nextCursor: z.string().nullable(),
    total: z.number().int().nonnegative().optional(),
  });

export const PAGE_LIMIT_DEFAULT = 200;
export const PAGE_LIMIT_MAX = 1000;
/** Bot ids per `leaderboard.roiSeries` request; clients split longer lists. */
export const ROI_SERIES_MAX_IDS = 100;

/* ---------------------------------------------------------------- test connection stream */

export const NDJSON_CONTENT_TYPE = "application/x-ndjson";
export type TestConnectionLine =
  ({ type: "progress" } & ConnectionProgress) | ({ type: "result" } & TestConnectionResult);

/* ---------------------------------------------------------------- routes */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export interface Route {
  method: HttpMethod;
  /** Path template relative to `API_PREFIX`; `:param` segments are substituted by `buildPath`. */
  path: string;
}

/** `"bots.topUp"`, `"accounts.list"`, … — one key per `AstraApi` method. */
export type ApiMethod = {
  [G in keyof AstraApi]: `${G & string}.${keyof AstraApi[G] & string}`;
}[keyof AstraApi];

export const ROUTES = {
  "auth.login": { method: "POST", path: "/auth/login" },
  "auth.logout": { method: "POST", path: "/auth/logout" },
  "auth.me": { method: "GET", path: "/auth/me" },

  "accounts.list": { method: "GET", path: "/accounts" },
  "accounts.get": { method: "GET", path: "/accounts/:id" },
  "accounts.isNameAvailable": { method: "GET", path: "/accounts/name-available" },
  "accounts.testConnection": { method: "POST", path: "/accounts/test-connection" },
  "accounts.create": { method: "POST", path: "/accounts" },
  "accounts.updateCredentials": { method: "PUT", path: "/accounts/:id/credentials" },
  "accounts.setupApprovals": { method: "POST", path: "/accounts/:id/approvals" },
  "accounts.rename": { method: "PATCH", path: "/accounts/:id" },
  "accounts.sync": { method: "POST", path: "/accounts/:id/sync" },
  "accounts.delete": { method: "DELETE", path: "/accounts/:id" },
  "accounts.unattributedPositions": { method: "GET", path: "/accounts/:id/unattributed-positions" },

  "paperAccounts.create": { method: "POST", path: "/accounts/paper" },
  "paperAccounts.deposit": { method: "POST", path: "/accounts/:id/paper/deposit" },
  "paperAccounts.withdraw": { method: "POST", path: "/accounts/:id/paper/withdraw" },
  "paperAccounts.ledger": { method: "GET", path: "/accounts/:id/paper/ledger" },

  "strategies.list": { method: "GET", path: "/strategies" },
  "strategies.get": { method: "GET", path: "/strategies/:id" },

  "markets.list": { method: "GET", path: "/markets" },

  "bots.list": { method: "GET", path: "/bots" },
  "bots.get": { method: "GET", path: "/bots/:id" },
  "bots.isNameAvailable": { method: "GET", path: "/bots/name-available" },
  "bots.create": { method: "POST", path: "/bots" },
  "bots.start": { method: "POST", path: "/bots/:id/start" },
  "bots.pause": { method: "POST", path: "/bots/:id/pause" },
  "bots.resume": { method: "POST", path: "/bots/:id/resume" },
  "bots.stop": { method: "POST", path: "/bots/:id/stop" },
  "bots.rename": { method: "PATCH", path: "/bots/:id" },
  "bots.updateSettings": { method: "PUT", path: "/bots/:id/settings" },
  "bots.topUp": { method: "POST", path: "/bots/:id/top-up" },
  "bots.withdraw": { method: "POST", path: "/bots/:id/withdraw" },
  "bots.archive": { method: "POST", path: "/bots/:id/archive" },
  "bots.unarchive": { method: "POST", path: "/bots/:id/unarchive" },
  "bots.closePosition": { method: "POST", path: "/bots/:id/positions/:positionId/close" },
  "bots.cancelOrder": { method: "POST", path: "/bots/:id/orders/:orderId/cancel" },
  "bots.positions": { method: "GET", path: "/bots/:id/positions" },
  "bots.orders": { method: "GET", path: "/bots/:id/orders" },
  "bots.trades": { method: "GET", path: "/bots/:id/trades" },
  "bots.logs": { method: "GET", path: "/bots/:id/logs" },
  "bots.ledger": { method: "GET", path: "/bots/:id/ledger" },
  "bots.equity": { method: "GET", path: "/bots/:id/equity" },
  "bots.exportUrl": { method: "GET", path: "/bots/:id/export/:kind" },

  "groups.list": { method: "GET", path: "/groups" },
  "groups.create": { method: "POST", path: "/groups" },
  "groups.rename": { method: "PATCH", path: "/groups/:id" },
  "groups.remove": { method: "DELETE", path: "/groups/:id" },
  "groups.move": { method: "POST", path: "/groups/move" },

  "overview.equity": { method: "GET", path: "/overview/equity" },
  "overview.activity": { method: "GET", path: "/overview/activity" },
  "overview.markers": { method: "GET", path: "/overview/markers" },

  "leaderboard.periodMetrics": { method: "GET", path: "/leaderboard/period-metrics" },
  "leaderboard.roiSeries": { method: "GET", path: "/leaderboard/roi-series" },

  "notifications.list": { method: "GET", path: "/notifications" },
  "notifications.markRead": { method: "POST", path: "/notifications/:id/read" },
  "notifications.markAllRead": { method: "POST", path: "/notifications/read-all" },

  "system.state": { method: "GET", path: "/system/state" },
  "system.activateKillSwitch": { method: "POST", path: "/system/kill-switch" },
  "system.dismissKillSwitch": { method: "DELETE", path: "/system/kill-switch" },
  "system.updateSettings": { method: "PUT", path: "/system/settings" },
} as const satisfies Record<ApiMethod, Route>;

export const HEALTH_ROUTES = { live: "/healthz", ready: "/readyz" } as const;

/**
 * Substitutes `:param` segments (URI-encoded) and appends a query string. Array values become repeated
 * comma-joined params (`ids=a,b`); `undefined` / `null` values are skipped.
 */
export function buildPath(
  template: string,
  params: Record<string, string> = {},
  query: Record<string, string | number | boolean | readonly string[] | null | undefined> = {},
): string {
  const path = template.replace(/:([A-Za-z]+)/g, (_, name: string) => {
    const v = params[name];
    if (v === undefined) throw new Error(`Missing path param "${name}" for ${template}`);
    return encodeURIComponent(v);
  });
  const parts: string[] = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    const str = typeof v === "object" ? v.join(",") : String(v);
    if (typeof v === "object" && v.length === 0) continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(str)}`);
  }
  return parts.length > 0 ? `${path}?${parts.join("&")}` : path;
}
