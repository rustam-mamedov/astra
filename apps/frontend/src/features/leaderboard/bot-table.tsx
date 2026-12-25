import { cmpDec, PERIOD_LABELS, type Bot, type Dec, type Period, type PeriodMetrics, type Scope } from "@astra/shared";
import { Columns3 } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { CardHeader } from "@/components/card";
import { MAX_SERIES } from "@/components/charts/palette";
import { Sparkline } from "@/components/charts/sparkline";
import { DataTable, stop, type ColumnDef } from "@/components/data-table";
import { DisabledReason, Hint } from "@/components/hint";
import { Dash, Money, Pct, Pnl } from "@/components/num";
import { ArchivedBadge, BotStatusPill, botStatusDetail, PaperBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAccountsById, useRoiSeries, useStrategiesById } from "@/hooks/queries";
import { formatDuration, formatInt, formatMoney, formatPct, signOf } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
  addToSlots,
  ddMagnitude,
  periodValues,
  removeFromSlots,
  slotColor,
  slotIds,
  thin,
  type PeriodValues,
  type Slots,
} from "./lib";

interface BotRow {
  bot: Bot;
  strategy: string;
  account: string;
  pv: PeriodValues | undefined;
  spark: Dec[];
  rank: number | undefined;
}

/**
 * Columns hidden by default to keep the table readable at 1280px; the ones turned on are kept per browser, like the
 * table's sort and widths (DEC-057). A `cols` URL param (older links) is taken over once.
 */
const OPTIONAL_COLUMNS = [
  { id: "runtime", label: "Runtime" },
  { id: "capital", label: "Capital" },
  { id: "peakCapital", label: "Peak capital" },
  { id: "equity", label: "Equity" },
  { id: "realized", label: "Realized PnL" },
  { id: "unrealized", label: "Unrealized PnL" },
  { id: "avgTrade", label: "Avg trade PnL" },
  { id: "fees", label: "Fees" },
] as const;
type OptionalColumn = (typeof OPTIONAL_COLUMNS)[number]["id"];
const OPTIONAL_IDS = new Set<string>(OPTIONAL_COLUMNS.map((c) => c.id));
const COLS_KEY = "astra.leaderboard.cols.v1";

const parseCols = (raw: string | null | undefined) =>
  new Set((raw ?? "").split(",").filter((c) => OPTIONAL_IDS.has(c)));

function loadCols(): Set<string> {
  try {
    return parseCols(localStorage.getItem(COLS_KEY));
  } catch {
    return new Set();
  }
}

function saveCols(cols: ReadonlySet<string>): void {
  const ordered = OPTIONAL_COLUMNS.map((c) => c.id).filter((c) => cols.has(c));
  try {
    if (ordered.length) localStorage.setItem(COLS_KEY, ordered.join(","));
    else localStorage.removeItem(COLS_KEY);
  } catch {
    // Private mode / blocked storage: the columns still show until the page is reloaded.
  }
}

export function BotLeaderboard({
  bots,
  allBots,
  metrics,
  metricsLoading,
  period,
  scope,
  slots,
  onSlotsChange,
  empty,
}: {
  bots: Bot[] | undefined;
  /** Every bot of `scope` (sparkline request key). */
  allBots: Bot[] | undefined;
  metrics: PeriodMetrics[] | undefined;
  metricsLoading: boolean;
  period: Period;
  scope: Scope;
  slots: Slots;
  onSlotsChange: (s: Slots) => void;
  empty: ReactNode;
}) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const accountsById = useAccountsById();
  const strategiesById = useStrategiesById();

  const [visibleOptional, setVisibleOptional] = useState<ReadonlySet<string>>(() => {
    const fromUrl = params.get("cols");
    if (fromUrl === null) return loadCols();
    const cols = parseCols(fromUrl);
    saveCols(cols);
    return cols;
  });
  // An older link's `cols` is now in storage: drop it from the URL.
  useEffect(() => {
    if (params.has("cols"))
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete("cols");
          return next;
        },
        { replace: true },
      );
  }, [params, setParams]);
  const toggleColumn = (id: OptionalColumn, on: boolean) =>
    setVisibleOptional((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      saveCols(next);
      return next;
    });

  // One series request for every bot (stable key while filters change) → sparklines.
  const allIds = useMemo(() => (allBots ?? []).map((b) => b.id).sort(), [allBots]);
  const series = useRoiSeries(allIds, period, scope);

  const rows = useMemo<BotRow[] | undefined>(() => {
    if (!bots) return undefined;
    const byId = new Map((metrics ?? []).map((m) => [m.botId, m]));
    const base = bots.map((bot) => ({
      bot,
      strategy: strategiesById.get(bot.strategyId)?.strategy.name ?? bot.strategyId,
      account: accountsById.get(bot.accountId)?.name ?? "—",
      pv: periodValues(bot, byId.get(bot.id), period),
      spark: thin(series.data?.[bot.id]),
      rank: undefined as number | undefined,
    }));
    // Rank = position by period ROI (the default ordering), independent of the current sort.
    const ranked = [...base].filter((r) => r.pv).sort((a, b) => cmpDec(b.pv!.roi, a.pv!.roi));
    ranked.forEach((r, i) => (r.rank = i + 1));
    return base;
  }, [bots, metrics, period, series.data, strategiesById, accountsById]);

  const selectedCount = slotIds(slots).length;
  const full = selectedCount >= MAX_SERIES;
  const periodLabel = PERIOD_LABELS[period];
  const periodPending = metricsLoading && period !== "all";

  const columns = useMemo<ColumnDef<BotRow>[]>(() => {
    const periodCell =
      (render: (pv: PeriodValues) => ReactNode) =>
      ({ row }: { row: { original: BotRow } }) => {
        const pv = row.original.pv;
        if (pv) return render(pv);
        return periodPending ? <span className="text-faint">…</span> : <Dash />;
      };

    const all: ColumnDef<BotRow>[] = [
      {
        id: "select",
        size: 36,
        enableSorting: false,
        header: () => <span className="sr-only">Select for comparison</span>,
        cell: ({ row }) => {
          const id = row.original.bot.id;
          const slot = slots.indexOf(id);
          const checked = slot >= 0;
          const disabled = !checked && full;
          const box = (
            <Checkbox
              aria-label={`Compare ${row.original.bot.name}`}
              checked={checked}
              disabled={disabled}
              onCheckedChange={(on) => onSlotsChange(on ? addToSlots(slots, id) : removeFromSlots(slots, id))}
            />
          );
          return (
            <div onClick={stop} className="flex items-center">
              {disabled ? (
                <DisabledReason reason={`Up to ${MAX_SERIES} bots can be compared`}>{box}</DisabledReason>
              ) : (
                box
              )}
            </div>
          );
        },
        meta: { skeleton: "w-4", className: "pr-0", label: "Select", pin: "start" },
      },
      {
        id: "rank",
        size: 44,
        header: "#",
        accessorFn: (r) => r.rank,
        sortUndefined: "last",
        cell: ({ getValue }) => {
          const v = getValue<number | undefined>();
          return v === undefined ? <Dash /> : <span className="tnum text-muted-foreground">{v}</span>;
        },
        meta: { skeleton: "w-4", label: "Rank", pin: "start" },
      },
      {
        id: "name",
        header: "Bot",
        accessorFn: (r) => r.bot.name.toLowerCase(),
        cell: ({ row }) => {
          const { bot, strategy, account } = row.original;
          const slot = slots.indexOf(bot.id);
          return (
            <span className="flex min-w-0 items-center gap-2">
              {slot >= 0 && (
                <span
                  aria-hidden
                  className="h-7 w-[3px] shrink-0 rounded-full"
                  style={{ background: slotColor(slot) }}
                />
              )}
              <span className="flex min-w-0 flex-col py-1.5 leading-tight">
                <span className="flex min-w-0 items-center gap-2">
                  <Link
                    to={`/bots/${bot.id}`}
                    className="max-w-56 sized:max-w-full truncate font-medium hover:underline focus-visible:underline focus-visible:outline-none"
                  >
                    {bot.name}
                  </Link>
                  {bot.mode === "paper" && <PaperBadge size="sm" />}
                  {bot.archived && <ArchivedBadge />}
                </span>
                <span
                  className="max-w-64 sized:max-w-full truncate text-[12px] text-muted-foreground"
                  title={`${strategy} · ${account}`}
                >
                  {strategy} · {account}
                </span>
              </span>
            </span>
          );
        },
        meta: { skeleton: "w-32" },
      },
      {
        id: "status",
        header: "Status",
        accessorFn: (r) => r.bot.status,
        cell: ({ row }) => {
          const detail = botStatusDetail(row.original.bot);
          return (
            <Hint content={detail}>
              <span className="inline-flex">
                <BotStatusPill status={row.original.bot.status} />
              </span>
            </Hint>
          );
        },
        meta: { skeleton: "w-16" },
      },
      {
        id: "runtime",
        header: "Runtime",
        accessorFn: (r) => r.bot.runtimeSec,
        cell: ({ getValue }) => <span className="tnum text-text-2">{formatDuration(getValue<number>())}</span>,
        meta: { align: "right" },
      },
      {
        id: "capital",
        header: "Capital",
        accessorFn: (r) => r.bot.metrics.capital,
        cell: ({ getValue }) => <Money value={getValue<Dec>()} />,
        meta: { align: "right" },
      },
      {
        id: "peakCapital",
        header: "Peak capital",
        accessorFn: (r) => r.bot.metrics.peakCapital,
        cell: ({ getValue }) => <Money value={getValue<Dec>()} />,
        meta: { align: "right" },
      },
      {
        id: "equity",
        header: "Equity",
        accessorFn: (r) => r.bot.metrics.equity,
        cell: ({ getValue }) => <Money value={getValue<Dec>()} />,
        meta: { align: "right" },
      },
      {
        id: "pnl",
        header: () => <PeriodHeader label="PnL" period={periodLabel} />,
        accessorFn: (r) => r.pv?.pnl,
        sortUndefined: "last",
        cell: periodCell((pv) => <Pnl value={pv.pnl} className="font-medium" />),
        meta: { align: "right", skeleton: "w-16", label: "PnL" },
      },
      {
        id: "roi",
        header: () => <PeriodHeader label="ROI" period={periodLabel} />,
        accessorFn: (r) => r.pv?.roi,
        sortUndefined: "last",
        cell: periodCell((pv) => <Pct value={pv.roi} />),
        meta: { align: "right", skeleton: "w-12", label: "ROI" },
      },
      {
        id: "trend",
        header: "Trend",
        enableSorting: false,
        cell: ({ row }) =>
          row.original.spark.length > 1 ? <Sparkline values={row.original.spark} width={64} height={20} /> : <Dash />,
        meta: { align: "right", skeleton: "w-16" },
      },
      {
        id: "realized",
        header: "Realized",
        accessorFn: (r) => r.bot.metrics.realizedPnl,
        cell: ({ getValue }) => <Pnl value={getValue<Dec>()} />,
        meta: { align: "right" },
      },
      {
        id: "unrealized",
        header: "Unrealized",
        accessorFn: (r) => r.bot.metrics.unrealizedPnl,
        cell: ({ getValue }) => <Pnl value={getValue<Dec>()} />,
        meta: { align: "right" },
      },
      {
        id: "winRate",
        header: "Win rate",
        accessorFn: (r) => (r.bot.metrics.closedPositionsCount > 0 ? r.bot.metrics.winRate : undefined),
        sortUndefined: "last",
        cell: ({ row, getValue }) => {
          const v = getValue<Dec | undefined>();
          if (v === undefined) return <Dash />;
          return (
            <Hint content={`${formatInt(row.original.bot.metrics.closedPositionsCount)} closed positions`}>
              <span className="tnum">{formatPct(v, { digits: 0 })}</span>
            </Hint>
          );
        },
        meta: { align: "right", skeleton: "w-10" },
      },
      {
        id: "trades",
        header: "Trades",
        accessorFn: (r) => r.bot.metrics.tradesCount,
        cell: ({ getValue }) => <span className="tnum">{formatInt(getValue<number>())}</span>,
        meta: { align: "right", skeleton: "w-8" },
      },
      {
        id: "avgTrade",
        header: "Avg trade",
        accessorFn: (r) => (r.bot.metrics.closedPositionsCount > 0 ? r.bot.metrics.avgTradePnl : undefined),
        sortUndefined: "last",
        cell: ({ getValue }) => {
          const v = getValue<Dec | undefined>();
          return v === undefined ? <Dash /> : <Pnl value={v} />;
        },
        meta: { align: "right" },
      },
      {
        id: "maxDd",
        header: () => <PeriodHeader label="Max DD" period={periodLabel} />,
        // Sorted by magnitude: ascending = shallowest drawdown first.
        accessorFn: (r) => (r.pv ? ddMagnitude(r.pv.ddPct) : undefined),
        sortUndefined: "last",
        cell: periodCell((pv) =>
          signOf(pv.ddUsd) === 0 ? (
            <span className="tnum text-muted-foreground">0.0%</span>
          ) : (
            <Hint content={`−${formatMoney(ddMagnitude(pv.ddUsd))} from the previous PnL peak`}>
              <span className="tnum">−{formatPct(ddMagnitude(pv.ddPct))}</span>
            </Hint>
          ),
        ),
        meta: { align: "right", skeleton: "w-12", label: "Max DD" },
      },
      {
        id: "fees",
        header: "Fees",
        accessorFn: (r) => r.bot.metrics.feesPaid,
        cell: ({ getValue }) => <Money value={getValue<Dec>()} className="text-text-2" />,
        meta: { align: "right" },
      },
    ];
    return all.filter((c) => !OPTIONAL_IDS.has(c.id!) || visibleOptional.has(c.id!));
  }, [slots, full, onSlotsChange, periodLabel, periodPending, visibleOptional]);

  const count = rows?.length;

  return (
    <>
      <CardHeader
        title="Bots"
        meta={
          count === undefined
            ? undefined
            : `${count} ${count === 1 ? "bot" : "bots"} · select 2–${MAX_SERIES} to compare`
        }
        right={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm">
                <Columns3 /> Columns
                {visibleOptional.size > 0 && (
                  <span className="tnum text-muted-foreground">+{visibleOptional.size}</span>
                )}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuLabel className="text-[12px] text-muted-foreground">More metrics</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {OPTIONAL_COLUMNS.map((c) => (
                <DropdownMenuCheckboxItem
                  key={c.id}
                  checked={visibleOptional.has(c.id)}
                  onCheckedChange={(on) => toggleColumn(c.id, on)}
                  onSelect={(e) => e.preventDefault()}
                  className="text-[13px]"
                >
                  {c.label}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
      <DataTable<BotRow>
        storageKey="leaderboard.bots"
        columns={columns}
        data={rows}
        empty={empty}
        getRowId={(r) => r.bot.id}
        initialSorting={[{ id: "roi", desc: true }]}
        onRowClick={(r) => navigate(`/bots/${r.bot.id}`)}
        rowClassName={(r) => cn(r.bot.archived && "text-muted-foreground", slots.includes(r.bot.id) && "bg-hover/60")}
        skeletonRows={6}
        className="text-[13px]"
      />
    </>
  );
}

function PeriodHeader({ label, period }: { label: string; period: string }) {
  return (
    <span>
      {label} <span className="text-tertiary">{period}</span>
    </span>
  );
}
