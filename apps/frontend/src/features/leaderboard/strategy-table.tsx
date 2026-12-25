import { PERIOD_LABELS, type Bot, type Dec, type Period, type PeriodMetrics } from "@astra/shared";
import { GitCompareArrows } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { CardHeader } from "@/components/card";
import { MAX_SERIES } from "@/components/charts/palette";
import { DataTable, stop, type ColumnDef } from "@/components/data-table";
import { Hint } from "@/components/hint";
import { Dash, Money, Pct, Pnl } from "@/components/num";
import { Button } from "@/components/ui/button";
import { useStrategiesById } from "@/hooks/queries";
import { formatMoney, formatPct, signOf } from "@/lib/format";
import { compareHref, strategyStats, type StrategyStats } from "./lib";

interface StrategyRow extends StrategyStats {
  name: string;
  version: string | undefined;
}

/** By strategy: bots, Σ capital, Σ PnL, weighted ROI (Σ PnL / Σ peak capital), avg win rate, worst drawdown. */
export function StrategyLeaderboard({
  bots,
  metrics,
  metricsLoading,
  period,
  empty,
}: {
  bots: Bot[] | undefined;
  metrics: PeriodMetrics[] | undefined;
  metricsLoading: boolean;
  period: Period;
  empty: ReactNode;
}) {
  const navigate = useNavigate();
  const strategiesById = useStrategiesById();

  const rows = useMemo<StrategyRow[] | undefined>(() => {
    if (!bots) return undefined;
    return strategyStats(bots, metrics, period).map((st) => {
      const strategy = strategiesById.get(st.id)?.strategy;
      return { ...st, name: strategy?.name ?? st.id, version: strategy?.version };
    });
  }, [bots, metrics, period, strategiesById]);

  const periodLabel = PERIOD_LABELS[period];
  const pending = metricsLoading && period !== "all";

  const columns = useMemo<ColumnDef<StrategyRow>[]>(() => {
    const missing = pending ? <span className="text-faint">…</span> : <Dash />;
    return [
      {
        id: "name",
        header: "Strategy",
        accessorFn: (r) => r.name.toLowerCase(),
        cell: ({ row }) => {
          const r = row.original;
          return (
            <span className="flex min-w-0 flex-col py-1.5 leading-tight">
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="max-w-56 sized:max-w-full truncate font-medium" title={r.name}>
                  {r.name}
                </span>
                {r.version && <span className="shrink-0 text-[12px] text-muted-foreground">v{r.version}</span>}
              </span>
              <span className="tnum text-[12px] text-muted-foreground">
                {r.bots} {r.bots === 1 ? "bot" : "bots"} · {r.active} active
              </span>
            </span>
          );
        },
        meta: { skeleton: "w-32" },
      },
      {
        id: "capital",
        header: "Capital",
        accessorFn: (r) => r.capital,
        cell: ({ getValue }) => <Money value={getValue<Dec>()} />,
        meta: { align: "right" },
      },
      {
        id: "pnl",
        header: () => (
          <span>
            PnL <span className="text-tertiary">{periodLabel}</span>
          </span>
        ),
        accessorFn: (r) => r.pnl,
        sortUndefined: "last",
        cell: ({ getValue }) => {
          const v = getValue<Dec | undefined>();
          return v === undefined ? missing : <Pnl value={v} className="font-medium" />;
        },
        meta: { align: "right", label: "PnL" },
      },
      {
        id: "roi",
        header: () => (
          <Hint content="Weighted: Σ PnL / Σ peak capital">
            <span>
              ROI <span className="text-tertiary">{periodLabel}</span>
            </span>
          </Hint>
        ),
        accessorFn: (r) => r.roi,
        sortUndefined: "last",
        cell: ({ getValue }) => {
          const v = getValue<Dec | undefined>();
          return v === undefined ? missing : <Pct value={v} />;
        },
        meta: { align: "right", skeleton: "w-12", label: "ROI" },
      },
      {
        id: "winRate",
        header: "Avg win rate",
        accessorFn: (r) => r.winRate,
        sortUndefined: "last",
        cell: ({ getValue }) => {
          const v = getValue<Dec | undefined>();
          return v === undefined ? <Dash /> : <span className="tnum">{formatPct(v, { digits: 0 })}</span>;
        },
        meta: { align: "right", skeleton: "w-10" },
      },
      {
        id: "worstDd",
        header: () => (
          <span>
            Worst DD <span className="text-tertiary">{periodLabel}</span>
          </span>
        ),
        accessorFn: (r) => r.worstDdPct,
        sortUndefined: "last",
        cell: ({ row }) => {
          const { worstDdPct: pct, worstDdUsd: usd } = row.original;
          if (pct === undefined || usd === undefined) return missing;
          if (signOf(usd) === 0) return <span className="tnum text-muted-foreground">0.0%</span>;
          return (
            <Hint content={`−${formatMoney(usd)} from the previous PnL peak`}>
              <span className="tnum">−{formatPct(pct)}</span>
            </Hint>
          );
        },
        meta: { align: "right", skeleton: "w-12", label: "Worst DD" },
      },
      {
        id: "best",
        header: "Best bot",
        accessorFn: (r) => r.best?.roi,
        sortUndefined: "last",
        cell: ({ row }) => {
          const best = row.original.best;
          if (!best) return missing;
          return (
            <span className="flex min-w-0 flex-col py-1.5 leading-tight">
              <Link
                to={`/bots/${best.bot.id}`}
                onClick={stop}
                title={best.bot.name}
                className="max-w-44 sized:max-w-full truncate text-foreground underline-offset-2 hover:underline"
              >
                {best.bot.name}
              </Link>
              <Pct value={best.roi} className="text-[12px]" />
            </span>
          );
        },
        meta: { skeleton: "w-28" },
      },
      {
        id: "actions",
        enableSorting: false,
        header: () => <span className="sr-only">Actions</span>,
        cell: ({ row }) => {
          const top = row.original.ranked.slice(0, MAX_SERIES);
          if (top.length < 2) return null;
          return (
            <Hint content={`Compare the top ${top.length} bots of this strategy by ROI`}>
              <Button variant="ghost" size="icon-sm" asChild onClick={stop}>
                <Link
                  to={compareHref(
                    top.map((b) => b.id),
                    period,
                  )}
                  aria-label={`Compare the top ${top.length} bots of ${row.original.name}`}
                >
                  <GitCompareArrows />
                </Link>
              </Button>
            </Hint>
          );
        },
        meta: { align: "right", skeleton: "w-6", label: "Actions", pin: "end" },
      },
    ];
  }, [periodLabel, period, pending]);

  const count = rows?.length;
  return (
    <>
      <CardHeader
        title="Strategies"
        meta={count === undefined ? undefined : `${count} with bots · ranked by weighted ROI`}
      />
      <DataTable<StrategyRow>
        storageKey="leaderboard.strategies"
        columns={columns}
        data={rows}
        empty={empty}
        getRowId={(r) => r.id}
        initialSorting={[{ id: "roi", desc: true }]}
        onRowClick={(r) => navigate(`/strategies/${r.id}`)}
        skeletonRows={4}
        className="text-[13px]"
      />
    </>
  );
}
