import {
  fromDec,
  notional,
  ratio,
  toDec,
  type ActionAvailability,
  type Bot,
  type Market,
  type Position,
} from "@astra/shared";
import { Loader2 } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { api } from "@/api";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { DataTable, stop, type ColumnDef } from "@/components/data-table";
import { DisabledReason } from "@/components/hint";
import { MarketLink } from "@/components/market-link";
import { Money, Pct, Pnl, Price } from "@/components/num";
import { OutcomeChip, Pill } from "@/components/status";
import { Button } from "@/components/ui/button";
import { useMarketsById } from "@/hooks/queries";
import { useAction, useIdempotencyKey } from "@/hooks/mutations";
import { formatAvgPrice, formatEnds, formatMoney, formatShares } from "@/lib/format";
import { qk } from "@/lib/query";
import { cn } from "@/lib/utils";
import { useClosePositionAvailability } from "./hooks";
import { positionValue } from "./lib";

function PositionStatus({ p, market }: { p: Position; market: Market | undefined }) {
  if (p.status === "open" && market && market.status !== "open") {
    return (
      <Pill tone="warn" dot="ring">
        Awaiting resolution
      </Pill>
    );
  }
  if (p.status === "open") return <Pill tone="info">Open</Pill>;
  if (p.status === "resolved") {
    return (
      <Pill tone="neutral" dot="none">
        Resolved{market?.winningOutcome ? ` · ${market.winningOutcome} won` : ""}
      </Pill>
    );
  }
  return (
    <Pill tone="neutral" dot="none">
      Closed
    </Pill>
  );
}

/** Positions of one bot. `compact` is the Overview card variant (open positions only, fewer columns). */
export function PositionsTable({
  bot,
  positions,
  isLoading,
  empty,
  compact = false,
}: {
  bot: Bot;
  positions: Position[] | undefined;
  isLoading?: boolean;
  empty: ReactNode;
  compact?: boolean;
}) {
  const ids = useMemo(() => [...new Set((positions ?? []).map((p) => p.marketId))], [positions]);
  const markets = useMarketsById(ids);
  const closeAvailability = useClosePositionAvailability(bot);
  const showOpenOnly = compact || (positions ?? []).every((p) => p.status === "open");

  const columns = useMemo<ColumnDef<Position>[]>(() => {
    const marketCol: ColumnDef<Position> = {
      id: "market",
      header: "Market",
      accessorFn: (p) => markets.get(p.marketId)?.title ?? p.marketId,
      cell: ({ row }) => {
        const p = row.original;
        const m = markets.get(p.marketId);
        return (
          <div
            className={cn("min-w-0 sized:max-w-full", compact ? "max-w-[260px]" : "max-w-[300px] laptop:max-w-[276px]")}
          >
            <MarketLink id={p.marketId} market={m} />
            {compact ? (
              <div className="tnum truncate text-[12px] text-muted-foreground">
                {p.outcome} · {formatShares(p.shares)} sh · {formatAvgPrice(p.avgPrice)} →{" "}
                {formatAvgPrice(p.currentPrice)}
              </div>
            ) : (
              m && (
                <div className="tnum text-[12px] text-muted-foreground">
                  {m.status === "open" ? `Ends ${formatEnds(m.endDate)}` : `Ended ${formatEnds(m.endDate)}`}
                </div>
              )
            )}
          </div>
        );
      },
      meta: { skeleton: "w-44" },
    };
    const detailCols: ColumnDef<Position>[] = [
      {
        id: "outcome",
        header: "Outcome",
        accessorKey: "outcome",
        cell: ({ row }) => <OutcomeChip outcome={row.original.outcome} />,
      },
      {
        id: "shares",
        header: "Shares",
        accessorKey: "shares",
        cell: ({ row }) => <span className="tnum">{formatShares(row.original.shares)}</span>,
        meta: { align: "right" },
      },
      {
        id: "avg",
        header: "Avg",
        accessorKey: "avgPrice",
        cell: ({ row }) => <span className="tnum">{formatAvgPrice(row.original.avgPrice)}</span>,
        meta: { align: "right" },
      },
      {
        id: "current",
        header: "Current",
        accessorKey: "currentPrice",
        cell: ({ row }) => <Price value={row.original.currentPrice} />,
        meta: { align: "right" },
      },
    ];
    const cols: ColumnDef<Position>[] = [
      marketCol,
      ...(compact ? [] : detailCols),
      {
        id: "value",
        header: "Value",
        accessorFn: positionValue,
        cell: ({ row }) => <Money value={positionValue(row.original)} />,
        meta: { align: "right" },
      },
      {
        id: "pnl",
        header: showOpenOnly ? "Unrealized" : "PnL",
        accessorFn: (p) => (p.status === "open" ? p.unrealizedPnl : p.realizedPnl),
        cell: ({ row }) => {
          const p = row.original;
          // The server sends the exact cost basis (fees included); the mock only has the average price.
          const cost =
            p.costBasis !== undefined
              ? fromDec(p.costBasis)
              : notional(fromDec(p.shares), fromDec(p.avgPrice), "halfEven");
          const pnl = p.status === "open" ? p.unrealizedPnl : p.realizedPnl;
          return (
            <span className="inline-flex flex-col items-end leading-tight">
              <Pnl value={pnl} />
              {p.status === "open" && cost > 0n ? (
                <Pct value={toDec(ratio(fromDec(pnl), cost))} className="text-[12px]" />
              ) : (
                <span className="text-[12px] text-muted-foreground">{p.status === "open" ? "" : "realized"}</span>
              )}
            </span>
          );
        },
        meta: { align: "right" },
      },
    ];
    if (!compact) {
      cols.push({
        id: "status",
        header: "Status",
        accessorKey: "status",
        cell: ({ row }) => <PositionStatus p={row.original} market={markets.get(row.original.marketId)} />,
        meta: { skeleton: "w-20" },
      });
    }
    cols.push({
      id: "actions",
      header: () => <span className="sr-only">Actions</span>,
      enableSorting: false,
      cell: ({ row }) =>
        row.original.status === "open" ? (
          <ClosePositionButton
            bot={bot}
            position={row.original}
            market={markets.get(row.original.marketId)}
            availability={closeAvailability(markets.get(row.original.marketId))}
          />
        ) : null,
      meta: { align: "right", className: "w-[84px]", skeleton: "w-12", label: "Actions", pin: "end" },
    });
    return cols;
  }, [markets, bot, closeAvailability, compact, showOpenOnly]);

  return (
    <DataTable
      storageKey={compact ? "bot.positions.compact" : "bot.positions"}
      columns={columns}
      data={positions}
      isLoading={isLoading}
      empty={empty}
      getRowId={(p) => p.id}
      skeletonRows={compact ? 2 : 5}
      initialSorting={[{ id: "value", desc: true }]}
    />
  );
}

/** Close with confirmation; availability per matrix + market state. */
function ClosePositionButton({
  bot,
  position,
  market,
  availability,
}: {
  bot: Bot;
  position: Position;
  market: Market | undefined;
  availability: ActionAvailability;
}) {
  const [open, setOpen] = useState(false);
  // One key per confirmation opening; a retry from the same dialog reuses it.
  const idempotencyKey = useIdempotencyKey(open);
  const close = useAction({
    fn: (key: string) => api.bots.closePosition(bot.id, position.id, { idempotencyKey: key }),
    success: "Close order sent",
    onSuccess: (_r, _v, client) => {
      void client.invalidateQueries({ queryKey: qk.botPositions(bot.id) });
      void client.invalidateQueries({ queryKey: qk.botOrdersAll(bot.id) });
      void client.invalidateQueries({ queryKey: qk.bot(bot.id) });
    },
  });
  const title = market?.title ?? position.marketId;
  return (
    <span onClick={stop}>
      <DisabledReason reason={availability.enabled ? undefined : availability.reason} side="left">
        <Button
          variant="outline"
          size="xs"
          disabled={!availability.enabled || close.isPending}
          onClick={() => setOpen(true)}
        >
          {close.isPending && <Loader2 className="size-3 animate-spin" />}
          Close
        </Button>
      </DisabledReason>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Close position?"
        description={`Sells ${formatShares(position.shares, true)} of ${position.outcome} in “${title}” at market. Estimated proceeds ${formatMoney(positionValue(position))}.`}
        confirmLabel="Close position"
        onConfirm={() => close.mutateAsync(idempotencyKey)}
      />
    </span>
  );
}
