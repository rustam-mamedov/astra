import {
  cmpDec,
  formatParamValue,
  isDecParam,
  isIntParam,
  PLATFORM_LABELS,
  type Bot,
  type Scope,
  type StrategyMarket,
  type StrategyParam,
  type StrategySummary,
} from "@astra/shared";
import { Bot as BotIcon, Plus } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { EntityNotFound } from "@/app/not-found";
import { Banner } from "@/components/banner";
import { Card, CardBody, CardHeader } from "@/components/card";
import { DataTable, type ColumnDef } from "@/components/data-table";
import { EmptyState } from "@/components/empty-state";
import { Hint } from "@/components/hint";
import { QueryError } from "@/components/query-error";
import { Dash, Money, Pct, Pnl } from "@/components/num";
import { ScopeBar, scopedLabel, usePageScope, type PageScope } from "@/components/scope-switch";
import { ArchivedBadge, BotStatusPill, OutcomeChip, PaperBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAccountName, useBots, useStrategies, useStrategy } from "@/hooks/queries";
import { formatEnds, formatMoneyCompact, formatPct, signClass } from "@/lib/format";
import { cn } from "@/lib/utils";
import { marketKindLabel, marketSelectionLabel, PARAM_TYPE_LABELS, paramRange } from "./lib";
import { Prose } from "./prose";

/** Strategy page. */
export function StrategyPage() {
  const { id = "" } = useParams();
  const page = usePageScope();
  const list = useStrategies(page.scope);
  const one = useStrategy(id, page.scope);
  const listed = list.data?.find((s) => s.strategy.id === id);
  const data = one.data ?? listed;

  if (!data && list.isSuccess && !listed) {
    return <EntityNotFound what="Strategy" backTo="/strategies" backLabel="Back to strategies" />;
  }
  if (!data) {
    if (one.isError && list.isError) {
      return (
        <Banner
          tone="loss"
          title="Couldn't load the strategy"
          action={
            <Button variant="outline" size="sm" onClick={() => void Promise.all([one.refetch(), list.refetch()])}>
              Retry
            </Button>
          }
        >
          {one.error.message}
        </Banner>
      );
    }
    return <StrategySkeleton />;
  }
  return <StrategyView summary={data} page={page} />;
}

function createBotHref(id: string, scope: Scope) {
  return `/bots/new?strategy=${encodeURIComponent(id)}${scope === "paper" ? "&target=paper" : ""}`;
}

function StrategyView({ summary, page }: { summary: StrategySummary; page: PageScope }) {
  const m = summary.strategy;
  const { scope } = page;
  const bots = useBots();
  // The strip and the bots list cover the bots of the scope.
  const strategyBots = useMemo(
    () => bots.data?.filter((b) => b.strategyId === m.id && b.mode === scope),
    [bots.data, m.id, scope],
  );

  return (
    <>
      <ScopeBar page={page} />
      {/* entity header */}
      <div className="flex items-start gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <h2 className="truncate text-[22px] leading-8 font-semibold tracking-[-0.01em]">{m.name}</h2>
            <span className="rounded-md border border-line-strong px-1.5 py-0.5 font-mono text-[11.5px] text-text-2">
              v{m.version}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 text-[13px] text-muted-foreground">
            <span>{PLATFORM_LABELS[m.platform]}</span>
            <span className="text-faint">·</span>
            <span>{marketKindLabel(m)}</span>
            <span className="text-faint">·</span>
            <span className="font-mono text-[12px]">{m.id}</span>
          </div>
        </div>
        <Button className="ml-auto shrink-0" asChild>
          <Link to={createBotHref(m.id, scope)}>
            <Plus className="size-4" />
            {scope === "paper" ? "Create paper bot with this strategy" : "Create bot with this strategy"}
          </Link>
        </Button>
      </div>

      {/* summary strip */}
      <Card className="grid grid-cols-5 divide-x divide-line">
        <StripCell
          label={scopedLabel("Bots", scope)}
          value={
            <>
              {summary.activeBots}
              <span className="text-muted-foreground"> / {summary.totalBots}</span>
            </>
          }
          sub="active / total"
        />
        <StripCell
          label={scopedLabel("Total PnL", scope)}
          value={<Pnl value={summary.totalPnl} />}
          sub="All bots, all time"
        />
        <StripCell label={scopedLabel("ROI", scope)} value={<Pct value={summary.roi} />} sub="On peak capital" />
        <StripCell label="Available markets" value={m.markets.length} sub={marketKindLabel(m)} />
        <StripCell label="Market selection" value={marketSelectionLabel(m.marketSelection)} sub="per bot" small />
      </Card>

      <div className="grid grid-cols-[minmax(0,1fr)_360px] items-start gap-4">
        <div className="grid min-w-0 gap-4">
          <Card>
            <CardHeader title="About" />
            <CardBody className="pt-0">
              <Prose>{m.description}</Prose>
            </CardBody>
          </Card>
          <ParamsCard params={m.params} />
          <MarketsCard markets={m.markets} />
        </div>
        <BotsCard strategyId={m.id} version={m.version} bots={strategyBots} query={bots} scope={scope} />
      </div>
    </>
  );
}

function StripCell({
  label,
  value,
  sub,
  small,
}: {
  label: ReactNode;
  value: ReactNode;
  sub?: ReactNode;
  small?: boolean;
}) {
  return (
    <div className="min-w-0 px-[18px] py-3.5">
      <div className="text-[12.5px] text-muted-foreground">{label}</div>
      <div
        className={cn(
          "tnum mt-1 truncate font-semibold tracking-[-0.01em]",
          small ? "text-[16px] leading-7" : "text-[20px] leading-7",
        )}
      >
        {value}
      </div>
      {sub !== undefined && <div className="mt-0.5 truncate text-[12.5px] text-muted-foreground">{sub}</div>}
    </div>
  );
}

/* ---------------------------------------------------------------- params */

function ParamsCard({ params }: { params: StrategyParam[] }) {
  const columns = useMemo<ColumnDef<StrategyParam>[]>(
    () => [
      {
        id: "param",
        header: "Parameter",
        enableSorting: false,
        cell: ({ row: { original: p } }) => (
          <div className="leading-tight">
            <div className="font-medium">
              {p.label}
              {p.required && <span className="ml-1 text-tertiary">*</span>}
            </div>
            <div className="mt-0.5 text-[12px] text-muted-foreground">
              <span className="font-mono">{p.key}</span> · {PARAM_TYPE_LABELS[p.type]}
            </div>
          </div>
        ),
      },
      {
        id: "default",
        header: "Default",
        enableSorting: false,
        meta: { align: "right" },
        cell: ({ row: { original: p } }) => <span className="tnum font-medium">{formatParamValue(p, p.default)}</span>,
      },
      {
        id: "range",
        header: "Range",
        enableSorting: false,
        meta: { align: "right" },
        cell: ({ row: { original: p } }) => {
          const r = paramRange(p);
          return (
            <span className="tnum text-text-2">
              {r === "—" ? <Dash /> : r}
              {(isDecParam(p) || isIntParam(p)) && p.step !== undefined && (
                <span className="block text-[12px] text-muted-foreground">step {formatParamValue(p, p.step)}</span>
              )}
            </span>
          );
        },
      },
      {
        id: "description",
        header: "Description",
        enableSorting: false,
        meta: { className: "whitespace-normal min-w-[200px]" },
        cell: ({ row: { original: p } }) =>
          p.description ? (
            <span className="text-[12.5px] leading-snug text-muted-foreground">{p.description}</span>
          ) : (
            <Dash />
          ),
      },
    ],
    [],
  );
  return (
    <Card className="overflow-hidden">
      <CardHeader title="Parameters" meta={`${params.length} · defaults prefill the bot wizard`} />
      <DataTable
        storageKey="strategy.params"
        columns={columns}
        data={params}
        getRowId={(p) => p.key}
        empty={<EmptyState compact title="No parameters" description="This strategy has no tunable parameters." />}
      />
    </Card>
  );
}

/* ---------------------------------------------------------------- markets */

function MarketsCard({ markets }: { markets: StrategyMarket[] }) {
  const columns = useMemo<ColumnDef<StrategyMarket>[]>(
    () => [
      {
        id: "title",
        header: "Market",
        accessorFn: (x) => x.title.toLowerCase(),
        cell: ({ row: { original: x } }) => (
          <div className="max-w-[320px] sized:max-w-full min-w-0 leading-tight">
            <div className="truncate font-medium">{x.title}</div>
            <div className="mt-0.5 text-[12px] text-muted-foreground">
              {x.kind === "series"
                ? `Series · every ${x.recurrence ?? "—"}`
                : x.endDate
                  ? `Ends ${formatEnds(x.endDate)}`
                  : "Market"}
            </div>
          </div>
        ),
      },
      {
        id: "category",
        header: "Category",
        accessorKey: "category",
        cell: (c) => <span className="text-text-2">{c.getValue<string>()}</span>,
      },
      {
        id: "outcomes",
        header: "Outcomes",
        enableSorting: false,
        cell: ({ row: { original: x } }) => (
          <span className="flex gap-1">
            {x.outcomes.map((o) => (
              <OutcomeChip key={o} outcome={o} />
            ))}
          </span>
        ),
      },
      {
        id: "liquidity",
        header: "Liquidity",
        accessorFn: (x) => x.liquidity ?? -1,
        meta: { align: "right" },
        cell: ({ row: { original: x } }) =>
          x.liquidity !== undefined ? <span className="tnum">{formatMoneyCompact(x.liquidity)}</span> : <Dash />,
      },
      {
        id: "volume",
        header: "24h volume",
        accessorFn: (x) => x.volume24h ?? -1,
        meta: { align: "right" },
        cell: ({ row: { original: x } }) =>
          x.volume24h !== undefined ? (
            <span className="tnum text-text-2">{formatMoneyCompact(x.volume24h)}</span>
          ) : (
            <Dash />
          ),
      },
    ],
    [],
  );
  return (
    <Card className="overflow-hidden">
      <CardHeader title="Available markets" meta={markets.length} />
      <DataTable
        storageKey="strategy.markets"
        columns={columns}
        data={markets}
        getRowId={(x) => x.id}
        empty={<EmptyState compact title="No markets" description="The strategy doesn't list any markets yet." />}
      />
    </Card>
  );
}

/* ---------------------------------------------------------------- bots */

function BotsCard({
  strategyId,
  version,
  bots,
  query,
  scope,
}: {
  strategyId: string;
  version: string;
  /** Bots of this strategy in the scope; undefined while loading or after a failed request. */
  bots: Bot[] | undefined;
  query: ReturnType<typeof useBots>;
  scope: Scope;
}) {
  const accountName = useAccountName();
  const [params, setParams] = useSearchParams();
  const showArchived = params.get("archived") === "1";
  const live = useMemo(
    () => (bots ?? []).filter((b) => !b.archived).sort((a, b) => cmpDec(b.metrics.totalPnl, a.metrics.totalPnl)),
    [bots],
  );
  const archived = useMemo(() => (bots ?? []).filter((b) => b.archived), [bots]);
  const shown = showArchived ? [...live, ...archived] : live;

  const toggleArchived = () =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (showArchived) n.delete("archived");
        else n.set("archived", "1");
        return n;
      },
      { replace: true },
    );

  return (
    <Card className="overflow-hidden">
      <CardHeader
        title={scope === "paper" ? "Paper bots on this strategy" : "Bots on this strategy"}
        meta={bots ? live.length : undefined}
      />
      {query.isPending ? (
        <div className="grid gap-3 px-[18px] pb-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-10" />
          ))}
        </div>
      ) : !bots ? (
        <CardBody className="pt-0">
          <QueryError what="the bots" onRetry={() => void query.refetch()} retrying={query.isFetching} />
        </CardBody>
      ) : shown.length === 0 && archived.length === 0 ? (
        <EmptyState
          compact
          icon={BotIcon}
          title="No bots yet"
          description="Nothing runs this strategy yet."
          action={
            <Button size="sm" asChild>
              <Link to={createBotHref(strategyId, scope)}>Create bot</Link>
            </Button>
          }
        />
      ) : (
        <>
          {shown.length === 0 && (
            <div className="px-[18px] pb-3 text-[13px] text-muted-foreground">No active bots — only archived ones.</div>
          )}
          <ul className="border-t border-line">
            {shown.map((b) => (
              <li key={b.id} className={cn("border-b border-row-line last:border-0", b.archived && "opacity-55")}>
                <Link
                  to={`/bots/${b.id}`}
                  className="flex items-center gap-3 px-[18px] py-2.5 transition-colors outline-none hover:bg-hover focus-visible:bg-hover"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-[13px] font-medium">{b.name}</span>
                      {b.mode === "paper" && <PaperBadge size="sm" />}
                      {b.archived ? <ArchivedBadge /> : <BotStatusPill status={b.status} />}
                    </div>
                    <div className="mt-0.5 truncate text-[12px] text-muted-foreground">
                      {accountName(b.accountId)} · <Money value={b.metrics.equity} /> equity
                      {b.strategyVersion !== version && (
                        <Hint content={`Runs v${b.strategyVersion}; the current version is v${version}`}>
                          <span className="font-mono"> · v{b.strategyVersion}</span>
                        </Hint>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-col items-end leading-tight">
                    <Pnl value={b.metrics.totalPnl} className="text-[13px] font-medium" />
                    <span className={cn("tnum text-[12px]", signClass(b.metrics.roi))}>
                      {formatPct(b.metrics.roi, { sign: true })}
                    </span>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
      {archived.length > 0 && (
        <div className="border-t border-line px-[18px] py-2">
          <Button variant="ghost" size="sm" className="-ml-2" onClick={toggleArchived}>
            {showArchived ? "Hide archived" : `Show archived (${archived.length})`}
          </Button>
        </div>
      )}
    </Card>
  );
}

function StrategySkeleton() {
  return (
    <div className="grid gap-4" aria-busy="true" aria-label="Loading strategy">
      <div className="flex items-center gap-3">
        <Skeleton className="h-7 w-64" />
        <Skeleton className="ml-auto h-8 w-52" />
      </div>
      <Skeleton className="h-[92px] rounded-xl" />
      <div className="grid grid-cols-[minmax(0,1fr)_360px] gap-4">
        <Skeleton className="h-[420px] rounded-xl" />
        <Skeleton className="h-[260px] rounded-xl" />
      </div>
    </div>
  );
}
