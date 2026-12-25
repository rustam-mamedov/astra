import { cmpDec, PLATFORM_LABELS, sumDec, type Scope, type StrategySummary } from "@astra/shared";
import { Layers, Plus } from "lucide-react";
import { useMemo } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { Banner } from "@/components/banner";
import { Card } from "@/components/card";
import { EmptyState } from "@/components/empty-state";
import { Pct, Pnl } from "@/components/num";
import { ScopeSwitch, ScopeTag, usePageScope } from "@/components/scope-switch";
import { Segmented } from "@/components/segmented";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useStrategies } from "@/hooks/queries";
import { marketKindLabel, marketSelectionLabel, plainSummary, strategyCategories } from "./lib";

type Sort = "name" | "pnl" | "bots";
const SORTS = [
  { value: "name", label: "Name" },
  { value: "pnl", label: "PnL" },
  { value: "bots", label: "Bots" },
] as const;

function sortStrategies(list: StrategySummary[], sort: Sort): StrategySummary[] {
  const out = [...list];
  if (sort === "pnl") out.sort((a, b) => cmpDec(b.totalPnl, a.totalPnl));
  else if (sort === "bots") out.sort((a, b) => b.activeBots - a.activeBots || b.totalBots - a.totalBots);
  else out.sort((a, b) => a.strategy.name.localeCompare(b.strategy.name));
  return out;
}

/** Strategies catalog. Strategies are defined in code; the UI only reads them. */
export function StrategiesPage() {
  // Bot counts and PnL cover the bots of the scope.
  const page = usePageScope();
  const { scope } = page;
  const strategies = useStrategies(scope);
  const [params, setParams] = useSearchParams();
  const sortParam = params.get("sort");
  const sort: Sort = sortParam === "pnl" || sortParam === "bots" ? sortParam : "name";
  const sorted = useMemo(
    () => (strategies.data ? sortStrategies(strategies.data, sort) : undefined),
    [strategies.data, sort],
  );

  const totals = useMemo(
    () =>
      strategies.data && {
        active: strategies.data.reduce((n, s) => n + s.activeBots, 0),
        pnl: sumDec(strategies.data.map((s) => s.totalPnl)),
      },
    [strategies.data],
  );

  return (
    <>
      <div className="flex items-center gap-3">
        <ScopeSwitch page={page} />
        <ScopeTag scope={scope} />
        <div className="text-[13px] text-muted-foreground">
          {sorted && totals ? (
            <>
              {sorted.length} {sorted.length === 1 ? "strategy" : "strategies"} · {totals.active} active{" "}
              {scope === "paper" ? "paper bots" : "bots"} · PnL <Pnl value={totals.pnl} />
            </>
          ) : (
            "Loading strategies…"
          )}
        </div>
        <div className="ml-auto flex items-center gap-2 text-[13px] text-muted-foreground">
          Sort
          <Segmented
            aria-label="Sort strategies"
            value={sort}
            options={SORTS}
            onChange={(v) =>
              setParams(
                (p) => {
                  const n = new URLSearchParams(p);
                  if (v === "name") n.delete("sort");
                  else n.set("sort", v);
                  return n;
                },
                { replace: true },
              )
            }
          />
        </div>
      </div>

      {strategies.isError ? (
        <Banner
          tone="loss"
          title="Couldn't load strategies"
          action={
            <Button variant="outline" size="sm" onClick={() => void strategies.refetch()}>
              Retry
            </Button>
          }
        >
          {strategies.error.message}
        </Banner>
      ) : !sorted ? (
        <div className="grid grid-cols-3 gap-4" aria-busy="true" aria-label="Loading strategies">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-[268px] rounded-xl" />
          ))}
        </div>
      ) : sorted.length === 0 ? (
        <Card>
          <EmptyState
            icon={Layers}
            title="No strategies yet"
            description="Strategies are added in code. Once one is deployed it shows up here and in the bot wizard."
          />
        </Card>
      ) : (
        <div className="grid grid-cols-3 gap-4">
          {sorted.map((s) => (
            <StrategyCard key={s.strategy.id} summary={s} scope={scope} />
          ))}
        </div>
      )}
    </>
  );
}

function StrategyCard({ summary, scope }: { summary: StrategySummary; scope: Scope }) {
  const navigate = useNavigate();
  const { strategy: m } = summary;
  const categories = strategyCategories(m);
  const to = `/strategies/${m.id}`;
  return (
    <Card
      className="group flex cursor-pointer flex-col transition-colors hover:border-line-strong"
      onClick={() => void navigate(to)}
    >
      <div className="flex items-start gap-2 px-[18px] pt-4">
        <div className="min-w-0 flex-1">
          <Link
            to={to}
            onClick={(e) => e.stopPropagation()}
            className="block truncate text-[15px] font-semibold tracking-[-0.01em] outline-none hover:underline focus-visible:underline"
          >
            {m.name}
          </Link>
          <div className="mt-0.5 text-[12.5px] text-muted-foreground">
            {PLATFORM_LABELS[m.platform]} · {marketKindLabel(m)}
          </div>
        </div>
        <span className="shrink-0 rounded-md border border-line-strong px-1.5 py-0.5 font-mono text-[11.5px] text-text-2">
          v{m.version}
        </span>
      </div>

      <p className="mt-3 line-clamp-3 min-h-[3lh] px-[18px] text-[13px] leading-relaxed text-text-2">
        {plainSummary(m.description)}
      </p>

      <div className="mt-3 flex flex-wrap gap-1.5 px-[18px]">
        {categories.slice(0, 3).map((c) => (
          <span key={c} className="rounded-md bg-neutral-tint px-1.5 py-0.5 text-[12px] text-text-2">
            {c}
          </span>
        ))}
        {categories.length > 3 && (
          <span className="rounded-md bg-neutral-tint px-1.5 py-0.5 text-[12px] text-muted-foreground">
            +{categories.length - 3}
          </span>
        )}
        <span className="rounded-md border border-line px-1.5 py-0.5 text-[12px] text-muted-foreground">
          {m.markets.length} available · {marketSelectionLabel(m.marketSelection).toLowerCase()}
        </span>
      </div>

      <div className="mt-4 grid grid-cols-3 gap-3 border-t border-line px-[18px] py-3">
        <div>
          <div className="text-[12px] text-muted-foreground">Bots</div>
          <div className="tnum mt-0.5 text-[14px] font-medium">
            {summary.activeBots}
            <span className="text-muted-foreground"> / {summary.totalBots}</span>
          </div>
        </div>
        <div>
          <div className="text-[12px] text-muted-foreground">PnL</div>
          <div className="mt-0.5 text-[14px] font-medium">
            <Pnl value={summary.totalPnl} />
          </div>
        </div>
        <div>
          <div className="text-[12px] text-muted-foreground">ROI</div>
          <div className="mt-0.5 text-[14px] font-medium">
            <Pct value={summary.roi} />
          </div>
        </div>
      </div>

      <div className="mt-auto flex items-center gap-2 border-t border-line px-[18px] py-2.5">
        <span className="text-[12.5px] text-muted-foreground">
          {m.params.length} {m.params.length === 1 ? "parameter" : "parameters"}
        </span>
        <Button variant="outline" size="sm" className="ml-auto" asChild>
          <Link
            to={`/bots/new?strategy=${encodeURIComponent(m.id)}${scope === "paper" ? "&target=paper" : ""}`}
            onClick={(e) => e.stopPropagation()}
          >
            <Plus className="size-3.5" />
            Create bot
          </Link>
        </Button>
      </div>
    </Card>
  );
}
