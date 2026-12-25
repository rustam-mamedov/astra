import { inGroup } from "@astra/shared";
import { Bot as BotIcon, Plus, Wallet } from "lucide-react";
import { useMemo } from "react";
import { Link } from "react-router";
import { Banner } from "@/components/banner";
import { Card } from "@/components/card";
import { EmptyState } from "@/components/empty-state";
import { PaperScopeEmpty, ScopeBar, usePageScope } from "@/components/scope-switch";
import { usePeriodParam } from "@/components/segmented";
import { Button } from "@/components/ui/button";
import { GroupEmptyState } from "@/features/groups/empty";
import { botGroupLabel, groupInOtherScope, inGroupView, titleGroup } from "@/features/groups/lib";
import { GroupFilterMenu } from "@/features/groups/menus";
import {
  flatPages,
  useAccounts,
  useActiveGroup,
  useActivity,
  useBots,
  useBotsById,
  useKillSwitchActive,
  useOverviewEquity,
  usePaperOff,
} from "@/hooks/queries";
import { accountsOfScope, botsOfScope } from "@/lib/paper";
import { AccountsSummary } from "./accounts-summary";
import { ActivityFeed } from "./activity-feed";
import { AttentionStrip, MismatchBanners } from "./attention";
import { BotsSnapshot } from "./bots-snapshot";
import { allocatedByAccount, attentionItems, periodPnl, summarize } from "./derive";
import { EquityCard } from "./equity-card";
import { KpiRow, KpiRowSkeleton } from "./kpi-row";
import { useChartMarkers } from "./markers";

/** Overview (`/`). */
export function OverviewPage() {
  const [period, setPeriod] = usePeriodParam("7d");
  const page = usePageScope();
  const { scope } = page;
  const paperOff = usePaperOff();
  const bots = useBots();
  const accounts = useAccounts();
  const { group, setGroup, groups, byBot, pending: groupPending } = useActiveGroup();
  // Nothing is fetched until a remembered group view resolves (no all-bots flash under its title).
  const equity = useOverviewEquity(period, scope, group, { enabled: !groupPending });
  const activity = useActivity(scope, group, { enabled: !groupPending });
  const botsById = useBotsById();
  const killSwitch = useKillSwitchActive();

  // Aggregates cover the bots and accounts of the scope (live or paper); alerts are always live-only.
  // Bot-level aggregates cover the group in view; balances stay account-level (`all`).
  const all = useMemo(
    () =>
      bots.data && accounts.data
        ? summarize(botsOfScope(bots.data, scope), accountsOfScope(accounts.data, scope))
        : undefined,
    [bots.data, accounts.data, scope],
  );
  const summary = useMemo(
    () =>
      all && accounts.data && group !== "all"
        ? summarize(inGroupView(all.bots, group, byBot), accountsOfScope(accounts.data, scope))
        : all,
    [all, accounts.data, scope, group, byBot],
  );
  const groupName = titleGroup(group, groups);
  const allocation = useMemo(() => allocatedByAccount(bots.data ?? []), [bots.data]);
  // The strip stays global (an error elsewhere must not hide); a bot outside the group in view is labelled.
  const attention = useMemo(
    () =>
      bots.data && accounts.data
        ? attentionItems(
            botsOfScope(bots.data, "live").filter((b) => !b.archived),
            accountsOfScope(accounts.data, "live"),
            killSwitch,
          ).map((it) =>
            group !== "all" && it.botId !== undefined && !inGroup(it.botId, group, byBot)
              ? { ...it, group: botGroupLabel(it.botId, byBot) }
              : it,
          )
        : [],
    [bots.data, accounts.data, killSwitch, group, byBot],
  );
  const liveBots = useMemo(() => summary?.bots ?? [], [summary]);
  const markers = useChartMarkers(liveBots, period, scope);
  const activityItems = useMemo(() => flatPages(activity.data), [activity.data]);
  // The previous period's points stay on the chart (dimmed) while the new period loads; its PnL is not shown.
  const pnlForPeriod = equity.isPlaceholderData ? undefined : periodPnl(equity.data);

  if (bots.error || accounts.error) {
    return (
      <Banner
        tone="loss"
        title="Couldn't load the overview"
        action={
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void bots.refetch();
              void accounts.refetch();
            }}
          >
            Retry
          </Button>
        }
      >
        Bots or accounts failed to load.
      </Banner>
    );
  }

  if (!summary || !all || groupPending) return <OverviewSkeleton />;

  const paper = scope === "paper";
  const bar = <ScopeBar page={page} left={<GroupFilterMenu />} />;

  if (paper && !page.hasPaperAccounts) {
    return (
      <>
        {bar}
        <AttentionStrip items={attention} />
        <PaperScopeEmpty enabled={!paperOff} />
      </>
    );
  }

  if (summary.bots.length === 0 && all.bots.length > 0) {
    return (
      <>
        {bar}
        <MismatchBanners accounts={summary.accounts} />
        <AttentionStrip items={attention} />
        <Card>
          <GroupEmptyState
            group={group}
            groups={groups}
            onShowAll={() => setGroup("all")}
            otherScope={groupInOtherScope(bots.data ?? [], scope, group, byBot)}
          />
        </Card>
        <AccountsSummary accounts={summary.accounts} allocation={allocation} paper={paper} />
      </>
    );
  }

  if (summary.bots.length === 0) {
    return (
      <>
        {bar}
        <MismatchBanners accounts={summary.accounts} />
        <AttentionStrip items={attention} />
        <Card>
          <EmptyState
            icon={BotIcon}
            title={paper ? "Create your first paper bot" : "Create your first bot"}
            description={
              paper
                ? "Pick a strategy, markets and a virtual budget. Paper bots trade virtual money on live prices."
                : summary.accounts.length === 0
                  ? "Connect a Polymarket account, then pick a strategy and a budget. Equity, PnL and activity will show up here."
                  : "Pick a strategy, markets and a budget. Once it runs, equity, PnL and activity will show up here."
            }
            action={
              <>
                <Button asChild>
                  <Link to={paper ? "/bots/new?target=paper" : "/bots/new"}>
                    <Plus className="size-4" />
                    {paper ? "Create paper bot" : "Create your first bot"}
                  </Link>
                </Button>
                {summary.accounts.length === 0 && (
                  <Button asChild variant="outline">
                    <Link to="/accounts/new">
                      <Wallet className="size-4" />
                      Connect account
                    </Link>
                  </Button>
                )}
              </>
            }
          />
        </Card>
        <AccountsSummary accounts={summary.accounts} allocation={allocation} paper={paper} />
      </>
    );
  }

  return (
    <>
      {bar}
      <MismatchBanners accounts={summary.accounts} />
      <AttentionStrip items={attention} />
      <KpiRow
        summary={summary}
        balance={all}
        period={period}
        periodPnl={pnlForPeriod}
        periodLoading={equity.isPending || equity.isPlaceholderData}
        scope={scope}
        group={groupName}
      />
      <div className="grid grid-cols-[minmax(0,1fr)_340px] gap-4">
        <EquityCard
          period={period}
          onPeriod={setPeriod}
          points={equity.data}
          isLoading={equity.isLoading}
          error={equity.error}
          onRetry={() => void equity.refetch()}
          periodPnl={pnlForPeriod}
          roiBase={summary.peakCapital}
          markers={markers}
          stale={equity.isPlaceholderData}
          group={groupName}
        />
        <ActivityFeed
          items={activityItems}
          isLoading={activity.isLoading}
          hasNextPage={activity.hasNextPage}
          isFetchingNextPage={activity.isFetchingNextPage}
          fetchNextPage={activity.fetchNextPage}
          error={activity.error}
          onRetry={() => void activity.refetch()}
          botsById={botsById}
          group={groupName}
        />
      </div>
      <BotsSnapshot bots={summary.bots} totalBots={summary.bots.length} isLoading={false} group={groupName} />
      <AccountsSummary accounts={summary.accounts} allocation={allocation} paper={paper} />
    </>
  );
}

function OverviewSkeleton() {
  return (
    <>
      <KpiRowSkeleton />
      <div className="grid grid-cols-[minmax(0,1fr)_340px] gap-4">
        <Card className="h-[340px] animate-pulse" />
        <Card className="h-[340px] animate-pulse" />
      </div>
      <BotsSnapshot bots={[]} totalBots={0} isLoading />
    </>
  );
}
