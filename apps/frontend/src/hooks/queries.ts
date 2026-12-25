import {
  effectiveGroup,
  groupByBot,
  groupParam,
  sortGroups,
  type Account,
  type Bot,
  type BotGroup,
  type GroupFilter,
  type Market,
  type Page,
  type Period,
  type Scope,
  type StrategySummary,
} from "@astra/shared";
import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { api } from "@/api";
import { formatInt } from "@/lib/format";
import { patchQuery } from "@/lib/live-query";
import { qk, type BotLogsFilter, type BotOrdersFilter, type BotTradesFilter } from "@/lib/query";
import { useUiStore } from "@/stores/ui";

/* All server-state reads. Components never copy these into useState / Zustand. */

export const useAccounts = () => useQuery({ queryKey: qk.accounts, queryFn: () => api.accounts.list() });

export const useAccount = (id: string) => useQuery({ queryKey: qk.account(id), queryFn: () => api.accounts.get(id) });

export const useUnattributedPositions = (id: string, enabled = true) =>
  useQuery({ queryKey: qk.unattributed(id), queryFn: () => api.accounts.unattributedPositions(id), enabled });

/** Strategy summaries; the bot counts and P&L cover the bots of `scope` (manifest lookups use the default). */
export const useStrategies = (scope: Scope = "live") =>
  useQuery({ queryKey: qk.strategies(scope), queryFn: () => api.strategies.list(scope) });

export const useStrategy = (id: string, scope: Scope = "live") =>
  useQuery({ queryKey: qk.strategy(id, scope), queryFn: () => api.strategies.get(id, scope) });

/** Virtual deposits / withdrawals of a paper account, newest first. */
export const usePaperLedger = (id: string, enabled = true) =>
  useInfiniteQuery({
    queryKey: qk.paperLedger(id),
    queryFn: ({ pageParam }) => api.paperAccounts.ledger(id, pageParam ?? undefined, 50),
    enabled,
    ...pageOptions,
  });

export const useMarkets = () => useQuery({ queryKey: qk.markets, queryFn: () => api.markets.list() });

/** All bots including archived; filter in the component (`Show archived` lives in the URL). */
export const useBots = () => useQuery({ queryKey: qk.bots, queryFn: () => api.bots.list({ includeArchived: true }) });

export const useBot = (id: string) => useQuery({ queryKey: qk.bot(id), queryFn: () => api.bots.get(id) });

export const useBotPositions = (id: string) =>
  useQuery({ queryKey: qk.botPositions(id), queryFn: () => api.bots.positions(id) });

/* Cursor pagination: newest first, `nextCursor` loads older items. */
const pageOptions = {
  initialPageParam: null as string | null,
  getNextPageParam: <T>(p: Page<T>) => p.nextCursor,
};

/** Items of every loaded page, in page order. */
export function flatPages<T>(data: InfiniteData<Page<T>> | undefined): T[] | undefined {
  return data?.pages.flatMap((p) => p.items);
}

/** Server count of items matching the query across all pages (first page's `total`), when it reports one. */
export function pageTotal<T>(data: InfiniteData<Page<T>> | undefined): number | undefined {
  return data?.pages[0]?.total;
}

/** Count label for a paginated list: the exact `total` when known, else the loaded count (`N+` while more pages exist). */
export function countLabel(loaded: number, total: number | undefined, hasNextPage: boolean): string {
  if (total !== undefined) return formatInt(total);
  return `${formatInt(loaded)}${hasNextPage ? "+" : ""}`;
}

export const useBotOrders = (id: string, q: BotOrdersFilter) =>
  useInfiniteQuery({
    queryKey: qk.botOrders(id, q),
    queryFn: ({ pageParam }) => api.bots.orders(id, { ...q, cursor: pageParam ?? undefined }),
    placeholderData: keepPreviousData,
    ...pageOptions,
  });

export const useBotTrades = (id: string, q: BotTradesFilter = {}) =>
  useInfiniteQuery({
    queryKey: qk.botTrades(id, q),
    queryFn: ({ pageParam }) => api.bots.trades(id, { ...q, cursor: pageParam ?? undefined }),
    // The kind filter is server-side: keep the current rows on screen while the new filter loads.
    placeholderData: keepPreviousData,
    ...pageOptions,
  });

export const useBotLedger = (id: string) =>
  useQuery({ queryKey: qk.botLedger(id), queryFn: () => api.bots.ledger(id) });

export const useBotEquity = (id: string, period: Period) =>
  useQuery({ queryKey: qk.botEquity(id, period), queryFn: () => api.bots.equity(id, period) });

export const useBotLogs = (id: string, q: BotLogsFilter, opts: { enabled?: boolean } = {}) =>
  useInfiniteQuery({
    queryKey: qk.botLogs(id, q),
    queryFn: ({ pageParam }) => api.bots.logs(id, { ...q, cursor: pageParam ?? undefined }),
    enabled: opts.enabled,
    // Filters are server-side: keep the current rows on screen while the new filter loads.
    placeholderData: keepPreviousData,
    ...pageOptions,
  });

/**
 * `enabled: false` while the group view resolves (no all-bots fetch under a group's title). The previous points stay
 * on screen only across a period change: another scope or group shows the skeleton, never its numbers.
 */
export const useOverviewEquity = (
  period: Period,
  scope: Scope,
  group: GroupFilter = "all",
  opts: { enabled?: boolean } = {},
) =>
  useQuery({
    queryKey: qk.overviewEquity(period, scope, group),
    queryFn: () => api.overview.equity(period, scope, groupParam(group)),
    enabled: opts.enabled,
    placeholderData: (prev, prevQuery) =>
      prevQuery && samePeriodView(prevQuery.queryKey, scope, group) ? prev : undefined,
  });

/** The previous equity key is of the same scope and group (`["overview", scope, "equity", period, group]`). */
export function samePeriodView(prevKey: readonly unknown[], scope: Scope, group: GroupFilter): boolean {
  return prevKey[1] === scope && prevKey[4] === group;
}

export const useActivity = (scope: Scope, group: GroupFilter = "all", opts: { enabled?: boolean } = {}) =>
  useInfiniteQuery({
    queryKey: qk.activity(scope, group),
    queryFn: ({ pageParam }) =>
      api.overview.activity({ limit: 50, cursor: pageParam ?? undefined, scope, group: groupParam(group) }),
    enabled: opts.enabled,
    ...pageOptions,
  });

/** Chart markers from structured bot events, all bots of `scope` or a subset. */
export const useMarkers = (period: Period, scope: Scope, botIds?: string[]) =>
  useQuery({
    queryKey: qk.markers(period, scope, botIds),
    queryFn: () => api.overview.markers({ period, botIds, scope }),
    placeholderData: keepPreviousData,
  });

export const usePeriodMetrics = (period: Period, scope: Scope) =>
  useQuery({
    queryKey: qk.periodMetrics(period, scope),
    queryFn: () => api.leaderboard.periodMetrics(period, scope),
  });

export const useRoiSeries = (ids: string[], period: Period, scope: Scope) =>
  useQuery({
    queryKey: qk.roiSeries(ids, period, scope),
    queryFn: () => api.leaderboard.roiSeries(ids, period, scope),
    enabled: ids.length > 0,
  });

export const useNotifications = () => useQuery({ queryKey: qk.notifications, queryFn: () => api.notifications.list() });

export const useSystemState = () => useQuery({ queryKey: qk.system, queryFn: () => api.system.state() });

/**
 * Bot groups (A→Z). Refetched on every focus (`always`: `staleTime` is Infinity), a cheap catch-up for an
 * event missed while the tab slept.
 */
export const useGroups = () =>
  useQuery({
    queryKey: qk.groups,
    queryFn: () => api.groups.list(),
    select: sortGroups<BotGroup>,
    refetchOnWindowFocus: "always",
  });

export interface ActiveGroup {
  /**
   * The view filter in effect: the remembered one; `all` when it was deleted or the groups failed to load. While
   * `pending` it is the remembered one, unchecked.
   */
  group: GroupFilter;
  setGroup: (group: GroupFilter) => void;
  /** Sorted A→Z; empty while loading. */
  groups: BotGroup[];
  /** botId → its group. */
  byBot: Map<string, BotGroup>;
  /** The selected real group (`undefined` for `all` / `none`). */
  current: BotGroup | undefined;
  loaded: boolean;
  /**
   * A group view is remembered and the groups are still loading: show skeletons, not all bots (which would flash
   * under the group's title). Never set for `all`, or once the load failed.
   */
  pending: boolean;
}

/**
 * The group view from the remembered filter and the groups (`data` is `undefined` while loading or after a failed
 * first load — `failed` tells them apart). The remembered filter is never rewritten: a deleted group reads as `all`.
 */
export function resolveActiveGroup(
  stored: GroupFilter,
  data: BotGroup[] | undefined,
  failed = false,
): Omit<ActiveGroup, "setGroup"> {
  const groups = data ?? [];
  const pending = stored !== "all" && data === undefined && !failed;
  const group = pending ? stored : effectiveGroup(stored, data);
  return {
    group,
    groups,
    byBot: groupByBot(groups),
    current: groups.find((g) => g.id === group),
    loaded: data !== undefined,
    pending,
  };
}

/** The shared group view (sidebar switcher, /bots, Leaderboard, Overview). */
export function useActiveGroup(): ActiveGroup {
  const stored = useUiStore((s) => s.group);
  const setGroup = useUiStore((s) => s.setGroup);
  const { data, isError } = useGroups();
  return useMemo(() => ({ ...resolveActiveGroup(stored, data, isError), setGroup }), [stored, setGroup, data, isError]);
}

export const useKillSwitchActive = () => Boolean(useSystemState().data?.killSwitch);

/** Paper trading is on (an older backend without the key has no paper support). */
export const usePaperEnabled = () => useSystemState().data?.paperEnabled === true;

/** The system state is loaded and paper trading is off — for "turned off" notices (no flash while loading). */
export const usePaperOff = () => useSystemState().data?.paperEnabled === false;

/* ---------------------------------------------------------------- lookups */

export function useAccountsById(): Map<string, Account> {
  const { data } = useAccounts();
  return useMemo(() => new Map((data ?? []).map((a) => [a.id, a])), [data]);
}

/** Name of an account by id. "Deleted account" only once the list has loaded: until then nothing is known about it. */
export function useAccountName(): (id: string) => string {
  const { data } = useAccounts();
  const byId = useAccountsById();
  return (id) => byId.get(id)?.name ?? (data ? "Deleted account" : "—");
}

export function useBotsById(): Map<string, Bot> {
  const { data } = useBots();
  return useMemo(() => new Map((data ?? []).map((b) => [b.id, b])), [data]);
}

export function useStrategiesById(): Map<string, StrategySummary> {
  const { data } = useStrategies();
  return useMemo(() => new Map((data ?? []).map((s) => [s.strategy.id, s])), [data]);
}

/**
 * Markets by id. `needed`: the ids the caller shows; those missing from the list (a series adds a market every window,
 * and the list is loaded once) are fetched by id and merged into it.
 */
export function useMarketsById(needed?: readonly string[]): Map<string, Market> {
  const { data } = useMarkets();
  const client = useQueryClient();
  const byId = useMemo(() => new Map((data ?? []).map((m) => [m.id, m])), [data]);
  const key = needed?.join(",") ?? "";
  useEffect(() => {
    if (!data || !key) return;
    const missing = key.split(",").filter((id) => !byId.has(id));
    if (missing.length > 0) fetchMissingMarkets(client, missing);
  }, [client, data, byId, key]);
  return byId;
}

/** Replaces the markets already in the list and appends the new ones. */
export function mergeMarkets(list: Market[], incoming: Market[]): Market[] {
  const byId = new Map(list.map((m) => [m.id, m]));
  for (const m of incoming) byId.set(m.id, m);
  return [...byId.values()];
}

/** Ids per request: conditionIds are 66 characters, the csv stays well under the request-line limits. */
const MARKET_IDS_PER_REQUEST = 50;
/** Per client: ids in flight or unknown to the api (not asked again), and the ids waiting for this tick's request. */
const marketLoads = new WeakMap<QueryClient, { asked: Set<string>; batch: Set<string> }>();

/** Fetches `ids` (one request per tick for all callers) and merges the found markets into `qk.markets`. */
export function fetchMissingMarkets(client: QueryClient, ids: Iterable<string>): void {
  let st = marketLoads.get(client);
  if (!st) marketLoads.set(client, (st = { asked: new Set(), batch: new Set() }));
  const state = st;
  const first = state.batch.size === 0;
  for (const id of ids) {
    if (state.asked.has(id)) continue;
    state.asked.add(id);
    state.batch.add(id);
  }
  if (!first || state.batch.size === 0) return;
  setTimeout(() => {
    const all = [...state.batch];
    state.batch.clear();
    for (let i = 0; i < all.length; i += MARKET_IDS_PER_REQUEST) {
      const chunk = all.slice(i, i + MARKET_IDS_PER_REQUEST);
      api.markets.list({ ids: chunk }).then(
        (found) => {
          patchQuery<Market[]>(client, qk.markets, (list) => mergeMarkets(list, found));
          // Found ones may be asked again if a list refetch drops them; unknown ones stay asked.
          for (const m of found) state.asked.delete(m.id);
        },
        () => {
          for (const id of chunk) state.asked.delete(id);
        },
      );
    }
  }, 0);
}
