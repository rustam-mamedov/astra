import { isPositiveDec, type Trade } from "@astra/shared";
import { useMemo, type ReactNode } from "react";
import { DataTable, type ColumnDef } from "@/components/data-table";
import { MarketLink } from "@/components/market-link";
import { Dash, Money, Pnl, Price } from "@/components/num";
import { OutcomeChip, Pill } from "@/components/status";
import { useMarketsById } from "@/hooks/queries";
import { formatAvgPrice, formatDateTime, formatMoney, formatShares } from "@/lib/format";
import { cn } from "@/lib/utils";

function TradeKind({ t }: { t: Trade }) {
  if (t.kind === "resolution") {
    return (
      <Pill tone="config" dot="none" className="rounded-md">
        Resolved
      </Pill>
    );
  }
  if (t.kind === "redeem") {
    return (
      <Pill tone="info" dot="none" className="rounded-md">
        Redeemed
      </Pill>
    );
  }
  return (
    <span className={cn("text-[12.5px] font-medium", t.side === "SELL" ? "text-loss-text" : "text-gain")}>
      {t.side ?? "FILL"}
    </span>
  );
}

/** Fills plus resolution / redeem events. `compact` drops fee and time seconds for Overview. */
export function TradesTable({
  trades,
  isLoading,
  empty,
  compact = false,
}: {
  trades: Trade[] | undefined;
  isLoading?: boolean;
  empty: ReactNode;
  compact?: boolean;
}) {
  const ids = useMemo(() => [...new Set((trades ?? []).map((t) => t.marketId))], [trades]);
  const markets = useMarketsById(ids);
  const columns = useMemo<ColumnDef<Trade>[]>(() => {
    const title = (t: Trade) => markets.get(t.marketId)?.title ?? t.marketId;
    const cols: ColumnDef<Trade>[] = [
      {
        id: "ts",
        header: "Time",
        accessorKey: "ts",
        cell: ({ row }) => <span className="tnum text-text-2">{formatDateTime(row.original.ts, !compact)}</span>,
        meta: { skeleton: "w-24" },
      },
      {
        id: "market",
        header: "Market",
        accessorFn: title,
        cell: ({ row }) => {
          const t = row.original;
          return (
            <div className={cn("min-w-0 sized:max-w-full", compact ? "max-w-[250px]" : "max-w-[220px]")}>
              <MarketLink id={t.marketId} market={markets.get(t.marketId)} />
              {compact && (
                <div className="tnum truncate text-[12px] text-muted-foreground">
                  {t.kind === "fill" ? (t.side ?? "FILL") : t.kind === "resolution" ? "Resolved" : "Redeemed"} ·{" "}
                  {t.outcome} · {formatShares(t.shares)} sh @ {formatAvgPrice(t.price)}
                </div>
              )}
            </div>
          );
        },
        meta: { skeleton: "w-40" },
      },
    ];
    if (!compact) {
      cols.push(
        {
          id: "side",
          header: "Side",
          accessorFn: (t) => `${t.side ?? t.kind} ${t.outcome}`,
          cell: ({ row }) => (
            <span className="inline-flex items-center gap-2">
              <TradeKind t={row.original} />
              <OutcomeChip outcome={row.original.outcome} />
            </span>
          ),
        },
        {
          id: "price",
          header: "Price",
          accessorKey: "price",
          cell: ({ row }) => <Price value={row.original.price} />,
          meta: { align: "right" },
        },
        {
          id: "shares",
          header: "Shares",
          accessorKey: "shares",
          cell: ({ row }) => <span className="tnum">{formatShares(row.original.shares)}</span>,
          meta: { align: "right" },
        },
      );
    }
    cols.push({
      id: "amount",
      header: "Amount",
      accessorKey: "amount",
      cell: ({ row }) => <Money value={row.original.amount} />,
      meta: { align: "right" },
    });
    if (!compact) {
      cols.push({
        id: "fee",
        header: "Fee",
        accessorKey: "fee",
        cell: ({ row }) =>
          isPositiveDec(row.original.fee) ? (
            <span className="tnum text-text-2">{formatMoney(row.original.fee)}</span>
          ) : (
            <Dash />
          ),
        meta: { align: "right" },
      });
    }
    cols.push({
      id: "realized",
      header: "Realized PnL",
      accessorFn: (t) => t.realizedPnl ?? "0",
      cell: ({ row }) => (row.original.realizedPnl === undefined ? <Dash /> : <Pnl value={row.original.realizedPnl} />),
      meta: { align: "right" },
    });
    return cols;
  }, [markets, compact]);

  return (
    <DataTable
      storageKey={compact ? "bot.trades.compact" : "bot.trades"}
      columns={columns}
      data={trades}
      isLoading={isLoading}
      empty={empty}
      getRowId={(t) => t.id}
      initialSorting={[{ id: "ts", desc: true }]}
      skeletonRows={compact ? 4 : 8}
    />
  );
}
