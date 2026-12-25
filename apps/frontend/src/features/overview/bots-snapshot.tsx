import { cmpDec, fromDec, toDec, type Bot, type BotStatus as BotStatusValue, type EquityPoint } from "@astra/shared";
import { Bot as BotIcon, ChevronRight } from "lucide-react";
import { useMemo } from "react";
import { Link, useNavigate } from "react-router";
import { Card, CardHeader } from "@/components/card";
import { Sparkline } from "@/components/charts/sparkline";
import { DataTable, stop, type ColumnDef } from "@/components/data-table";
import { EmptyState } from "@/components/empty-state";
import { Money, Pnl, PnlPct } from "@/components/num";
import { BotRunControls } from "@/components/bot-actions";
import { BotStatus, botStatusDetail } from "@/components/status";
import { Skeleton } from "@/components/ui/skeleton";
import { GroupTitle } from "@/features/groups/title";
import { useAccountsById, useBotEquity, useStrategiesById } from "@/hooks/queries";
import { downsample, isActive } from "./derive";

const STATUS_RANK: Record<BotStatusValue, number> = {
  running: 0,
  stopping: 1,
  paused: 2,
  error: 3,
  stopped: 4,
  idle: 5,
};

/** 7d trend of pnl_t = equity_t − capital_t, so top-ups / withdrawals don't show up as jumps. */
function SparkCell({ botId }: { botId: string }) {
  const { data, isLoading } = useBotEquity(botId, "7d");
  const values = useMemo(
    () => downsample((data ?? []).map((p: EquityPoint) => toDec(fromDec(p.equity) - fromDec(p.capital)))),
    [data],
  );
  if (isLoading) return <Skeleton className="ml-auto h-[22px] w-16" />;
  return <Sparkline values={values} width={64} height={22} />;
}

/** Compact table of active bots with quick run controls. */
export function BotsSnapshot({
  bots,
  totalBots,
  isLoading,
  group,
}: {
  bots: Bot[];
  totalBots: number;
  isLoading: boolean;
  /** Group view: the group's name, after the title. */
  group?: string;
}) {
  const navigate = useNavigate();
  const accounts = useAccountsById();
  const strategies = useStrategiesById();

  const rows = useMemo(
    () =>
      bots
        .filter((b) => isActive(b.status))
        .sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || cmpDec(b.metrics.equity, a.metrics.equity)),
    [bots],
  );

  const columns = useMemo<ColumnDef<Bot>[]>(
    () => [
      {
        id: "name",
        header: "Name",
        accessorFn: (b) => b.name,
        cell: ({ row }) => {
          const b = row.original;
          const strategy = strategies.get(b.strategyId)?.strategy.name ?? b.strategyId;
          const account = accounts.get(b.accountId)?.name;
          const sub = `${strategy} v${b.strategyVersion}${account ? ` · ${account}` : ""}`;
          return (
            <div className="flex max-w-[190px] sized:max-w-full min-w-0 flex-col leading-tight">
              <Link to={`/bots/${b.id}`} onClick={stop} className="truncate font-medium hover:underline" title={b.name}>
                {b.name}
              </Link>
              <span className="truncate text-[12px] text-muted-foreground" title={sub}>
                {sub}
              </span>
            </div>
          );
        },
        meta: { skeleton: "w-28" },
      },
      {
        id: "status",
        header: "Status",
        enableSorting: false,
        cell: ({ row }) => {
          const b = row.original;
          return (
            <span title={botStatusDetail(b)} className="block">
              <BotStatus bot={b} risk={b.risk} className="max-w-[220px] sized:max-w-full" />
            </span>
          );
        },
        meta: { skeleton: "w-20" },
      },
      {
        id: "equity",
        header: "Equity",
        accessorFn: (b) => b.metrics.equity,
        cell: ({ row }) => <Money value={row.original.metrics.equity} />,
        meta: { align: "right" },
      },
      {
        id: "pnlToday",
        header: "PnL today",
        accessorFn: (b) => b.metrics.pnlToday,
        cell: ({ row }) => <Pnl value={row.original.metrics.pnlToday} />,
        meta: { align: "right" },
      },
      {
        id: "pnl",
        header: "Total PnL",
        accessorFn: (b) => b.metrics.totalPnl,
        cell: ({ row }) => <PnlPct pnl={row.original.metrics.totalPnl} roi={row.original.metrics.roi} stacked />,
        meta: { align: "right", skeleton: "w-16" },
      },
      {
        id: "positions",
        header: "Pos.",
        accessorFn: (b) => b.metrics.openPositions,
        cell: ({ row }) => {
          const m = row.original.metrics;
          return (
            <span
              className="tnum"
              title={m.awaitingResolution > 0 ? `${m.awaitingResolution} awaiting resolution` : undefined}
            >
              {m.openPositions}
            </span>
          );
        },
        meta: { align: "right", skeleton: "w-6" },
      },
      {
        id: "spark",
        header: "7d",
        enableSorting: false,
        cell: ({ row }) => <SparkCell botId={row.original.id} />,
        meta: { align: "right", skeleton: "w-16" },
      },
      {
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        enableSorting: false,
        cell: ({ row }) => <BotRunControls bot={row.original} compact className="justify-end" />,
        meta: { align: "right", skeleton: "w-14", className: "w-[84px]", label: "Actions", pin: "end" },
      },
    ],
    [accounts, strategies],
  );

  return (
    <Card className="min-w-0 overflow-hidden">
      <CardHeader
        title={<GroupTitle title="Active bots" group={group} />}
        meta={isLoading ? undefined : <span className="tnum">{rows.length}</span>}
        right={
          <Link
            to="/bots"
            className="inline-flex items-center gap-1 rounded-md text-[12.5px] text-muted-foreground hover:text-foreground"
          >
            View all {totalBots}
            <ChevronRight className="size-3.5" />
          </Link>
        }
      />
      <DataTable
        storageKey="overview.bots"
        columns={columns}
        data={isLoading ? undefined : rows}
        getRowId={(b) => b.id}
        onRowClick={(b) => void navigate(`/bots/${b.id}`)}
        skeletonRows={4}
        empty={
          <EmptyState
            compact
            icon={BotIcon}
            title="No active bots"
            description="Running, paused and errored bots show up here. Start a bot from its page or the bots list."
          />
        }
      />
    </Card>
  );
}
