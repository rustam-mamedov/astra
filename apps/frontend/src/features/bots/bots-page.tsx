import {
  BOT_STATUS_LABELS,
  BOT_STATUSES,
  type Account,
  type Bot,
  type BotGroup,
  type Market,
  type StrategySummary,
} from "@astra/shared";
import { Bot as BotIcon, Plus, Search, SearchX, X } from "lucide-react";
import { useMemo } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { Banner } from "@/components/banner";
import { Card } from "@/components/card";
import { DataTable, type ColumnDef } from "@/components/data-table";
import { EmptyState } from "@/components/empty-state";
import { Dash, Money, PnlPct } from "@/components/num";
import { Segmented } from "@/components/segmented";
import { BotStatus, botStatusDetail, BOT_STATUS_TONE, PaperBadge, toneDot } from "@/components/status";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { GroupEmptyState, OtherGroupsHint } from "@/features/groups/empty";
import { inGroupView, outsideGroup } from "@/features/groups/lib";
import { GroupFilterMenu } from "@/features/groups/menus";
import { useAccounts, useActiveGroup, useBots, useMarketsById, usePaperOff, useStrategies } from "@/hooks/queries";
import { useNow } from "@/hooks/use-now";
import { formatDateTime, formatDuration, formatInt } from "@/lib/format";
import { cn } from "@/lib/utils";
import { FilterMenu } from "./list/filter-menu";
import { applyBotFilters, countBy, STATUS_RANK, useBotListFilters } from "./list/filters";
import { MarketsCell } from "./list/markets-cell";
import { BotRowActions } from "./list/row-actions";
import { BulkBar } from "./list/bulk-bar";
import { SelectAllCell, SelectRowCell } from "./list/select-cells";
import { BotSelectionContext, commonGroup, useBotSelection } from "./list/selection";

/** `/bots` — all bots with URL-backed filters. */
export function BotsPage() {
  const navigate = useNavigate();
  const bots = useBots();
  const strategies = useStrategies();
  const accounts = useAccounts();
  const marketsById = useMarketsById();
  const { filters, set, clear, active } = useBotListFilters();
  const paperOff = usePaperOff();
  const { group, setGroup, groups, byBot, pending: groupPending } = useActiveGroup();
  const [params] = useSearchParams();

  const strategiesById = useMemo(
    () => new Map((strategies.data ?? []).map((s) => [s.strategy.id, s])),
    [strategies.data],
  );
  const accountsById = useMemo(() => new Map((accounts.data ?? []).map((a) => [a.id, a])), [accounts.data]);

  // The group view narrows the list before every other filter (and the facet counts with it). A remembered
  // group still resolving shows the loading table, not every bot.
  const all = useMemo(
    () => (groupPending ? undefined : bots.data && inGroupView(bots.data, group, byBot)),
    [bots.data, group, byBot, groupPending],
  );
  const rows = useMemo(() => {
    if (!all) return undefined;
    return applyBotFilters(all, filters).sort(
      (a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.name.localeCompare(b.name),
    );
  }, [all, filters]);
  // Bulk selection: reset when the filters (URL) or the group change.
  const sel = useBotSelection(rows, `${params.toString()}|${group}`);
  const selectedGroup = commonGroup(sel.ids, byBot);

  // Facet counts: each filter counts over the other active filters.
  const statusCounts = countBy(applyBotFilters(all ?? [], filters, { skip: "status" }), (b) => b.status);
  const strategyCounts = countBy(applyBotFilters(all ?? [], filters, { skip: "strategy" }), (b) => b.strategyId);
  const accountCounts = countBy(applyBotFilters(all ?? [], filters, { skip: "account" }), (b) => b.accountId);
  const visibleTotal = applyBotFilters(all ?? [], {
    ...filters,
    status: "",
    strategy: "",
    account: "",
    q: "",
    mode: "",
  }).length;
  const archivedCount = (all ?? []).filter((b) => b.archived).length;
  // The All / Live / Paper filter shows unless paper trading is off with no paper bots. Shown while the
  // state loads, so the Group filter after it doesn't jump.
  const showMode = !paperOff || (bots.data ?? []).some((b) => b.mode === "paper");

  const showGroups = group === "all" && groups.length > 0;
  const columns = useBotColumns(strategiesById, accountsById, marketsById, showGroups ? byBot : undefined);
  const selectable = useMemo(() => [SELECT_COLUMN, ...columns], [columns]);

  const noBotsAtAll = bots.data !== undefined && !active && applyBotFilters(bots.data, filters).length === 0;
  const groupEmpty = all !== undefined && group !== "all" && visibleTotal === 0 && !active;
  // Rows the other filters match in other groups (for the filtered empty state).
  const elsewhere = rows?.length === 0 ? outsideGroup(applyBotFilters(bots.data ?? [], filters), group, byBot) : 0;

  return (
    <div
      className="flex flex-col gap-4"
      onKeyDown={(e) => {
        // Escape clears the selection — from the bar or the table, not from a menu or dialog portalled out of it.
        if (e.key !== "Escape" || e.defaultPrevented || sel.ids.length === 0) return;
        if (!e.currentTarget.contains(e.target as Node)) return;
        e.preventDefault();
        sel.clear();
      }}
    >
      {sel.ids.length > 0 ? (
        <BulkBar sel={sel} current={selectedGroup} />
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <InputGroup className="h-7 w-48 bg-card">
            <InputGroupAddon>
              <Search className="size-3.5" />
            </InputGroupAddon>
            <InputGroupInput
              placeholder="Search bots…"
              aria-label="Search bots by name"
              value={filters.q}
              onChange={(e) => set("q", e.target.value)}
              className="h-7 text-[13px]"
            />
            {filters.q && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton size="icon-xs" aria-label="Clear search" onClick={() => set("q", null)}>
                  <X />
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </InputGroup>
          {showMode && (
            <Segmented<"" | "live" | "paper">
              aria-label="Live or paper bots"
              value={filters.mode}
              onChange={(v) => set("mode", v || null)}
              options={[
                { value: "", label: "All" },
                { value: "live", label: "Live" },
                { value: "paper", label: "Paper" },
              ]}
            />
          )}
          <GroupFilterMenu />
          <FilterMenu
            label="Status"
            value={filters.status}
            total={[...statusCounts.values()].reduce((s, n) => s + n, 0)}
            onChange={(v) => set("status", v || null)}
            options={BOT_STATUSES.map((s) => ({
              value: s,
              label: (
                <span className="inline-flex items-center gap-2">
                  <span className={cn("size-1.5 rounded-full", toneDot(BOT_STATUS_TONE[s]))} />
                  {BOT_STATUS_LABELS[s]}
                </span>
              ),
              count: statusCounts.get(s) ?? 0,
            }))}
          />
          <FilterMenu
            label="Strategy"
            value={filters.strategy}
            total={[...strategyCounts.values()].reduce((s, n) => s + n, 0)}
            onChange={(v) => set("strategy", v || null)}
            options={(strategies.data ?? []).map((s) => ({
              value: s.strategy.id,
              label: s.strategy.name,
              count: strategyCounts.get(s.strategy.id) ?? 0,
            }))}
          />
          <FilterMenu
            label="Account"
            value={filters.account}
            total={[...accountCounts.values()].reduce((s, n) => s + n, 0)}
            onChange={(v) => set("account", v || null)}
            options={(accounts.data ?? [])
              .filter((a) => !a.deleted || accountCounts.has(a.id))
              .map((a) => ({ value: a.id, label: a.name, count: accountCounts.get(a.id) ?? 0 }))}
          />
          {active && (
            <Button variant="ghost" size="sm" onClick={clear} className="text-muted-foreground">
              Clear
            </Button>
          )}
          {/* "New bot" lives in the top bar on every page. */}
          <div className="ml-auto flex items-center gap-2">
            <Switch
              id="show-archived"
              size="sm"
              checked={filters.archived}
              onCheckedChange={(v) => set("archived", v ? "1" : null)}
            />
            <Label htmlFor="show-archived" className="text-[13px] font-normal text-text-2">
              Show archived
              {archivedCount > 0 && <span className="tnum text-muted-foreground">{archivedCount}</span>}
            </Label>
          </div>
        </div>
      )}

      {bots.isError && (
        <Banner
          tone="loss"
          title="Couldn't load bots"
          action={
            <Button variant="outline" size="sm" onClick={() => void bots.refetch()}>
              Retry
            </Button>
          }
        >
          {bots.error instanceof Error ? bots.error.message : "Something went wrong"}
        </Banner>
      )}

      <Card className="overflow-hidden">
        <BotSelectionContext value={sel}>
          <DataTable
            storageKey="bots"
            columns={selectable}
            data={bots.isError ? [] : rows}
            isLoading={bots.isPending && !bots.isError}
            getRowId={(b) => b.id}
            onRowClick={(b) => void navigate(`/bots/${b.id}`)}
            rowClassName={(b) =>
              cn(b.archived && "text-muted-foreground [&_td]:opacity-80", sel.has(b.id) && "bg-hover/60")
            }
            skeletonRows={6}
            empty={
              bots.isError ? (
                <EmptyState compact title="Bots are unavailable" description="Retry once the connection is back." />
              ) : groupEmpty && !noBotsAtAll ? (
                <GroupEmptyState
                  group={group}
                  groups={groups}
                  onShowAll={() => setGroup("all")}
                  description={
                    archivedCount > 0 && !filters.archived
                      ? "Archived bots are hidden — turn on Show archived to include them."
                      : undefined
                  }
                />
              ) : noBotsAtAll ? (
                <EmptyState
                  icon={BotIcon}
                  title={filters.archived ? "No bots yet" : archivedCount > 0 ? "No active bots" : "No bots yet"}
                  description="A bot runs a strategy on selected markets with its own budget and risk limits."
                  action={
                    <Button asChild>
                      <Link to="/bots/new">
                        <Plus className="size-3.5" />
                        New bot
                      </Link>
                    </Button>
                  }
                />
              ) : (
                <EmptyState
                  icon={SearchX}
                  title="No bots match these filters"
                  description={
                    archivedCount > 0 && !filters.archived
                      ? "Archived bots are hidden — turn on Show archived to include them."
                      : "Try a different mode, status, strategy or account."
                  }
                  action={
                    <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
                      <Button variant="outline" onClick={clear}>
                        Clear filters
                      </Button>
                      <OtherGroupsHint count={elsewhere} onShowAll={() => setGroup("all")} />
                    </div>
                  }
                />
              )
            }
          />
        </BotSelectionContext>
      </Card>
    </div>
  );
}

/* ---------------------------------------------------------------- columns */

/** Checkbox column; the cells read the selection from `BotSelectionContext`. */
const SELECT_COLUMN: ColumnDef<Bot> = {
  id: "select",
  size: 36,
  enableSorting: false,
  enableResizing: false,
  header: () => <SelectAllCell />,
  cell: ({ row: { original: b } }) => <SelectRowCell bot={b} />,
  meta: { skeleton: "w-4", className: "pr-0", headerClassName: "pr-0", label: "Select", pin: "start" },
};

function marketTitles(bot: Bot, strategy: StrategySummary | undefined, marketsById: Map<string, Market>): string[] {
  return bot.marketIds.map(
    (id) => strategy?.strategy.markets.find((m) => m.id === id)?.title ?? marketsById.get(id)?.title ?? id,
  );
}

function useBotColumns(
  strategiesById: Map<string, StrategySummary>,
  accountsById: Map<string, Account>,
  marketsById: Map<string, Market>,
  /** Set in the All bots view once groups exist: the bot's group leads the line under its name. */
  groupOf: ReadonlyMap<string, BotGroup> | undefined,
): ColumnDef<Bot>[] {
  return useMemo<ColumnDef<Bot>[]>(
    () => [
      {
        id: "name",
        header: "Name",
        accessorFn: (b) => b.name.toLowerCase(),
        meta: { skeleton: "w-32" },
        cell: ({ row: { original: b } }) => {
          const s = strategiesById.get(b.strategyId)?.strategy;
          const strategy = `${s?.name ?? b.strategyId} v${b.strategyVersion}`;
          const g = groupOf?.get(b.id);
          return (
            <div className="min-w-0 max-w-[180px] laptop:max-w-[156px] sized:max-w-full">
              <Link
                to={`/bots/${b.id}`}
                className="block truncate font-medium text-foreground hover:underline focus-visible:underline focus-visible:outline-none"
                title={b.name}
              >
                {b.name}
              </Link>
              <div
                className="truncate text-[12px] text-muted-foreground"
                title={g ? `${g.name} · ${strategy}` : strategy}
              >
                {g && (
                  <>
                    {/* Capped, so the strategy always shows after a long group name. */}
                    <span className="inline-block max-w-[55%] truncate align-bottom text-text-2">{g.name}</span>
                    {" · "}
                  </>
                )}
                {strategy}
              </div>
            </div>
          );
        },
      },
      {
        id: "mode",
        header: "Mode",
        accessorFn: (b) => b.mode,
        meta: { skeleton: "w-10" },
        cell: ({ row: { original: b } }) =>
          b.mode === "paper" ? (
            <PaperBadge size="sm" />
          ) : (
            <span className="text-[12px] text-muted-foreground">Live</span>
          ),
      },
      {
        id: "status",
        header: "Status",
        accessorFn: (b) => STATUS_RANK[b.status],
        meta: { skeleton: "w-20" },
        cell: ({ row: { original: b } }) => (
          <div
            className="min-w-0 max-w-[168px] laptop:max-w-[148px] sized:max-w-full leading-tight"
            title={botStatusDetail(b)}
          >
            <BotStatus bot={b} risk={b.risk} className="max-w-full" />
            <ActivityLine bot={b} />
          </div>
        ),
      },
      {
        id: "account",
        header: "Account",
        accessorFn: (b) => accountsById.get(b.accountId)?.name.toLowerCase() ?? "",
        cell: ({ row: { original: b } }) => {
          const a = accountsById.get(b.accountId);
          if (!a) return <Dash />;
          return (
            <span
              title={a.name}
              className={cn(
                "block max-w-24 sized:max-w-full truncate",
                a.deleted ? "text-muted-foreground line-through" : "text-text-2",
              )}
            >
              {a.name}
            </span>
          );
        },
      },
      {
        id: "markets",
        header: "Markets",
        accessorFn: (b) => b.marketIds.length,
        sortDescFirst: true,
        cell: ({ row: { original: b } }) => (
          <MarketsCell titles={marketTitles(b, strategiesById.get(b.strategyId), marketsById)} />
        ),
      },
      {
        id: "equity",
        header: "Equity",
        accessorFn: (b) => b.metrics.equity,
        sortDescFirst: true,
        meta: { align: "right" },
        cell: ({ row: { original: b } }) => (
          <div className="leading-tight">
            <Money value={b.metrics.equity} className="font-medium" />
            <div className="text-[12px] text-muted-foreground" title="Capital">
              of <Money value={b.metrics.capital} />
            </div>
          </div>
        ),
      },
      {
        id: "pnl",
        header: "Total PnL",
        accessorFn: (b) => b.metrics.totalPnl,
        sortDescFirst: true,
        meta: { align: "right", skeleton: "w-20" },
        cell: ({ row: { original: b } }) => <PnlPct pnl={b.metrics.totalPnl} roi={b.metrics.roi} stacked />,
      },
      {
        id: "open",
        header: "Open",
        accessorFn: (b) => b.metrics.openPositions,
        sortDescFirst: true,
        meta: { align: "right", skeleton: "w-10" },
        cell: ({ row: { original: b } }) => <OpenCell bot={b} />,
      },
      {
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        enableSorting: false,
        meta: { align: "right", skeleton: "w-20", label: "Actions", pin: "end" },
        cell: ({ row: { original: b } }) => <BotRowActions bot={b} />,
      },
    ],
    [strategiesById, accountsById, marketsById, groupOf],
  );
}

function OpenCell({ bot }: { bot: Bot }) {
  const { openPositions, openOrders, awaitingResolution } = bot.metrics;
  if (openPositions === 0 && openOrders === 0) return <span className="tnum text-faint">0</span>;
  return (
    <div
      className="tnum leading-tight"
      title={awaitingResolution > 0 ? `${awaitingResolution} awaiting resolution` : undefined}
    >
      <div>
        {formatInt(openPositions)} <span className="text-muted-foreground">pos</span>
      </div>
      <div className="text-[12px] text-muted-foreground">{formatInt(openOrders)} ord</div>
    </div>
  );
}

/** Secondary line of the status cell: uptime while running, otherwise when the bot was last active. */
function ActivityLine({ bot }: { bot: Bot }) {
  const now = useNow();
  let text: string;
  let title: string | undefined;
  if (bot.status === "running" && bot.startedAt) {
    text = `Up ${formatDuration(Math.max(0, (now - new Date(bot.startedAt).getTime()) / 1000))}`;
    title = `Running since ${formatDateTime(bot.startedAt)}`;
  } else if (bot.lastActiveAt || bot.startedAt) {
    text = `Last active ${formatDateTime(bot.lastActiveAt ?? bot.startedAt ?? bot.createdAt)}`;
    title = bot.runtimeSec > 0 ? `${formatDuration(bot.runtimeSec)} total runtime` : undefined;
  } else {
    text = "Never started";
  }
  return (
    <div className="tnum mt-1 truncate text-[12px] text-muted-foreground" title={title}>
      {text}
    </div>
  );
}
