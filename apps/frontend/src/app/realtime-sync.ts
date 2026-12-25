import type {
  Account,
  ActivityItem,
  Bot,
  BotEvent,
  BotGroup,
  BotLog,
  BudgetLedgerEntry,
  Channel,
  EquityPoint,
  GroupFilter,
  Market,
  Notification,
  Order,
  Page,
  Position,
  Scope,
  SystemEvent,
  Trade,
  TradesPage,
} from "@astra/shared";
import { groupByBot, inGroup, SCOPES, sumDec, tradeMatchesKind } from "@astra/shared";
import type { InfiniteData, QueryClient, QueryFilters, QueryKey } from "@tanstack/react-query";
import { onRealtimeResync, realtime } from "@/realtime";
import { invalidateLive, patchQueries, patchQuery, putQuery } from "@/lib/live-query";
import { invalidateGroups, qk, type BotLogsFilter, type BotOrdersFilter, type BotTradesFilter } from "@/lib/query";
import { mergeMarkets } from "@/hooks/queries";
import { logMatches } from "@/features/bots/detail/lib";

type Pages<T> = InfiniteData<Page<T>, string | null>;

function upsert<T extends { id: string }>(list: T[], item: T, prepend = false): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return prepend ? [item, ...list] : [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

/** A row of a paginated list; the server sorts them newest first by this time. */
type Row = { id: string } & ({ ts: string } | { createdAt: string });
const rowTime = (row: Row): number => Date.parse("ts" in row ? row.ts : row.createdAt);

/**
 * Upserts live items into a paginated cache. An item already loaded is replaced in the page that holds it, or
 * dropped when it no longer matches the query's filters; a new matching item goes on top of the first page (pages
 * are newest first). An unknown item older than the last loaded row belongs to a page that is not loaded yet: it is
 * left for "Load more", which would otherwise show it twice. `cap` bounds the first page. The first page's `total`
 * (when the server reports one) follows the added and dropped items.
 */
export function upsertIntoPages<T extends Row>(
  data: Pages<T>,
  items: T[],
  matches: (item: T) => boolean = () => true,
  cap = Number.POSITIVE_INFINITY,
): Pages<T> {
  if (data.pages.length === 0 || items.length === 0) return data;
  let pages = data.pages;
  const last = pages.at(-1)!;
  const lastRow = last.items.at(-1);
  const loadedDownTo = last.nextCursor !== null && lastRow ? rowTime(lastRow) : Number.NEGATIVE_INFINITY;
  const fresh: T[] = [];
  let dropped = 0;
  for (const item of items) {
    const keep = matches(item);
    const at = pages.findIndex((p) => p.items.some((x) => x.id === item.id));
    if (at === -1) {
      // A repeat inside the same batch replaces the earlier copy instead of adding a second row.
      const dup = fresh.findIndex((x) => x.id === item.id);
      if (dup !== -1) {
        if (keep) fresh[dup] = item;
        else fresh.splice(dup, 1);
      } else if (keep && rowTime(item) >= loadedDownTo) fresh.push(item);
      continue;
    }
    if (!keep) dropped += 1;
    pages = pages.map((p, i) =>
      i !== at
        ? p
        : {
            ...p,
            items: keep ? p.items.map((x) => (x.id === item.id ? item : x)) : p.items.filter((x) => x.id !== item.id),
          },
    );
  }
  if (fresh.length > 0) {
    const [first, ...rest] = pages;
    const items = [...fresh.reverse(), ...first!.items];
    pages = [{ ...first!, items: items.length > cap ? items.slice(0, cap) : items }, ...rest];
  }
  const delta = fresh.length - dropped;
  const total = pages[0]!.total;
  if (delta !== 0 && total !== undefined)
    pages = [{ ...pages[0]!, total: Math.max(0, total + delta) }, ...pages.slice(1)];
  return pages === data.pages ? data : { ...data, pages };
}

type TradePages = InfiniteData<TradesPage, string | null>;

/**
 * Upserts live trades and adds the new ones to the first page's server `summary` (totals over every trade, also of
 * the pages not loaded): `volume` counts fills only, fees and realized P&L every kind. Live trades are the newest, so
 * they match any period filter. A trade already loaded is not counted again.
 */
export function upsertTrades(prev: TradePages, trades: Trade[]): TradePages {
  const next = upsertIntoPages<Trade>(prev, trades) as TradePages;
  const summary = prev.pages[0]?.summary;
  if (next === prev || !summary) return next;
  const known = new Set(prev.pages.flatMap((p) => p.items.map((t) => t.id)));
  const [head, ...rest] = next.pages;
  const fresh = head!.items.filter((t) => !known.has(t.id));
  if (fresh.length === 0) return next;
  return {
    ...next,
    pages: [
      {
        ...head!,
        summary: {
          count: summary.count + fresh.length,
          volume: sumDec([summary.volume, ...fresh.filter((t) => t.kind === "fill").map((t) => t.amount)]),
          fees: sumDec([summary.fees, ...fresh.map((t) => t.fee)]),
          realizedPnl: sumDec([summary.realizedPnl, ...fresh.flatMap((t) => (t.realizedPnl ? [t.realizedPnl] : []))]),
        },
      },
      ...rest,
    ],
  };
}

const OPEN_ORDER_STATUSES: Order["status"][] = ["open", "partially_filled"];

function orderMatches(o: Order, f: BotOrdersFilter | undefined): boolean {
  if (!f) return true;
  const open = OPEN_ORDER_STATUSES.includes(o.status);
  if (f.scope === "open" ? !open : open) return false;
  return !f.statuses || f.statuses.includes(o.status);
}

/**
 * Cache effect of a bot channel event. `bot:*` carries only `bot` / `metrics`; the bot page subscribes
 * to `bot:{id}` for the deltas (positions, orders, trades, ledger, equity). Idempotent: applying the
 * same event twice leaves the cache unchanged.
 */
export function applyBotEvent(client: QueryClient, e: BotEvent) {
  switch (e.type) {
    case "bot":
      patchQuery<Bot[]>(client, qk.bots, (list) => upsert(list, e.bot));
      putQuery<Bot>(client, qk.bot(e.bot.id), e.bot);
      break;
    case "metrics": {
      const patch = (b: Bot): Bot => (b.id === e.botId ? { ...b, metrics: e.metrics } : b);
      patchQuery<Bot>(client, qk.bot(e.botId), patch, { periodic: true });
      patchQuery<Bot[]>(client, qk.bots, (list) => list.map(patch), { periodic: true });
      break;
    }
    case "positions":
      patchQuery<Position[]>(client, qk.botPositions(e.botId), (list) =>
        e.upsert.reduce((acc, p) => upsert(acc, p, true), list),
      );
      break;
    case "orders": {
      const prefix = qk.botOrdersAll(e.botId);
      patchQueries<Pages<Order>>(client, { queryKey: prefix }, (data, key) =>
        upsertIntoPages(data, e.upsert, (o) => orderMatches(o, key[prefix.length] as BotOrdersFilter | undefined)),
      );
      break;
    }
    case "trades": {
      const prefix = qk.botTradesAll(e.botId);
      patchQueries<TradePages>(client, { queryKey: prefix }, (data, key) => {
        // Each cached query only takes the trades of its own kind filter.
        const kind = (key[prefix.length] as BotTradesFilter | undefined)?.kind;
        return upsertTrades(
          data,
          e.upsert.filter((t) => tradeMatchesKind(t, kind)),
        );
      });
      break;
    }
    case "ledger":
      patchQuery<BudgetLedgerEntry[]>(client, qk.botLedger(e.botId), (list) => upsert(list, e.entry, true));
      break;
    case "equity":
      // Append the live point to every cached period of this bot.
      patchQueries<EquityPoint[]>(client, { queryKey: qk.botEquityAll(e.botId) }, (list) =>
        list.some((p) => p.ts === e.point.ts) ? list : [...list, e.point],
      );
      break;
  }
}

const MAX_LIVE_LOGS = 50_000;

/** Activity kinds whose underlying bot-log events are chart markers: lifecycle, budget, stop-loss, settings, errors. */
const MARKER_ACTIVITY_KINDS: ReadonlySet<ActivityItem["kind"]> = new Set([
  "system",
  "ledger",
  "risk",
  "config",
  "error",
]);

/** Mode of a bot from the cache (`qk.bot(id)` or `qk.bots`); an unknown bot counts as live. */
export function cachedBotMode(client: QueryClient, botId: string): Scope {
  const bot =
    client.getQueryData<Bot>(qk.bot(botId)) ?? client.getQueryData<Bot[]>(qk.bots)?.find((b) => b.id === botId);
  return bot?.mode ?? "live";
}

/** Scope whose aggregates a `bot:*` event changes, or `undefined` when it changes none. */
export function botEventScope(client: QueryClient, e: BotEvent): Scope | undefined {
  if (e.type === "bot") return e.bot.mode;
  if (e.type === "metrics" || e.type === "ledger") return cachedBotMode(client, e.botId);
  return undefined;
}

/** Aggregates of one scope: overview curve, leaderboard, strategy totals. Paper and live money never mix. */
export function invalidateAggregates(client: QueryClient, scope: Scope) {
  invalidateLive(client, { queryKey: qk.overviewEquityAll(scope) });
  invalidateLive(client, { queryKey: qk.leaderboardAll(scope) });
  invalidateLive(client, { queryKey: qk.strategiesOf(scope) });
}

/**
 * Puts an activity item into the feeds of its own scope (`mode` absent means live): every cached group variant whose
 * group holds the bot; while the membership is not cached, a group feed refetches instead. Kinds that are chart
 * markers refetch that scope's markers right away.
 */
export function applyActivityItem(client: QueryClient, item: ActivityItem) {
  const scope: Scope = item.mode ?? "live";
  const groups = client.getQueryData<BotGroup[]>(qk.groups);
  const byBot = groups && groupByBot(groups);
  const prefix = qk.activityAll(scope);
  for (const { queryKey } of client.getQueryCache().findAll({ queryKey: prefix })) {
    const group = (queryKey[prefix.length] ?? "all") as GroupFilter;
    if (group !== "all" && !byBot) invalidateLive(client, { queryKey, exact: true });
    else if (group === "all" || inGroup(item.botId, group, byBot!))
      patchQuery<Pages<ActivityItem>>(client, queryKey, (data) => upsertIntoPages(data, [item]));
  }
  if (MARKER_ACTIVITY_KINDS.has(item.kind)) invalidateLive(client, { queryKey: qk.markersAll(scope) });
}

/** An account event; a deleted account leaves the list (its page keeps the last copy). */
export function applyAccount(client: QueryClient, account: Account) {
  patchQuery<Account[]>(client, qk.accounts, (list) =>
    account.deleted ? list.filter((a) => a.id !== account.id) : upsert(list, account),
  );
  putQuery<Account>(client, qk.account(account.id), account);
}

/** `system` channel: the state snapshot, or `groups` — they changed, so refetch them and the group views. */
export function applySystemEvent(client: QueryClient, e: SystemEvent) {
  if (e.type === "groups") invalidateGroups(client);
  else putQuery(client, qk.system, e.state);
}

/** Prepends live logs into the first page of every cached logs query of the bot that they match. */
export function applyLiveLogs(client: QueryClient, botId: string, logs: BotLog[]) {
  const prefix = qk.botLogsAll(botId);
  patchQueries<Pages<BotLog>>(client, { queryKey: prefix }, (data, key) => {
    const filter = (key[prefix.length] as BotLogsFilter | undefined) ?? {};
    return upsertIntoPages(data, logs, (l) => logMatches(l, filter), MAX_LIVE_LOGS);
  });
}

/** Every query of one bot except its logs: the entity, positions, orders, trades, ledger, equity. */
const botQueries = (botId: string): QueryFilters => ({
  predicate: ({ queryKey: [root, id, part] }) => root === "bot" && id === botId && part !== "logs",
});

/**
 * Refetches what a channel feeds, after it was (re)subscribed: events before the subscription were missed, so the
 * cache is reloaded over REST. Mirrors the event → cache mapping of this file; only mounted queries refetch now, the
 * others are marked stale and load when they are opened.
 */
export function invalidateChannel(client: QueryClient, channel: Channel): void {
  const inv = (queryKey: QueryKey, exact = false) => invalidateLive(client, { queryKey, exact });
  const logs = /^bot:(.+):logs$/.exec(channel);
  if (logs) return inv(qk.botLogsAll(logs[1]!));
  if (channel === "bot:*") {
    inv(qk.bots);
    // Every bot entity (`["bot", id]`), not its sub-resources: `bot:*` carries only bot / metrics.
    invalidateLive(client, { predicate: (q) => q.queryKey[0] === "bot" && q.queryKey.length === 2 });
    for (const scope of SCOPES) invalidateAggregates(client, scope);
    return;
  }
  const bot = /^bot:(.+)$/.exec(channel);
  if (bot) return invalidateLive(client, botQueries(bot[1]!));
  if (channel === "account:*") return inv(qk.accounts);
  const account = /^account:(.+)$/.exec(channel);
  if (account) return inv(qk.account(account[1]!));
  switch (channel) {
    case "prices":
      return inv(qk.markets);
    case "notifications":
      return inv(qk.notifications);
    case "activity":
      for (const scope of SCOPES) {
        inv(qk.activityAll(scope));
        inv(qk.markersAll(scope));
      }
      return;
    case "system":
      inv(qk.system);
      // The channel also carries `groups`: the same refetch as the event.
      return invalidateGroups(client);
  }
}

/**
 * The live channels of one bot, for its page: positions / orders / trades / ledger / equity deltas and logs.
 * `startRealtimeSync` only wires `bot:*` (entity and metrics). Without these channels the cached deltas stop
 * following the bot, so closing them marks the queries stale and the next visit loads them again.
 */
export function startBotSync(client: QueryClient, botId: string): () => void {
  const offs = [
    realtime.subscribe(`bot:${botId}` as const, (e) => applyBotEvent(client, e)),
    realtime.subscribe(`bot:${botId}:logs` as const, (e) => applyLiveLogs(client, botId, e.logs)),
  ];
  return () => {
    offs.forEach((off) => off());
    void client.invalidateQueries({
      predicate: ({ queryKey }) => queryKey[0] === "bot" && queryKey[1] === botId && queryKey.length > 2,
      refetchType: "none",
    });
  };
}

/**
 * Wires the RealtimeClient to the TanStack Query cache. Channel-level data (lists, entities,
 * positions, orders…) is patched in place; derived aggregates are invalidated on a throttle.
 */
export function startRealtimeSync(client: QueryClient): () => void {
  const unsubs: (() => void)[] = [];
  // Per scope: a paper bot's event never refetches the live aggregates.
  const dirty = new Set<Scope>();

  unsubs.push(
    realtime.subscribe("prices", (e) =>
      patchQuery<Market[]>(client, qk.markets, (list) => mergeMarkets(list, e.markets), { periodic: true }),
    ),
    realtime.subscribe("bot:*", (e) => {
      const scope = botEventScope(client, e);
      applyBotEvent(client, e);
      if (scope) dirty.add(scope);
    }),
    realtime.subscribe("account:*", (e) => applyAccount(client, e.account)),
    realtime.subscribe("notifications", (e) =>
      patchQuery<Notification[]>(client, qk.notifications, (list) => upsert(list, e.notification, true)),
    ),
    realtime.subscribe("activity", (e) => applyActivityItem(client, e.item)),
    realtime.subscribe("system", (e) => applySystemEvent(client, e)),
  );

  // Aggregates (overview curve, leaderboard, strategy totals) are cheap to refetch; throttle to 10s.
  const timer = window.setInterval(() => {
    for (const scope of dirty) invalidateAggregates(client, scope);
    dirty.clear();
  }, 10_000);

  // Socket client only (http mode): a (re)subscribed channel reloads its queries over REST.
  unsubs.push(onRealtimeResync((channel) => invalidateChannel(client, channel)));

  return () => {
    unsubs.forEach((u) => u());
    window.clearInterval(timer);
  };
}
