import { PERIOD_LABELS, sumDec, type ActionAvailability, type Bot } from "@astra/shared";
import { ArrowLeftRight, ChevronRight, Layers } from "lucide-react";
import { useMemo } from "react";
import { Card, CardHeader } from "@/components/card";
import { EquityChart } from "@/components/charts/equity-chart";
import { EmptyState } from "@/components/empty-state";
import { PnlPct } from "@/components/num";
import { QueryError } from "@/components/query-error";
import { PeriodSwitcher, PERIODS_ALL, usePeriodParam } from "@/components/segmented";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useBotEquity, useBotLedger, useBotPositions, useBotTrades, useMarkers } from "@/hooks/queries";
import { formatMoney } from "@/lib/format";
import { ConfigCard } from "./config-card";
import { DailyPnlCard } from "./daily-pnl-card";
import type { BotTab } from "./hooks";
import { buildMarkers, periodPnl, positionValue } from "./lib";
import { PositionsTable } from "./positions-table";
import { StopLossCard } from "./stop-loss-card";
import { TradesTable } from "./trades-table";

export function OverviewTab({
  bot,
  edit,
  onTab,
}: {
  bot: Bot;
  edit: ActionAvailability;
  onTab: (tab: BotTab) => void;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_320px] items-start gap-3">
      <div className="flex min-w-0 flex-col gap-3">
        <EquityCard bot={bot} />
        <DailyPnlCard bot={bot} />
        <OpenPositionsCard bot={bot} onAll={() => onTab("positions")} />
        <RecentTradesCard bot={bot} onAll={() => onTab("trades")} />
      </div>
      <div className="flex flex-col gap-3">
        <StopLossCard bot={bot} />
        <ConfigCard bot={bot} edit={edit} onEdit={() => onTab("settings")} />
      </div>
    </div>
  );
}

function EquityCard({ bot }: { bot: Bot }) {
  const [period, setPeriod] = usePeriodParam("7d", "period");
  const q = useBotEquity(bot.id, period);
  const { data: events } = useMarkers(period, bot.mode, [bot.id]);
  const { data: ledger } = useBotLedger(bot.id);

  const data = useMemo(
    () =>
      (q.data ?? [])
        .map((p) => ({ ts: Date.parse(p.ts), value: p.equity, capital: p.capital }))
        .sort((a, b) => a.ts - b.ts),
    [q.data],
  );
  const markers = useMemo(() => buildMarkers(events, ledger, period), [events, ledger, period]);
  const pnl = useMemo(() => periodPnl(q.data, bot.metrics.peakCapital), [q.data, bot.metrics.peakCapital]);

  return (
    <Card className="px-[18px] pt-3.5 pb-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-[13px] font-medium">Equity</div>
          <div className="mt-1 flex items-baseline gap-2">
            {pnl ? (
              <PnlPct pnl={pnl.pnl} roi={pnl.roi} className="text-[15px] font-medium" />
            ) : q.isLoading ? (
              <Skeleton className="h-4 w-28" />
            ) : (
              <span className="text-[15px] text-muted-foreground">{formatMoney("0", { sign: true })}</span>
            )}
            <span className="text-[12px] text-muted-foreground">
              {period === "all" ? "All-time" : PERIOD_LABELS[period]} PnL, excl. top-ups
            </span>
          </div>
        </div>
        <PeriodSwitcher value={period} onChange={setPeriod} periods={PERIODS_ALL} />
      </div>
      <div className="mt-2">
        {q.isError ? (
          <QueryError what="equity history" onRetry={() => void q.refetch()} />
        ) : q.isLoading ? (
          <Skeleton className="h-[220px] w-full" />
        ) : (
          <EquityChart
            data={data}
            markers={markers}
            period={period}
            height={220}
            emptyLabel="No equity history for this period"
          />
        )}
      </div>
    </Card>
  );
}

function OpenPositionsCard({ bot, onAll }: { bot: Bot; onAll: () => void }) {
  const q = useBotPositions(bot.id);
  const open = useMemo(() => q.data?.filter((p) => p.status === "open"), [q.data]);
  const value = sumDec((open ?? []).map(positionValue));
  return (
    <Card>
      <CardHeader
        title="Open positions"
        meta={open ? `${open.length} · ${formatMoney(value)}` : undefined}
        right={<AllLink onClick={onAll}>All positions</AllLink>}
      />
      {q.isError ? (
        <div className="px-[18px] pb-4">
          <QueryError what="positions" onRetry={() => void q.refetch()} />
        </div>
      ) : (
        <PositionsTable
          compact
          bot={bot}
          positions={open}
          isLoading={q.isLoading}
          empty={
            <EmptyState
              compact
              icon={Layers}
              title="No open positions"
              description="The bot holds nothing right now."
              action={
                <Button variant="outline" size="sm" onClick={onAll}>
                  View position history
                </Button>
              }
            />
          }
        />
      )}
    </Card>
  );
}

function RecentTradesCard({ bot, onAll }: { bot: Bot; onAll: () => void }) {
  const q = useBotTrades(bot.id);
  // Newest first; the first page is plenty for the last six fills.
  const first = q.data?.pages[0]?.items;
  const recent = useMemo(
    () =>
      first
        ? first
            .slice()
            .sort((a, b) => (a.ts < b.ts ? 1 : -1))
            .slice(0, 6)
        : undefined,
    [first],
  );
  return (
    <Card>
      <CardHeader
        title="Recent trades"
        meta={q.data ? `${bot.metrics.tradesCount} fills total` : undefined}
        right={<AllLink onClick={onAll}>All trades</AllLink>}
      />
      {q.isError ? (
        <div className="px-[18px] pb-4">
          <QueryError what="trades" onRetry={() => void q.refetch()} />
        </div>
      ) : (
        <TradesTable
          compact
          trades={recent}
          isLoading={q.isLoading}
          empty={
            <EmptyState
              compact
              icon={ArrowLeftRight}
              title="No trades yet"
              description="Fills appear here as soon as the bot trades."
              action={
                <Button variant="outline" size="sm" onClick={onAll}>
                  Open trades
                </Button>
              }
            />
          }
        />
      )}
    </Card>
  );
}

function AllLink({ onClick, children }: { onClick: () => void; children: string }) {
  return (
    <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={onClick}>
      {children}
      <ChevronRight className="size-3" />
    </Button>
  );
}
