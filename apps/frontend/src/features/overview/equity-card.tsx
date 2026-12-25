import { PERIOD_LABELS, type AggregatedEquityPoint, type Dec, type Period } from "@astra/shared";
import { useMemo } from "react";
import { Banner } from "@/components/banner";
import { Card, CardHeader } from "@/components/card";
import { EquityChart, type ChartMarker } from "@/components/charts/equity-chart";
import { PnlPct } from "@/components/num";
import { PeriodSwitcher } from "@/components/segmented";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { GroupTitle } from "@/features/groups/title";
import { cn } from "@/lib/utils";
import { safeRoi } from "./derive";

const CHART_HEIGHT = 280;

/** Aggregated equity of all non-archived bots with lifecycle / budget markers. */
export function EquityCard({
  period,
  onPeriod,
  points,
  isLoading,
  error,
  onRetry,
  periodPnl,
  roiBase,
  markers,
  stale = false,
  group,
}: {
  period: Period;
  onPeriod: (p: Period) => void;
  points: AggregatedEquityPoint[] | undefined;
  isLoading: boolean;
  error: unknown;
  onRetry: () => void;
  periodPnl: Dec | undefined;
  roiBase: Dec;
  markers: ChartMarker[];
  /** The previous period's points, kept on screen while the new period loads: dimmed. */
  stale?: boolean;
  /** Group view: the group's name, after the title. */
  group?: string;
}) {
  const data = useMemo(
    () => (points ?? []).map((p) => ({ ts: new Date(p.ts).getTime(), value: p.equity, capital: p.capital })),
    [points],
  );

  return (
    <Card className="flex min-w-0 flex-col">
      <CardHeader
        title={<GroupTitle title="Equity" group={group} />}
        meta={
          periodPnl !== undefined ? (
            <span className="inline-flex items-baseline gap-2">
              <PnlPct pnl={periodPnl} roi={safeRoi(periodPnl, roiBase)} className="font-medium" />
              <span>{period === "all" ? "All-time" : PERIOD_LABELS[period]} PnL, excl. top-ups</span>
            </span>
          ) : undefined
        }
        right={<PeriodSwitcher value={period} onChange={onPeriod} />}
      />
      <div className={cn("px-3 pb-3 transition-opacity", stale && "opacity-60")}>
        {error ? (
          <div className="flex items-center px-2" style={{ height: CHART_HEIGHT }}>
            <Banner
              tone="loss"
              title="Couldn't load equity"
              className="w-full"
              action={
                <Button variant="outline" size="sm" onClick={onRetry}>
                  Retry
                </Button>
              }
            />
          </div>
        ) : isLoading ? (
          <Skeleton className="mx-2 rounded-lg" style={{ height: CHART_HEIGHT }} />
        ) : (
          <EquityChart
            data={data}
            markers={markers}
            period={period}
            height={CHART_HEIGHT}
            emptyLabel="No equity history for this period yet"
          />
        )}
      </div>
    </Card>
  );
}
