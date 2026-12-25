import type { BotLogsQuery, BotOrdersQuery, BotTradesQuery, GroupFilter, Period, Scope } from "@astra/shared";
import { QueryClient } from "@tanstack/react-query";
import { invalidateLive } from "./live-query";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Live events keep the cache fresh; refetch only on explicit invalidation.
      staleTime: Number.POSITIVE_INFINITY,
      refetchOnWindowFocus: false,
      retry: false,
    },
    mutations: { retry: false },
  },
});

/** Server-side filters of the paginated bot lists (part of their query keys, no cursor / limit). */
export type BotOrdersFilter = Omit<BotOrdersQuery, "cursor" | "limit">;
export type BotTradesFilter = Omit<BotTradesQuery, "cursor" | "limit">;
export type BotLogsFilter = Omit<BotLogsQuery, "cursor" | "limit">;

/**
 * Query keys. Every server-state read in the app goes through one of these. `…All` keys are the
 * prefixes of every filtered variant (invalidation, realtime upserts). Aggregates (overview, leaderboard,
 * strategies) carry their `scope` right after the group, so a realtime event refreshes only its scope.
 * The bot-group view filter goes last, so the `…All` / `["overview"]` prefixes still cover every group.
 */
export const qk = {
  accounts: ["accounts"] as const,
  account: (id: string) => ["accounts", id] as const,
  unattributed: (id: string) => ["accounts", id, "unattributed"] as const,
  strategiesAll: ["strategies"] as const,
  strategiesOf: (scope: Scope) => ["strategies", scope] as const,
  strategies: (scope: Scope) => ["strategies", scope, "list"] as const,
  strategy: (id: string, scope: Scope) => ["strategies", scope, "one", id] as const,
  paperLedger: (id: string) => ["accounts", id, "paper-ledger"] as const,
  markets: ["markets"] as const,
  bots: ["bots"] as const,
  bot: (id: string) => ["bot", id] as const,
  botPositions: (id: string) => ["bot", id, "positions"] as const,
  botOrdersAll: (id: string) => ["bot", id, "orders"] as const,
  botOrders: (id: string, q: BotOrdersFilter) => ["bot", id, "orders", q] as const,
  botTradesAll: (id: string) => ["bot", id, "trades"] as const,
  botTrades: (id: string, q: BotTradesFilter = {}) => ["bot", id, "trades", q] as const,
  botLedger: (id: string) => ["bot", id, "ledger"] as const,
  botEquity: (id: string, period: Period) => ["bot", id, "equity", period] as const,
  botEquityAll: (id: string) => ["bot", id, "equity"] as const,
  botLogsAll: (id: string) => ["bot", id, "logs"] as const,
  botLogs: (id: string, q: BotLogsFilter) => ["bot", id, "logs", q] as const,
  overviewEquityAll: (scope: Scope) => ["overview", scope, "equity"] as const,
  overviewEquity: (period: Period, scope: Scope, group: GroupFilter = "all") =>
    ["overview", scope, "equity", period, group] as const,
  activityAll: (scope: Scope) => ["overview", scope, "activity"] as const,
  activity: (scope: Scope, group: GroupFilter = "all") => ["overview", scope, "activity", group] as const,
  markersAll: (scope: Scope) => ["overview", scope, "markers"] as const,
  markers: (period: Period, scope: Scope, botIds?: string[]) =>
    ["overview", scope, "markers", period, botIds?.join(",") ?? "*"] as const,
  leaderboardAll: (scope: Scope) => ["leaderboard", scope] as const,
  periodMetrics: (period: Period, scope: Scope) => ["leaderboard", scope, "period", period] as const,
  roiSeries: (ids: string[], period: Period, scope: Scope) =>
    ["leaderboard", scope, "roi", ids.join(","), period] as const,
  notifications: ["notifications"] as const,
  system: ["system"] as const,
  groups: ["groups"] as const,
};

/** Groups changed (own mutation, another tab, a resync): reload them and every group-filtered overview read. */
export function invalidateGroups(client: QueryClient) {
  invalidateLive(client, { queryKey: qk.groups });
  invalidateLive(client, { queryKey: ["overview"] });
}
