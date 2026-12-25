import type { Bot, Dec, Market, StrategyManifest, StrategyMarket } from "@astra/shared";
import { Search, SearchX, X } from "lucide-react";
import { useMemo } from "react";
import { useWatch, type UseFormReturn } from "react-hook-form";
import { useSearchParams } from "react-router";
import { DataTable, type ColumnDef } from "@/components/data-table";
import { EmptyState } from "@/components/empty-state";
import { Hint } from "@/components/hint";
import { Dash } from "@/components/num";
import { Checkbox } from "@/components/ui/checkbox";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { formatEnds, formatMoney, formatMoneyCompact, formatPrice } from "@/lib/format";
import { cn } from "@/lib/utils";
import { FilterMenu } from "../list/filter-menu";
import { countBy } from "../list/filters";
import {
  currentMarketFor,
  minOrderUsd,
  MIN_ORDER_SHARES,
  MIN_ORDER_USD,
  type WizardContext,
  type WizardValues,
} from "./schema";
import { recurrenceLabel, selectionLabel } from "./util";

interface MarketRow {
  sm: StrategyMarket;
  market: Market | undefined;
  minOrder: Dec;
  /** Other (non-archived) bots already trading it: allowed without restriction. */
  usedBy: number;
  closedReason?: string;
}

const kindColumn: ColumnDef<MarketRow> = {
  id: "kind",
  header: "Kind",
  accessorFn: (r) => r.sm.kind,
  cell: ({ row: { original: r } }) => (
    <span className="inline-flex h-[22px] items-center rounded-md border border-line px-1.5 text-[12px] text-text-2">
      {r.sm.kind === "series" ? "Series" : "Market"}
    </span>
  ),
};

/** Step 2: markets available to the strategy, selection within `marketSelection.min..max`. */
export function MarketsStep({
  form,
  strategy,
  markets,
  bots,
}: {
  form: UseFormReturn<WizardValues, WizardContext>;
  strategy: StrategyManifest;
  markets: Market[];
  bots: Bot[];
}) {
  const [params, setParams] = useSearchParams();
  const q = params.get("mq") ?? "";
  const category = params.get("mcat") ?? "";
  const setParam = (key: string, value: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );

  const selected = useWatch({ control: form.control, name: "marketIds" });
  const error = form.formState.errors.marketIds?.message ?? form.formState.errors.marketIds?.root?.message;
  const { min, max } = strategy.marketSelection;
  const single = max === 1;

  const rows = useMemo<MarketRow[]>(
    () =>
      strategy.markets.map((sm) => {
        const market = currentMarketFor(sm, markets);
        const closed = sm.kind === "market" && market && market.status !== "open";
        return {
          sm,
          market,
          minOrder: minOrderUsd(market),
          usedBy: bots.filter((b) => !b.archived && b.marketIds.includes(sm.id)).length,
          closedReason: closed ? "Trading on this market is closed" : undefined,
        };
      }),
    [strategy.markets, markets, bots],
  );

  const categories = countBy(rows, (r) => r.sm.category);
  const query = q.trim().toLowerCase();
  const visible = rows.filter(
    (r) => (!category || r.sm.category === category) && (!query || r.sm.title.toLowerCase().includes(query)),
  );

  const toggle = (row: MarketRow) => {
    const id = row.sm.id;
    const has = selected.includes(id);
    // A clone can bring along a market that has closed since: it can be removed, not added.
    if (row.closedReason && !has) return;
    let next: string[];
    if (single) next = has ? [] : [id];
    else if (has) next = selected.filter((x) => x !== id);
    else if (selected.length >= max) return;
    else next = [...selected, id];
    form.setValue("marketIds", next, { shouldDirty: true, shouldValidate: form.formState.isSubmitted || !!error });
  };

  const atMax = !single && selected.length >= max;

  const columns: ColumnDef<MarketRow>[] = [
    {
      id: "select",
      header: () => <span className="sr-only">Select</span>,
      enableSorting: false,
      size: 36,
      meta: { className: "w-9 pr-0", skeleton: "w-4", label: "Select", pin: "start" },
      cell: ({ row: { original: r } }) => {
        const on = selected.includes(r.sm.id);
        const blocked = !on && (Boolean(r.closedReason) || atMax);
        const reason = r.closedReason ?? (atMax && !on ? `Up to ${max} markets` : undefined);
        const control = single ? (
          <button
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={r.sm.title}
            disabled={blocked}
            onClick={(e) => {
              e.stopPropagation();
              toggle(r);
            }}
            className={cn(
              "flex size-4 items-center justify-center rounded-full border border-input outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50",
              on && "border-primary bg-primary",
            )}
          >
            {on && <span className="size-1.5 rounded-full bg-primary-foreground" />}
          </button>
        ) : (
          <Checkbox
            checked={on}
            disabled={blocked}
            aria-label={r.sm.title}
            onClick={(e) => e.stopPropagation()}
            onCheckedChange={() => toggle(r)}
          />
        );
        return reason ? <Hint content={reason}>{<span className="inline-flex">{control}</span>}</Hint> : control;
      },
    },
    {
      id: "title",
      header: "Market",
      accessorFn: (r) => r.sm.title.toLowerCase(),
      meta: { skeleton: "w-40" },
      cell: ({ row: { original: r } }) => (
        <div className="min-w-0 max-w-56 sized:max-w-full">
          <div className="truncate font-medium" title={r.sm.title}>
            {r.sm.title}
          </div>
          <div className="truncate text-[12px] text-muted-foreground">
            {r.closedReason ? (
              <span className="text-warn">Closed — awaiting resolution</span>
            ) : r.usedBy > 0 ? (
              `Traded by ${r.usedBy} bot${r.usedBy === 1 ? "" : "s"}`
            ) : (
              r.sm.outcomes.join(" / ")
            )}
          </div>
        </div>
      ),
    },
    // Only strategies that trade both need to tell them apart.
    ...(new Set(rows.map((r) => r.sm.kind)).size > 1 ? [kindColumn] : []),
    {
      id: "category",
      header: "Category",
      accessorFn: (r) => r.sm.category,
      cell: ({ row: { original: r } }) => <span className="text-text-2">{r.sm.category}</span>,
    },
    {
      id: "ends",
      header: "Ends",
      accessorFn: (r) => r.sm.endDate ?? r.market?.endDate ?? "",
      cell: ({ row: { original: r } }) => {
        const rec = recurrenceLabel(r.sm);
        if (rec) return <span className="text-text-2">{rec}</span>;
        const end = r.sm.endDate ?? r.market?.endDate;
        return end ? <span className="tnum text-text-2">{formatEnds(end)}</span> : <Dash />;
      },
    },
    {
      id: "liquidity",
      header: "Liquidity",
      accessorFn: (r) => r.sm.liquidity ?? r.market?.liquidity ?? "0",
      sortDescFirst: true,
      meta: { align: "right" },
      cell: ({ row: { original: r } }) => {
        const v = r.sm.liquidity ?? r.market?.liquidity;
        return v !== undefined ? <span className="tnum text-text-2">{formatMoneyCompact(v)}</span> : <Dash />;
      },
    },
    {
      id: "volume",
      header: "24h vol",
      accessorFn: (r) => r.sm.volume24h ?? r.market?.volume24h ?? "0",
      sortDescFirst: true,
      meta: { align: "right" },
      cell: ({ row: { original: r } }) => {
        const v = r.sm.volume24h ?? r.market?.volume24h;
        return v !== undefined ? <span className="tnum text-text-2">{formatMoneyCompact(v)}</span> : <Dash />;
      },
    },
    {
      id: "prices",
      header: "Price",
      enableSorting: false,
      meta: { align: "right", skeleton: "w-24" },
      cell: ({ row: { original: r } }) => {
        const prices = r.market?.prices;
        if (!prices || Object.keys(prices).length === 0) return <Dash />;
        return (
          <span className="tnum inline-flex gap-2 whitespace-nowrap">
            {r.sm.outcomes.map((o) => (
              <span key={o}>
                <span className="text-muted-foreground">{o}</span>{" "}
                {prices[o] !== undefined ? formatPrice(prices[o]) : "—"}
              </span>
            ))}
          </span>
        );
      },
    },
    {
      id: "minOrder",
      header: () => (
        <Hint
          content={`Smallest order the CLOB accepts: ${MIN_ORDER_SHARES} shares or ${formatMoney(MIN_ORDER_USD)}, whichever is larger, at the current price.`}
        >
          <span className="cursor-help underline decoration-line-strong decoration-dotted underline-offset-4">
            Min order
          </span>
        </Hint>
      ),
      accessorFn: (r) => r.minOrder,
      meta: { align: "right", label: "Min order" },
      cell: ({ row: { original: r } }) => <span className="tnum text-text-2">{formatMoney(r.minOrder)}</span>,
    },
  ];

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <InputGroup className="h-7 w-60 bg-card">
          <InputGroupAddon>
            <Search className="size-3.5" />
          </InputGroupAddon>
          <InputGroupInput
            placeholder="Search markets…"
            aria-label="Search markets"
            value={q}
            onChange={(e) => setParam("mq", e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
            className="h-7 text-[13px]"
          />
          {q && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton size="icon-xs" aria-label="Clear search" onClick={() => setParam("mq", "")}>
                <X />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>
        {categories.size > 1 && (
          <FilterMenu
            label="Category"
            value={category}
            total={rows.length}
            onChange={(v) => setParam("mcat", v)}
            options={[...categories.entries()].map(([c, n]) => ({ value: c, label: c, count: n }))}
          />
        )}
        <div className="ml-auto text-[12.5px] text-muted-foreground">
          <span className={cn("tnum font-medium", selected.length > 0 ? "text-foreground" : undefined)}>
            {selected.length}
          </span>{" "}
          selected · {selectionLabel(strategy.marketSelection)}
          {min > 1 && selected.length < min && ` · ${min - selected.length} more needed`}
        </div>
      </div>

      <div className="overflow-hidden rounded-[10px] border">
        <DataTable
          storageKey="new-bot.markets"
          columns={columns}
          data={visible}
          getRowId={(r) => r.sm.id}
          onRowClick={(r) => toggle(r)}
          rowClassName={(r) =>
            cn(
              selected.includes(r.sm.id) && "bg-hover",
              (r.closedReason || (atMax && !selected.includes(r.sm.id))) && "cursor-not-allowed text-muted-foreground",
            )
          }
          empty={
            <EmptyState
              compact
              icon={SearchX}
              title={rows.length === 0 ? "This strategy has no markets" : "No markets match"}
              description={rows.length === 0 ? undefined : "Try a different search or category."}
            />
          }
        />
      </div>
      {error && (
        <p role="alert" className="text-[12.5px] text-loss-text">
          {error}
        </p>
      )}
    </div>
  );
}
