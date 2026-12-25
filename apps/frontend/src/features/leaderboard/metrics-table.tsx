import { cmpDec, negDec, PERIOD_LABELS, type Dec, type Period } from "@astra/shared";
import { X } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { Link } from "react-router";
import { Hint } from "@/components/hint";
import { Dash, Money, Pct, Pnl } from "@/components/num";
import { BotStatus, PaperBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useAccountsById, useStrategiesById } from "@/hooks/queries";
import { formatDuration, formatInt, formatMoney, formatPct, signOf } from "@/lib/format";
import { cn } from "@/lib/utils";
import { ddMagnitude, type CompareEntry } from "./lib";

interface MetricRow {
  key: string;
  label: string;
  hint?: string;
  /** Numeric value used to find the best; undefined = not applicable. */
  value?: (e: CompareEntry) => Dec | undefined;
  render: (e: CompareEntry) => ReactNode;
  /** Which direction wins; omitted = no "best" emphasis for this row. */
  better?: "high" | "low";
}

interface Section {
  title: ReactNode;
  rows: MetricRow[];
}

const m = (e: CompareEntry) => e.bot.metrics;
const hasClosed = (e: CompareEntry) => m(e).closedPositionsCount > 0;

function sections(period: Period): Section[] {
  return [
    {
      title: (
        <>
          Period <span className="text-tertiary">· {PERIOD_LABELS[period]}</span>
        </>
      ),
      rows: [
        {
          key: "pnl",
          label: "PnL",
          value: (e) => e.pv?.pnl,
          render: (e) => (e.pv ? <Pnl value={e.pv.pnl} /> : <Dash />),
          better: "high",
        },
        {
          key: "roi",
          label: "ROI",
          hint: "Period PnL / peak capital at the end of the period",
          value: (e) => e.pv?.roi,
          render: (e) => (e.pv ? <Pct value={e.pv.roi} /> : <Dash />),
          better: "high",
        },
        {
          key: "dd",
          label: "Max drawdown",
          hint: "Largest fall of PnL from a previous peak, % of peak capital",
          value: (e) => (e.pv ? ddMagnitude(e.pv.ddPct) : undefined),
          render: (e) =>
            e.pv ? (
              <span className="tnum">
                {signOf(e.pv.ddUsd) === 0 ? "0.0%" : `−${formatPct(ddMagnitude(e.pv.ddPct))}`}
                <span className="ml-1.5 text-muted-foreground">{formatMoney(negDec(ddMagnitude(e.pv.ddUsd)))}</span>
              </span>
            ) : (
              <Dash />
            ),
          better: "low",
        },
      ],
    },
    {
      title: "All-time",
      rows: [
        {
          key: "totalPnl",
          label: "Total PnL",
          value: (e) => m(e).totalPnl,
          render: (e) => <Pnl value={m(e).totalPnl} />,
          better: "high",
        },
        {
          key: "roiAll",
          label: "ROI",
          value: (e) => m(e).roi,
          render: (e) => <Pct value={m(e).roi} />,
          better: "high",
        },
        { key: "realized", label: "Realized", render: (e) => <Pnl value={m(e).realizedPnl} /> },
        {
          key: "unrealized",
          label: "Unrealized",
          render: (e) => <Pnl value={m(e).unrealizedPnl} />,
        },
        {
          key: "winRate",
          label: "Win rate",
          value: (e) => (hasClosed(e) ? m(e).winRate : undefined),
          render: (e) =>
            hasClosed(e) ? (
              <span className="tnum">
                {formatPct(m(e).winRate, { digits: 0 })}
                <span className="ml-1.5 text-muted-foreground">of {formatInt(m(e).closedPositionsCount)}</span>
              </span>
            ) : (
              <Dash />
            ),
          better: "high",
        },
        {
          key: "avgTrade",
          label: "Avg trade PnL",
          value: (e) => (hasClosed(e) ? m(e).avgTradePnl : undefined),
          render: (e) => (hasClosed(e) ? <Pnl value={m(e).avgTradePnl} /> : <Dash />),
          better: "high",
        },
        {
          key: "trades",
          label: "Trades",
          render: (e) => <span className="tnum">{formatInt(m(e).tradesCount)}</span>,
        },
        {
          key: "fees",
          label: "Fees",
          value: (e) => m(e).feesPaid,
          render: (e) => <Money value={m(e).feesPaid} />,
          better: "low",
        },
      ],
    },
    {
      title: "Capital",
      rows: [
        { key: "equity", label: "Equity", render: (e) => <Money value={m(e).equity} /> },
        { key: "capital", label: "Capital", render: (e) => <Money value={m(e).capital} /> },
        { key: "peak", label: "Peak capital", render: (e) => <Money value={m(e).peakCapital} /> },
        {
          key: "runtime",
          label: "Runtime",
          hint: "Total time in running",
          render: (e) => <span className="tnum">{formatDuration(e.bot.runtimeSec)}</span>,
        },
      ],
    },
  ];
}

/** Slot of the best entry for a row, or null when there's nothing to distinguish. */
function bestSlot(row: MetricRow, entries: CompareEntry[]): number | null {
  if (!row.better || !row.value) return null;
  const vals = entries
    .map((e) => ({ slot: e.slot, v: row.value!(e) }))
    .filter((x): x is { slot: number; v: Dec } => x.v !== undefined);
  if (vals.length < 2) return null;
  const sorted = [...vals].sort((a, b) => (row.better === "high" ? cmpDec(b.v, a.v) : cmpDec(a.v, b.v)));
  // A tie at the top means there's no single best.
  if (cmpDec(sorted[0]!.v, sorted[1]!.v) === 0) return null;
  return sorted[0]!.slot;
}

/** Metrics side by side: rows = metrics, columns = bots; the best value per row is emphasised. */
export function MetricsTable({
  entries,
  period,
  onRemove,
  canRemove,
}: {
  entries: CompareEntry[];
  period: Period;
  onRemove: (id: string) => void;
  canRemove: boolean;
}) {
  const strategiesById = useStrategiesById();
  const accountsById = useAccountsById();
  const colW = `${Math.floor(78 / entries.length)}%`;

  return (
    <Table className="table-fixed text-[13px]">
      <TableHeader>
        <TableRow>
          <TableHead className="w-[22%]">Metric</TableHead>
          {entries.map((e) => (
            <TableHead key={e.slot} style={{ width: colW }} className="h-auto py-2.5 text-right">
              <div className="flex items-start justify-end gap-1">
                <div className="min-w-0 text-right">
                  <div className="flex items-center justify-end gap-1.5">
                    <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ background: e.color }} />
                    <Link
                      to={`/bots/${e.bot.id}`}
                      className="truncate font-medium text-foreground underline-offset-2 hover:underline"
                    >
                      {e.bot.name}
                    </Link>
                    {e.bot.mode === "paper" && <PaperBadge size="sm" />}
                  </div>
                  <div className="truncate text-[12px] text-muted-foreground">
                    {strategiesById.get(e.bot.strategyId)?.strategy.name ?? e.bot.strategyId} ·{" "}
                    {accountsById.get(e.bot.accountId)?.name ?? "—"}
                  </div>
                </div>
                {canRemove && (
                  <Hint content="Remove from comparison">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Remove ${e.bot.name} from comparison`}
                      onClick={() => onRemove(e.bot.id)}
                      className="-mr-1 shrink-0"
                    >
                      <X />
                    </Button>
                  </Hint>
                )}
              </div>
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow className="hover:bg-transparent">
          <TableCell className="text-text-2">Status</TableCell>
          {entries.map((e) => (
            <TableCell key={e.slot} className="text-right">
              <span className="inline-flex max-w-full justify-end">
                <BotStatus bot={e.bot} showDetail={false} />
              </span>
            </TableCell>
          ))}
        </TableRow>
        {sections(period).map((section, si) => (
          <Fragment key={si}>
            <TableRow className="hover:bg-transparent">
              <TableCell
                colSpan={entries.length + 1}
                className="h-8 bg-thead text-[12px] font-medium text-muted-foreground"
              >
                {section.title}
              </TableCell>
            </TableRow>
            {section.rows.map((row) => {
              const best = bestSlot(row, entries);
              return (
                <TableRow key={row.key} className="hover:bg-transparent">
                  <TableCell className="text-text-2">
                    {row.hint ? (
                      <Hint content={row.hint}>
                        <span className="cursor-help underline decoration-line-strong decoration-dotted underline-offset-4">
                          {row.label}
                        </span>
                      </Hint>
                    ) : (
                      row.label
                    )}
                  </TableCell>
                  {entries.map((e) => (
                    <TableCell key={e.slot} className="text-right">
                      <span
                        className={cn(
                          "inline-flex items-center rounded-md px-1.5 py-0.5",
                          best === e.slot && "bg-track font-semibold",
                        )}
                        title={best === e.slot ? "Best in comparison" : undefined}
                      >
                        {row.render(e)}
                      </span>
                    </TableCell>
                  ))}
                </TableRow>
              );
            })}
          </Fragment>
        ))}
      </TableBody>
    </Table>
  );
}
