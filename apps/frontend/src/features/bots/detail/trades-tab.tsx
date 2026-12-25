import { TRADE_KIND_FILTERS, type Bot, type Trade, type TradeKindFilter } from "@astra/shared";
import { ArrowLeftRight, Download } from "lucide-react";
import { useMemo } from "react";
import { Link } from "react-router";
import { Card, CardHeader } from "@/components/card";
import { EmptyState } from "@/components/empty-state";
import { LoadMore } from "@/components/load-more";
import { QueryError } from "@/components/query-error";
import { Segmented } from "@/components/segmented";
import { Button } from "@/components/ui/button";
import { countLabel, flatPages, useBotTrades, useMarketsById } from "@/hooks/queries";
import { formatMoney } from "@/lib/format";
import { useBotExport } from "./export";
import { useUrlParam } from "./hooks";
import { TradesTable } from "./trades-table";

type KindFilter = "all" | TradeKindFilter;
const KIND_OPTIONS: { value: KindFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "fill", label: "Fills" },
  { value: "settlement", label: "Resolutions & redeems" },
];

export function TradesTab({ bot }: { bot: Bot }) {
  const markets = useMarketsById();
  const [raw, setKind] = useUrlParam("tkind", "all");
  const tradeKind = TRADE_KIND_FILTERS.find((k) => k === raw);
  const kind: KindFilter = tradeKind ?? "all";
  // The kind filter is server-side: pages, `total`, `summary` and the export all follow it.
  const q = useBotTrades(bot.id, tradeKind ? { kind: tradeKind } : {});

  // Loaded pages (newest first); older pages load on demand.
  const rows = useMemo<Trade[] | undefined>(() => flatPages(q.data), [q.data]);

  // Totals over every trade matching the filter (server `summary`, first page), not just the loaded pages.
  const summary = q.data?.pages[0]?.summary;
  const exporter = useBotExport(bot, { marketTitle: (id) => markets.get(id)?.title ?? id });

  if (q.isError) return <QueryError what="trades" onRetry={() => void q.refetch()} />;

  return (
    <Card>
      <CardHeader
        title="Trades"
        meta={
          // While a new kind loads, the previous kind's totals are hidden rather than shown as current.
          rows && summary && !q.isPlaceholderData
            ? `${countLabel(rows.length, summary.count, q.hasNextPage)} rows · ${formatMoney(summary.volume)} filled · ${formatMoney(summary.fees)} fees`
            : undefined
        }
        right={
          <>
            <Segmented aria-label="Trade kind" value={kind} onChange={(v) => setKind(v)} options={KIND_OPTIONS} />
            <Button
              variant="outline"
              size="sm"
              onClick={() => exporter.run("trades.csv", { tradeKind })}
              disabled={exporter.pending || !rows || (summary?.count ?? rows.length) === 0}
            >
              <Download className="size-3.5" />
              Export CSV
            </Button>
          </>
        }
      />
      <TradesTable
        trades={rows}
        isLoading={q.isLoading}
        empty={
          <EmptyState
            compact
            icon={ArrowLeftRight}
            title={kind === "all" ? "No trades yet" : "Nothing matches this filter"}
            description={
              kind === "all"
                ? "Fills, resolutions and redemptions show up here as the bot trades."
                : "Switch the filter to see other trade events."
            }
            action={
              kind === "all" ? (
                <Button variant="outline" size="sm" asChild>
                  <Link to="?tab=orders">View orders</Link>
                </Button>
              ) : (
                <Button variant="outline" size="sm" onClick={() => setKind("all")}>
                  Show all trades
                </Button>
              )
            }
          />
        }
      />
      <LoadMore
        hasNextPage={q.hasNextPage}
        isFetchingNextPage={q.isFetchingNextPage}
        fetchNextPage={q.fetchNextPage}
        label="Load older trades"
      />
    </Card>
  );
}
