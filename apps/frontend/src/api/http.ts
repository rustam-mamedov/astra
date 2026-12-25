import type {
  Account,
  ActivityItem,
  AggregatedEquityPoint,
  ApiErrorCode,
  ApiMethod,
  AstraApi,
  Bot,
  BotGroup,
  BotLog,
  BotMarker,
  BudgetLedgerEntry,
  ConnectionProgress,
  EquityPoint,
  KillSwitchResult,
  Market,
  Notification,
  Order,
  Page,
  PaperLedgerEntry,
  PeriodMetrics,
  Position,
  RoiPoint,
  Session,
  StrategySummary,
  SystemState,
  TestConnectionLine,
  TestConnectionResult,
  TradesPage,
} from "@astra/shared";
import {
  API_PREFIX,
  ApiError,
  ApiErrorBodySchema,
  buildPath,
  CLIENT_HEADER,
  CLIENT_HEADER_VALUE,
  IDEMPOTENCY_HEADER,
  ROI_SERIES_MAX_IDS,
  ROUTES,
} from "@astra/shared";

/*
 * REST client of the real backend: routes from the shared `ROUTES` table under `/api/v1`,
 * cookie session (`credentials: "same-origin"`), `X-Astra-Client: web` on every non-GET request,
 * `Idempotency-Key` on money mutations. Error bodies `{ error: { code, message, details? } }` become the
 * shared `ApiError`, exactly like the mock backend throws them. Query objects are passed through as-is
 * (`buildPath` comma-joins arrays and drops `undefined`), so new optional filters need no change here.
 */

type QueryValue = string | number | boolean | readonly string[] | null | undefined;

interface RequestOptions {
  params?: Record<string, string>;
  query?: Record<string, QueryValue>;
  body?: unknown;
  idempotencyKey?: string;
}

export interface HttpApiOptions {
  /** Origin prefix of every URL (default `""`: same origin, the Vite dev proxy / nginx in front). */
  baseUrl?: string;
  /** Injected in tests. */
  fetch?: typeof fetch;
  /** Called when a request (other than login / me) gets `401`: the session expired or was logged out elsewhere. */
  onUnauthorized?: () => void;
}

/** Fallback code when an error response has no valid error body (proxy errors, HTML pages…). */
function codeForStatus(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return "VALIDATION";
    case 401:
      return "UNAUTHORIZED";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "ACTION_NOT_ALLOWED";
    case 429:
      return "RATE_LIMITED";
    case 503:
      return "ENGINE_UNAVAILABLE";
    case 504:
      return "TIMEOUT";
    default:
      return "INTERNAL";
  }
}

function fallbackMessage(status: number): string {
  if (status === 502 || status === 503 || status === 504) return `The server is unavailable (${status})`;
  if (status === 401) return "Not authenticated";
  if (status === 429) return "Too many requests — try again in a minute";
  return `Request failed (${status})`;
}

/** Maps a non-2xx response to the shared `ApiError` (body `{ error: { code, message, details? } }`). */
export async function toApiError(res: Response): Promise<ApiError> {
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    payload = undefined;
  }
  const parsed = ApiErrorBodySchema.safeParse(payload);
  if (parsed.success) {
    const { code, message, details } = parsed.data.error;
    return details === undefined ? new ApiError(code, message) : new ApiError(code, message, details);
  }
  return new ApiError(codeForStatus(res.status), fallbackMessage(res.status));
}

const NETWORK_ERROR = "Cannot reach the server — check your connection";

export function createHttpApi(opts: HttpApiOptions = {}): AstraApi {
  const base = opts.baseUrl ?? "";
  const doFetch: typeof fetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));

  const urlOf = (method: ApiMethod, params?: Record<string, string>, query?: Record<string, QueryValue>) =>
    base + API_PREFIX + buildPath(ROUTES[method].path, params, query);

  async function send(method: ApiMethod, o: RequestOptions = {}): Promise<Response> {
    const route = ROUTES[method];
    const headers: Record<string, string> = { Accept: "application/json" };
    if (o.body !== undefined) headers["Content-Type"] = "application/json";
    if (route.method !== "GET") headers[CLIENT_HEADER] = CLIENT_HEADER_VALUE;
    if (o.idempotencyKey) headers[IDEMPOTENCY_HEADER] = o.idempotencyKey;

    let res: Response;
    try {
      res = await doFetch(urlOf(method, o.params, o.query), {
        method: route.method,
        headers,
        credentials: "same-origin",
        ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      throw new ApiError("INTERNAL", NETWORK_ERROR);
    }
    if (res.ok) return res;
    const error = await toApiError(res);
    if (error.code === "UNAUTHORIZED" && method !== "auth.login" && method !== "auth.me") opts.onUnauthorized?.();
    throw error;
  }

  async function json<T>(method: ApiMethod, o?: RequestOptions): Promise<T> {
    const res = await send(method, o);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  async function empty(method: ApiMethod, o?: RequestOptions): Promise<void> {
    const res = await send(method, o);
    // Drain the body (204 has none) so the connection is released.
    if (res.status !== 204) await res.text().catch(() => "");
  }

  const idem = (key: string) => ({ idempotencyKey: key });

  return {
    auth: {
      login: (username, password, timezone) => json<Session>("auth.login", { body: { username, password, timezone } }),
      logout: () => empty("auth.logout"),
      async me() {
        try {
          return await json<Session>("auth.me");
        } catch (err) {
          if (err instanceof ApiError && err.code === "UNAUTHORIZED") return null;
          throw err;
        }
      },
    },

    accounts: {
      list: () => json<Account[]>("accounts.list"),
      get: (id) => json<Account>("accounts.get", { params: { id } }),
      isNameAvailable: (name, excludeId) => json<boolean>("accounts.isNameAvailable", { query: { name, excludeId } }),
      async testConnection(input, onProgress, o) {
        const res = await send("accounts.testConnection", {
          body: { input, accountId: o?.accountId },
        });
        return readTestConnection(res, onProgress);
      },
      create: (input, verificationId) => json<Account>("accounts.create", { body: { input, verificationId } }),
      updateCredentials: (id, input, verificationId) =>
        json<Account>("accounts.updateCredentials", {
          params: { id },
          body: { input, verificationId },
        }),
      setupApprovals: (id) => json<Account>("accounts.setupApprovals", { params: { id } }),
      rename: (id, name) => json<Account>("accounts.rename", { params: { id }, body: { name } }),
      sync: (id) => json<Account>("accounts.sync", { params: { id } }),
      delete: (id) => empty("accounts.delete", { params: { id } }),
      unattributedPositions: (id) => json<Position[]>("accounts.unattributedPositions", { params: { id } }),
    },

    paperAccounts: {
      create: (input, o) => json<Account>("paperAccounts.create", { body: input, ...idem(o.idempotencyKey) }),
      deposit: (id, input, o) =>
        json<Account>("paperAccounts.deposit", {
          params: { id },
          body: input,
          ...idem(o.idempotencyKey),
        }),
      withdraw: (id, input, o) =>
        json<Account>("paperAccounts.withdraw", {
          params: { id },
          body: input,
          ...idem(o.idempotencyKey),
        }),
      ledger: (id, cursor, limit) =>
        json<Page<PaperLedgerEntry>>("paperAccounts.ledger", {
          params: { id },
          query: { cursor, limit },
        }),
    },

    strategies: {
      list: (scope) => json<StrategySummary[]>("strategies.list", { query: { scope } }),
      get: (id, scope) => json<StrategySummary>("strategies.get", { params: { id }, query: { scope } }),
    },

    markets: {
      async list(q) {
        // An explicit empty selection matches nothing (an empty csv would mean "no filter" on the wire).
        if (q?.ids && q.ids.length === 0) return [];
        return json<Market[]>("markets.list", {
          query: { ids: q?.ids, strategyId: q?.strategyId },
        });
      },
    },

    bots: {
      list: (o) => json<Bot[]>("bots.list", { query: { includeArchived: o?.includeArchived } }),
      get: (id) => json<Bot>("bots.get", { params: { id } }),
      isNameAvailable: (name, excludeId) => json<boolean>("bots.isNameAvailable", { query: { name, excludeId } }),
      create: (input, o) =>
        json<Bot>("bots.create", {
          body: {
            input,
            start: o.start,
            ...(o.confirmKillSwitch !== undefined ? { confirmKillSwitch: o.confirmKillSwitch } : {}),
            ...(o.groupId !== undefined ? { groupId: o.groupId } : {}),
          },
          ...idem(o.idempotencyKey),
        }),
      start: (id, o) =>
        json<Bot>("bots.start", {
          params: { id },
          body: { confirmKillSwitch: o?.confirmKillSwitch },
        }),
      pause: (id) => json<Bot>("bots.pause", { params: { id } }),
      resume: (id, o) =>
        json<Bot>("bots.resume", {
          params: { id },
          body: { confirmKillSwitch: o?.confirmKillSwitch },
        }),
      stop: (id, mode) => json<Bot>("bots.stop", { params: { id }, body: { mode } }),
      rename: (id, name) => json<Bot>("bots.rename", { params: { id }, body: { name } }),
      updateSettings: (id, input) => json<Bot>("bots.updateSettings", { params: { id }, body: input }),
      topUp: (id, amount, o) =>
        json<Bot>("bots.topUp", { params: { id }, body: { amount }, ...idem(o.idempotencyKey) }),
      withdraw: (id, amount, o) =>
        json<Bot>("bots.withdraw", { params: { id }, body: { amount }, ...idem(o.idempotencyKey) }),
      archive: (id, o) =>
        json<Bot>("bots.archive", {
          params: { id },
          body: { withdrawRemaining: o.withdrawRemaining },
          ...idem(o.idempotencyKey),
        }),
      unarchive: (id) => json<Bot>("bots.unarchive", { params: { id } }),
      closePosition: (botId, positionId, o) =>
        empty("bots.closePosition", {
          params: { id: botId, positionId },
          ...idem(o.idempotencyKey),
        }),
      cancelOrder: (botId, orderId) => empty("bots.cancelOrder", { params: { id: botId, orderId } }),
      positions: (id, q) => json<Position[]>("bots.positions", { params: { id }, query: { status: q?.status } }),
      orders: (id, q) =>
        json<Page<Order>>("bots.orders", {
          params: { id },
          query: { ...q },
        }),
      trades: (id, q) => json<TradesPage>("bots.trades", { params: { id }, query: { ...q } }),
      logs: (id, q) =>
        json<Page<BotLog>>("bots.logs", {
          params: { id },
          query: { ...q, search: q.search || undefined },
        }),
      ledger: (id) => json<BudgetLedgerEntry[]>("bots.ledger", { params: { id } }),
      equity: (id, period) => json<EquityPoint[]>("bots.equity", { params: { id }, query: { period } }),
      exportUrl: (id, kind, q = {}) => urlOf("bots.exportUrl", { id, kind }, { ...q, search: q.search || undefined }),
    },

    overview: {
      equity: (period, scope, group) =>
        json<AggregatedEquityPoint[]>("overview.equity", { query: { period, scope, group } }),
      activity: (q) =>
        json<Page<ActivityItem>>("overview.activity", {
          query: { limit: q?.limit, cursor: q?.cursor, scope: q?.scope, group: q?.group },
        }),
      markers: (q) =>
        json<BotMarker[]>("overview.markers", {
          query: { period: q.period, botIds: q.botIds, scope: q.scope },
        }),
    },

    leaderboard: {
      periodMetrics: (period, scope) =>
        json<PeriodMetrics[]>("leaderboard.periodMetrics", { query: { period, scope } }),
      async roiSeries(botIds, period, scope) {
        // The backend takes at most ROI_SERIES_MAX_IDS ids per request: split, then merge.
        const chunks: string[][] = [];
        for (let i = 0; i < botIds.length; i += ROI_SERIES_MAX_IDS)
          chunks.push(botIds.slice(i, i + ROI_SERIES_MAX_IDS));
        const parts = await Promise.all(
          chunks.map((ids) =>
            json<Record<string, RoiPoint[]>>("leaderboard.roiSeries", { query: { ids, period, scope } }),
          ),
        );
        return Object.assign({}, ...parts) as Record<string, RoiPoint[]>;
      },
    },

    groups: {
      list: () => json<BotGroup[]>("groups.list"),
      create: (name) => json<BotGroup>("groups.create", { body: { name } }),
      rename: (id, name) => json<BotGroup>("groups.rename", { params: { id }, body: { name } }),
      remove: (id) => empty("groups.remove", { params: { id } }),
      move: (botIds, groupId) => json<BotGroup[]>("groups.move", { body: { botIds, groupId } }),
    },

    notifications: {
      list: () => json<Notification[]>("notifications.list"),
      markRead: (id) => empty("notifications.markRead", { params: { id } }),
      markAllRead: () => empty("notifications.markAllRead"),
    },

    system: {
      state: () => json<SystemState>("system.state"),
      activateKillSwitch: (o) =>
        json<KillSwitchResult>("system.activateKillSwitch", {
          body: { closePositions: o.closePositions },
        }),
      dismissKillSwitch: () => empty("system.dismissKillSwitch"),
      updateSettings: (input) => json<SystemState>("system.updateSettings", { body: input }),
    },
  };
}

/**
 * Reads the NDJSON test-connection stream: `progress` lines are forwarded as they arrive, the
 * final `result` line is returned. A stream that ends without a result is an error.
 */
export async function readTestConnection(
  res: Response,
  onProgress: (p: ConnectionProgress) => void,
): Promise<TestConnectionResult> {
  let result: TestConnectionResult | undefined;
  const handle = (line: string) => {
    const text = line.trim();
    if (!text) return;
    let parsed: TestConnectionLine;
    try {
      parsed = JSON.parse(text) as TestConnectionLine;
    } catch {
      throw new ApiError("INTERNAL", "Malformed connection check response");
    }
    if (parsed.type === "progress") {
      const { type: _type, ...progress } = parsed;
      onProgress(progress);
    } else if (parsed.type === "result") {
      const { type: _type, ...rest } = parsed;
      result = rest;
    }
  };

  if (res.body) {
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        handle(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
      }
    }
    handle(buf);
  } else {
    for (const line of (await res.text()).split("\n")) handle(line);
  }
  if (!result) throw new ApiError("INTERNAL", "The connection check ended without a result");
  return result;
}
