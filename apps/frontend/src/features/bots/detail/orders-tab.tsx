import {
  fromDec,
  ORDER_STATUS_LABELS,
  ORDER_STATUSES,
  ratio,
  toDec,
  type ActionAvailability,
  type Bot,
  type Order,
  type OrderStatus,
} from "@astra/shared";
import { ListOrdered, Loader2 } from "lucide-react";
import { useMemo } from "react";
import { api } from "@/api";
import { useBotAvailability } from "@/components/bot-actions";
import { Card, CardHeader } from "@/components/card";
import { DataTable, stop, type ColumnDef } from "@/components/data-table";
import { EmptyState } from "@/components/empty-state";
import { LoadMore } from "@/components/load-more";
import { DisabledReason } from "@/components/hint";
import { MarketLink } from "@/components/market-link";
import { Price } from "@/components/num";
import { QueryError } from "@/components/query-error";
import { Segmented } from "@/components/segmented";
import { OrderStatusPill, OutcomeChip } from "@/components/status";
import { Button } from "@/components/ui/button";
import { countLabel, flatPages, pageTotal, useBotOrders, useMarketsById } from "@/hooks/queries";
import { useAction } from "@/hooks/mutations";
import { formatDateTime, formatMoney, formatShares } from "@/lib/format";
import { qk, type BotOrdersFilter } from "@/lib/query";
import { cn } from "@/lib/utils";
import { useUrlParam } from "./hooks";

const OPEN_STATUSES: OrderStatus[] = ["open", "partially_filled"];
const OPEN_SCOPE: BotOrdersFilter = { scope: "open" };

/** Server filter of the history card: open statuses live in the `open` scope, the rest in `history`. */
function historyFilter(status: StatusFilter): BotOrdersFilter {
  if (status === "all") return { scope: "history" };
  return { scope: OPEN_STATUSES.includes(status) ? "open" : "history", statuses: [status] };
}

const newestFirst = (list: Order[] | undefined) =>
  list ? list.slice().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)) : undefined;

type StatusFilter = OrderStatus | "all";
const STATUS_OPTIONS: { value: StatusFilter; label: string }[] = [
  { value: "all", label: "All" },
  ...ORDER_STATUSES.map((s) => ({ value: s, label: s === "partially_filled" ? "Partial" : ORDER_STATUS_LABELS[s] })),
];

export function OrdersTab({ bot }: { bot: Bot }) {
  const [raw, setStatus] = useUrlParam("ostatus", "all");
  const status = (STATUS_OPTIONS.some((o) => o.value === raw) ? raw : "all") as StatusFilter;
  const openQ = useBotOrders(bot.id, OPEN_SCOPE);
  const historyQ = useBotOrders(bot.id, historyFilter(status));
  const availability = useBotAvailability(bot);
  const cancelA = availability("cancelOrder");

  const open = useMemo(() => newestFirst(flatPages(openQ.data)), [openQ.data]);
  const history = useMemo(() => newestFirst(flatPages(historyQ.data)), [historyQ.data]);
  const ids = useMemo(
    () => [...new Set([...(open ?? []), ...(history ?? [])].map((o) => o.marketId))],
    [open, history],
  );
  const markets = useMarketsById(ids);
  // Server-computed: notional reserved by open BUY orders.
  const reserved = bot.metrics.reserved;

  const base = useMemo<ColumnDef<Order>[]>(
    () => [
      {
        id: "market",
        header: "Market",
        accessorFn: (o) => markets.get(o.marketId)?.title ?? o.marketId,
        cell: ({ row }) => (
          <div className="max-w-[240px] laptop:max-w-[212px] sized:max-w-full min-w-0">
            <MarketLink id={row.original.marketId} market={markets.get(row.original.marketId)} />
          </div>
        ),
        meta: { skeleton: "w-40" },
      },
      {
        id: "side",
        header: "Side",
        accessorFn: (o) => `${o.side} ${o.outcome}`,
        cell: ({ row }) => (
          <span className="inline-flex items-center gap-2">
            <span
              className={cn("text-[12.5px] font-medium", row.original.side === "BUY" ? "text-gain" : "text-loss-text")}
            >
              {row.original.side}
            </span>
            <OutcomeChip outcome={row.original.outcome} />
          </span>
        ),
      },
      {
        id: "type",
        header: "Type",
        accessorFn: (o) => `${o.type} ${o.timeInForce}`,
        cell: ({ row }) => (
          <span className="text-[12.5px] text-text-2">
            {row.original.type} <span className="text-muted-foreground">· {row.original.timeInForce}</span>
          </span>
        ),
      },
      {
        id: "price",
        header: "Price",
        accessorKey: "price",
        cell: ({ row }) =>
          row.original.type === "MARKET" && fromDec(row.original.price) === 0n ? (
            <span className="text-muted-foreground">Market</span>
          ) : (
            <Price value={row.original.price} />
          ),
        meta: { align: "right" },
      },
      {
        id: "size",
        header: "Size",
        accessorKey: "size",
        cell: ({ row }) =>
          row.original.type === "MARKET" && row.original.amount !== undefined && row.original.side === "BUY" ? (
            <span className="tnum">{formatMoney(row.original.amount)}</span>
          ) : (
            <span className="tnum">{formatShares(row.original.size)}</span>
          ),
        meta: { align: "right" },
      },
      {
        id: "filled",
        header: "Filled",
        accessorKey: "filled",
        cell: ({ row }) => <span className="tnum text-text-2">{formatShares(row.original.filled)}</span>,
        meta: { align: "right" },
      },
      {
        id: "status",
        header: "Status",
        accessorKey: "status",
        cell: ({ row }) => {
          const o = row.original;
          const size = fromDec(o.size);
          const pill = (
            <OrderStatusPill status={o.status} filled={size > 0n ? toDec(ratio(fromDec(o.filled), size)) : undefined} />
          );
          return o.rejectReason ? (
            <span className="inline-flex items-center gap-2" title={o.rejectReason}>
              {pill}
              <span className="max-w-[160px] sized:max-w-full truncate text-[12px] text-muted-foreground">
                {o.rejectReason}
              </span>
            </span>
          ) : (
            pill
          );
        },
        meta: { skeleton: "w-20" },
      },
      {
        id: "created",
        header: "Created",
        accessorKey: "createdAt",
        cell: ({ row }) => <span className="tnum text-text-2">{formatDateTime(row.original.createdAt, true)}</span>,
        meta: { skeleton: "w-24" },
      },
    ],
    [markets],
  );

  const openColumns = useMemo<ColumnDef<Order>[]>(
    () => [
      ...base,
      {
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        enableSorting: false,
        cell: ({ row }) => <CancelOrderButton bot={bot} order={row.original} availability={cancelA} />,
        meta: { align: "right", className: "w-[88px]", skeleton: "w-12", label: "Actions", pin: "end" },
      },
    ],
    [base, bot, cancelA],
  );

  const failed = openQ.isError ? openQ : historyQ.isError ? historyQ : undefined;
  if (failed) return <QueryError what="orders" onRetry={() => void failed.refetch()} />;

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader
          title="Open orders"
          meta={
            open
              ? `${countLabel(open.length, pageTotal(openQ.data), openQ.hasNextPage)} · ${formatMoney(reserved)} reserved by BUY orders`
              : undefined
          }
        />
        <DataTable
          storageKey="bot.orders.open"
          columns={openColumns}
          data={open}
          isLoading={openQ.isLoading}
          getRowId={(o) => o.id}
          skeletonRows={2}
          empty={
            <EmptyState
              compact
              icon={ListOrdered}
              title="No open orders"
              description="Orders the bot places appear here until they fill or are cancelled."
              action={
                <Button variant="outline" size="sm" onClick={() => setStatus("all")}>
                  View order history
                </Button>
              }
            />
          }
        />
        <LoadMore
          hasNextPage={openQ.hasNextPage}
          isFetchingNextPage={openQ.isFetchingNextPage}
          fetchNextPage={openQ.fetchNextPage}
        />
      </Card>
      <Card>
        <CardHeader
          title="Order history"
          meta={
            history
              ? `${countLabel(history.length, pageTotal(historyQ.data), historyQ.hasNextPage)} ${(pageTotal(historyQ.data) ?? history.length) === 1 ? "order" : "orders"}`
              : undefined
          }
          right={
            <Segmented
              aria-label="Order status"
              value={status}
              onChange={(v) => setStatus(v)}
              options={STATUS_OPTIONS}
            />
          }
        />
        <DataTable
          storageKey="bot.orders.history"
          columns={base}
          data={history}
          isLoading={historyQ.isLoading}
          getRowId={(o) => o.id}
          initialSorting={[{ id: "created", desc: true }]}
          empty={
            <EmptyState
              compact
              icon={ListOrdered}
              title={
                status === "all"
                  ? "No orders yet"
                  : `No ${ORDER_STATUS_LABELS[status as OrderStatus].toLowerCase()} orders`
              }
              description="Try another status filter."
              action={
                status !== "all" ? (
                  <Button variant="outline" size="sm" onClick={() => setStatus("all")}>
                    Show all orders
                  </Button>
                ) : undefined
              }
            />
          }
        />
        <LoadMore
          hasNextPage={historyQ.hasNextPage}
          isFetchingNextPage={historyQ.isFetchingNextPage}
          fetchNextPage={historyQ.fetchNextPage}
          label="Load older orders"
        />
      </Card>
    </div>
  );
}

function CancelOrderButton({ bot, order, availability }: { bot: Bot; order: Order; availability: ActionAvailability }) {
  const cancel = useAction({
    fn: () => api.bots.cancelOrder(bot.id, order.id),
    success: "Order cancelled",
    onSuccess: (_r, _v, client) => {
      void client.invalidateQueries({ queryKey: qk.botOrdersAll(bot.id) });
      void client.invalidateQueries({ queryKey: qk.bot(bot.id) });
    },
  });
  return (
    <span onClick={stop}>
      <DisabledReason reason={availability.enabled ? undefined : availability.reason} side="left">
        <Button
          variant="outline"
          size="xs"
          disabled={!availability.enabled || cancel.isPending}
          onClick={() => void cancel.mutateAsync().catch(() => {})}
        >
          {cancel.isPending && <Loader2 className="size-3 animate-spin" />}
          Cancel
        </Button>
      </DisabledReason>
    </span>
  );
}
