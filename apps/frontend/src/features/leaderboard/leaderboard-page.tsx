import {
  BOT_STATUS_LABELS,
  BOT_STATUSES,
  NO_GROUP_LABEL,
  type Bot,
  type BotStatus,
  type GroupFilter,
} from "@astra/shared";
import { Plus, Trophy, X } from "lucide-react";
import { useMemo } from "react";
import { Link, useSearchParams } from "react-router";
import { Banner } from "@/components/banner";
import { Card } from "@/components/card";
import { EmptyState } from "@/components/empty-state";
import { PaperScopeEmpty, ScopeSwitch, usePageScope } from "@/components/scope-switch";
import { PeriodSwitcher, Segmented, usePeriodParam } from "@/components/segmented";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { PaperBadge } from "@/components/status";
import { GroupEmptyState, OtherGroupsHint } from "@/features/groups/empty";
import { ALL_BOTS_LABEL, groupInOtherScope, inGroupView, outsideGroup } from "@/features/groups/lib";
import { useAccounts, useActiveGroup, useBots, usePaperOff, usePeriodMetrics, useStrategies } from "@/hooks/queries";
import { botsOfScope } from "@/lib/paper";
import { cn } from "@/lib/utils";
import { BotLeaderboard } from "./bot-table";
import { CompareBar } from "./compare-bar";
import { DEFAULT_PERIOD, useSlotsParam } from "./lib";
import { StrategyLeaderboard } from "./strategy-table";

type View = "bot" | "strategy";
const ALL = "all";

/** Find profitable strategies — rank bots or strategies for a period, pick 2–5 bots to compare. */
export function LeaderboardPage() {
  const [params, setParams] = useSearchParams();
  const [period, setPeriod] = usePeriodParam(DEFAULT_PERIOD);
  const [slots, setSlots] = useSlotsParam();
  const page = usePageScope();
  const { scope } = page;
  const paperOff = usePaperOff();
  const { group, setGroup, groups, byBot, pending: groupPending } = useActiveGroup();

  const view: View = params.get("view") === "strategy" ? "strategy" : "bot";
  const strategyId = params.get("strategy");
  const status = params.get("status") as BotStatus | null;
  const showArchived = params.get("archived") === "1";

  const setParam = (key: string, value: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === null) next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: true },
    );
  const clearFilters = () =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const k of ["strategy", "account", "status", "archived"]) next.delete(k);
        return next;
      },
      { replace: true },
    );

  const bots = useBots();
  const metrics = usePeriodMetrics(period, scope);
  const strategies = useStrategies(scope);
  const accounts = useAccounts();
  // The Live | Paper switch keeps the URL: an account of the other mode is not a filter here, it would hide every bot.
  const accountParam = params.get("account");
  const accountId = accounts.data?.some((a) => a.id === accountParam && a.kind !== scope) ? null : accountParam;

  // The leaderboard ranks one mode at a time.
  const scoped = useMemo(() => (bots.data ? botsOfScope(bots.data, scope) : undefined), [bots.data, scope]);
  // The filters, group aside (for "N more in other groups").
  const matching = useMemo<Bot[] | undefined>(() => {
    if (!scoped) return undefined;
    return scoped.filter(
      (b) =>
        (showArchived || !b.archived) &&
        (!strategyId || view === "strategy" || b.strategyId === strategyId) &&
        (!accountId || b.accountId === accountId) &&
        (!status || b.status === status),
    );
  }, [scoped, showArchived, strategyId, accountId, status, view]);
  // The group view applies here, not to `scoped` (the no-bots state and the ROI series stay per mode).
  // A remembered group still resolving: the loading table, not every bot.
  const filtered = useMemo(
    () => (groupPending ? undefined : matching && inGroupView(matching, group, byBot)),
    [matching, group, byBot, groupPending],
  );
  const inView = groupPending ? undefined : scoped && inGroupView(scoped, group, byBot);

  const archivedCount = inView?.filter((b) => b.archived).length ?? 0;
  const hasFilters = Boolean((strategyId && view === "bot") || accountId || status || showArchived);
  const error = bots.error ?? metrics.error;
  const noBots = scoped !== undefined && scoped.length === 0;
  const paper = scope === "paper";
  // Paper bots of deleted paper accounts still rank (archived): the empty state only when there is nothing at all.
  const noPaperAccounts = paper && !page.hasPaperAccounts && scoped !== undefined && scoped.length === 0;

  const groupEmpty = !noBots && inView !== undefined && inView.length === 0;
  const elsewhere = outsideGroup(matching ?? [], group, byBot);

  const empty = noBots ? (
    <EmptyState
      icon={Trophy}
      title={paper ? "No paper bots to rank yet" : "No bots to rank yet"}
      description={`Create a ${paper ? "paper bot" : "bot"} and it will appear here with its PnL, ROI and drawdown.`}
      action={
        <Button asChild>
          <Link to={paper ? "/bots/new?target=paper" : "/bots/new"}>
            <Plus /> {paper ? "New paper bot" : "New bot"}
          </Link>
        </Button>
      }
    />
  ) : groupEmpty ? (
    <GroupEmptyState
      group={group}
      groups={groups}
      onShowAll={() => setGroup("all")}
      otherScope={groupInOtherScope(bots.data ?? [], scope, group, byBot)}
    />
  ) : (
    <EmptyState
      icon={Trophy}
      title="No bots match these filters"
      description={
        !showArchived && archivedCount > 0
          ? `${archivedCount} archived ${archivedCount === 1 ? "bot is" : "bots are"} hidden.`
          : "Try a different strategy, account or status."
      }
      action={
        <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
          <Button variant="outline" onClick={clearFilters}>
            Clear filters
          </Button>
          <OtherGroupsHint count={elsewhere} onShowAll={() => setGroup("all")} />
        </div>
      }
    />
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <ScopeSwitch page={page} />
        {page.state !== "hidden" && <div className="mx-1 h-5 w-px bg-line" />}
        <Segmented<View>
          aria-label="View"
          size="md"
          value={view}
          onChange={(v) => setParam("view", v === "bot" ? null : v)}
          options={[
            { value: "bot", label: "By bot" },
            { value: "strategy", label: "By strategy" },
          ]}
        />
        <div className="mx-1 h-5 w-px bg-line" />
        <FilterSelect
          label="Group"
          allLabel={ALL_BOTS_LABEL}
          value={group === "all" ? null : group}
          onChange={(v) => setGroup((v ?? "all") as GroupFilter)}
          options={
            groupPending
              ? [{ value: group, label: "…" }]
              : [...groups.map((g) => ({ value: g.id, label: g.name })), { value: "none", label: NO_GROUP_LABEL }]
          }
          className="min-w-0 max-w-28"
        />
        {view === "bot" && (
          <FilterSelect
            label="Strategy"
            allLabel="All strategies"
            value={strategyId}
            onChange={(v) => setParam("strategy", v)}
            options={(strategies.data ?? []).map((s) => ({
              value: s.strategy.id,
              label: s.strategy.name,
            }))}
          />
        )}
        <FilterSelect
          label="Account"
          allLabel="All accounts"
          value={accountId}
          onChange={(v) => setParam("account", v)}
          options={(accounts.data ?? [])
            .filter((a) => a.kind === scope && (!a.deleted || a.id === accountId))
            .map((a) => ({ value: a.id, label: a.name }))}
        />
        <FilterSelect
          label="Status"
          allLabel="All statuses"
          value={status}
          onChange={(v) => setParam("status", v)}
          options={BOT_STATUSES.map((s) => ({ value: s, label: BOT_STATUS_LABELS[s] }))}
        />
        <div className="flex items-center gap-2 pl-1">
          <Switch
            id="lb-archived"
            size="sm"
            checked={showArchived}
            onCheckedChange={(on) => setParam("archived", on ? "1" : null)}
          />
          <Label htmlFor="lb-archived" className="text-[13px] font-normal text-text-2">
            Include archived
          </Label>
        </div>
        {hasFilters && (
          <Button variant="ghost" size="sm" onClick={clearFilters}>
            <X /> Clear
          </Button>
        )}
        <div className="ml-auto flex items-center gap-3">
          {paper && <PaperBadge size="sm" />}
          <span className="hidden text-[12.5px] text-muted-foreground 2xl:inline">PnL, ROI and drawdown for</span>
          <PeriodSwitcher value={period} onChange={setPeriod} />
        </div>
      </div>

      {error && (
        <Banner
          tone="loss"
          title="Couldn't load the leaderboard"
          action={
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void bots.refetch();
                void metrics.refetch();
              }}
            >
              Retry
            </Button>
          }
        >
          {error.message}
        </Banner>
      )}

      {noPaperAccounts ? (
        <PaperScopeEmpty enabled={!paperOff} />
      ) : (
        <Card className="overflow-hidden">
          {view === "bot" ? (
            <BotLeaderboard
              bots={filtered}
              allBots={scoped}
              metrics={metrics.data}
              metricsLoading={metrics.isPending}
              period={period}
              scope={scope}
              slots={slots}
              onSlotsChange={setSlots}
              empty={empty}
            />
          ) : (
            <StrategyLeaderboard
              bots={filtered}
              metrics={metrics.data}
              metricsLoading={metrics.isPending}
              period={period}
              empty={empty}
            />
          )}
        </Card>
      )}

      {view === "bot" && <CompareBar slots={slots} onSlotsChange={setSlots} period={period} />}
    </div>
  );
}

function FilterSelect({
  label,
  allLabel,
  value,
  onChange,
  options,
  className,
}: {
  label: string;
  allLabel: string;
  value: string | null;
  onChange: (v: string | null) => void;
  options: { value: string; label: string }[];
  className?: string;
}) {
  return (
    <Select value={value ?? ALL} onValueChange={(v) => onChange(v === ALL ? null : v)}>
      <SelectTrigger
        size="sm"
        aria-label={label}
        // The full name of a truncated value (a long group name).
        title={options.find((o) => o.value === value)?.label ?? allLabel}
        className={cn("min-w-32 text-[13px]", className)}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL}>{allLabel}</SelectItem>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {/* A long group name ends in "…" in the trigger (its value is a flex row, the text needs its own box). */}
            <span className="min-w-0 truncate">{o.label}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
