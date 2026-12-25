import {
  fromDec,
  max,
  min,
  ONE,
  PERIOD_LABELS,
  ratio,
  type BotStatus,
  type Dec,
  type Period,
  type Scope,
} from "@astra/shared";
import { Card } from "@/components/card";
import { Kpi } from "@/components/kpi";
import { scopedLabel } from "@/components/scope-switch";
import { Dash, Pct, Pnl } from "@/components/num";
import { Skeleton } from "@/components/ui/skeleton";
import { GroupTitle } from "@/features/groups/title";
import { cssPercent } from "@/lib/chart";
import { formatMoney, formatUnallocated, isShort } from "@/lib/format";
import { cn } from "@/lib/utils";
import { safeRoi, type PortfolioSummary } from "./derive";

/** KPI cards: total equity, total PnL (today / period / all), running bots, real balance split. */
export function KpiRow({
  summary,
  period,
  periodPnl,
  periodLoading,
  scope = "live",
  balance = summary,
  group,
}: {
  summary: PortfolioSummary;
  period: Period;
  periodPnl: Dec | undefined;
  /** The series behind `periodPnl` is loading; without it a missing value reads "—". */
  periodLoading: boolean;
  /** Paper scope tags every KPI and says "Virtual cash". */
  scope?: Scope;
  /** The balance card is account-level: the summary of every bot of the scope, not the group's. */
  balance?: PortfolioSummary;
  /** Group view: the group's name after the titles of the bot-level cards. */
  group?: string;
}) {
  const s = summary;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,0.9fr)_minmax(0,1.1fr)] gap-4">
      <Kpi
        label={scopedLabel(<GroupTitle title="Total equity" group={group} />, scope)}
        value={formatMoney(s.equity)}
        sub={
          <span className="block truncate">
            Capital {formatMoney(s.capital)} · {s.bots.length} {s.bots.length === 1 ? "bot" : "bots"}
          </span>
        }
      />
      <PnlCard
        summary={s}
        period={period}
        periodPnl={periodPnl}
        periodLoading={periodLoading}
        scope={scope}
        group={group}
      />
      <RunningCard total={s.bots.length} byStatus={s.byStatus} scope={scope} group={group} />
      <BalanceCard summary={balance} scope={scope} />
    </div>
  );
}

function PnlCard({
  summary: s,
  period,
  periodPnl,
  periodLoading,
  scope,
  group,
}: {
  summary: PortfolioSummary;
  period: Period;
  periodPnl: Dec | undefined;
  periodLoading: boolean;
  scope: Scope;
  group: string | undefined;
}) {
  return (
    <Card className="flex min-w-0 flex-col px-[18px] py-4">
      <div className="min-w-0 text-[13px] text-muted-foreground">
        {scopedLabel(<GroupTitle title="Total PnL" group={group} />, scope)}
      </div>
      <div className="mt-2 grid grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,1fr)] items-end gap-3">
        <div className="flex min-w-0 flex-col gap-1.5">
          <Pnl
            value={s.pnlToday}
            className="text-[26px] leading-9 font-semibold tracking-[-0.02em] whitespace-nowrap"
          />
          <span className="text-[12.5px] whitespace-nowrap text-muted-foreground">
            Today <Pct value={safeRoi(s.pnlToday, s.peakCapital)} />
          </span>
        </div>
        {period !== "all" ? (
          <div className="flex min-w-0 flex-col gap-1.5">
            {periodPnl !== undefined ? (
              <Pnl value={periodPnl} className="text-base font-medium whitespace-nowrap" />
            ) : periodLoading ? (
              <Skeleton className="my-1 h-4 w-16" />
            ) : (
              <span className="text-base">
                <Dash />
              </span>
            )}
            <span className="text-[12.5px] whitespace-nowrap text-muted-foreground">
              {PERIOD_LABELS[period]} {periodPnl !== undefined && <Pct value={safeRoi(periodPnl, s.peakCapital)} />}
            </span>
          </div>
        ) : (
          <span />
        )}
        <div className="flex min-w-0 flex-col gap-1.5">
          <Pnl value={s.pnlAll} className="text-base font-medium whitespace-nowrap" />
          <span className="text-[12.5px] whitespace-nowrap text-muted-foreground">
            All <Pct value={safeRoi(s.pnlAll, s.peakCapital)} />
          </span>
        </div>
      </div>
    </Card>
  );
}

const BREAKDOWN: { status: BotStatus; label: string; dot: string }[] = [
  { status: "paused", label: "paused", dot: "rounded-full bg-warn" },
  { status: "error", label: "error", dot: "rounded-full bg-loss" },
  { status: "stopping", label: "stopping", dot: "rounded-full bg-secondary-text" },
  { status: "stopped", label: "stopped", dot: "rounded-[1.5px] bg-secondary-text" },
  { status: "idle", label: "idle", dot: "rounded-full shadow-[inset_0_0_0_1.5px_var(--secondary-text)]" },
];

function RunningCard({
  total,
  byStatus,
  scope,
  group,
}: {
  total: number;
  byStatus: Record<BotStatus, number>;
  scope: Scope;
  group: string | undefined;
}) {
  const parts = BREAKDOWN.filter((b) => byStatus[b.status] > 0);
  return (
    <Card className="flex min-w-0 flex-col px-[18px] py-4">
      <div className="min-w-0 text-[13px] text-muted-foreground">
        {scopedLabel(<GroupTitle title="Running bots" group={group} />, scope)}
      </div>
      <div className="tnum mt-2 text-[30px] leading-9 font-semibold tracking-[-0.02em]">
        {byStatus.running} <span className="text-lg font-normal tracking-normal text-muted-foreground">of {total}</span>
      </div>
      {parts.length > 0 && (
        <div className="mt-1.5 grid grid-cols-[repeat(2,max-content)] gap-x-3.5 gap-y-0.5 text-[12.5px] text-muted-foreground">
          {parts.map((p) => (
            <span key={p.status} className="flex items-center gap-1.5">
              <span className={cn("size-1.5", p.dot)} />
              <span className="tnum">{byStatus[p.status]}</span> {p.label}
            </span>
          ))}
        </div>
      )}
    </Card>
  );
}

function BalanceCard({ summary: s, scope }: { summary: PortfolioSummary; scope: Scope }) {
  const cash = fromDec(s.realCash);
  const share = cash > 0n ? min(ONE, max(0n, ratio(fromDec(s.allocated), cash))) : 0n;
  const over = isShort(s.unallocated);
  return (
    <Card className="flex min-w-0 flex-col px-[18px] py-4">
      <div className="flex justify-between gap-2 text-[13px] text-muted-foreground">
        <span>{scopedLabel(scope === "paper" ? "Virtual cash" : "Real balance", scope)}</span>
        <span>
          {s.accounts.length} {s.accounts.length === 1 ? "account" : "accounts"}
        </span>
      </div>
      <div className="tnum mt-2 text-[30px] leading-9 font-semibold tracking-[-0.02em]">{formatMoney(s.realCash)}</div>
      <div
        className="mt-2 flex h-1.5 gap-0.5"
        role="img"
        aria-label={`Allocated ${formatMoney(s.allocated)} of ${formatMoney(s.realCash)}`}
      >
        {share > 0n && (
          <span className={cn("rounded-[3px]", over ? "bg-warn" : "bg-info")} style={{ width: cssPercent(share) }} />
        )}
        {share < ONE && <span className="flex-1 rounded-[3px] bg-track" />}
      </div>
      <div className="mt-2 flex justify-between gap-2 text-[12.5px] whitespace-nowrap">
        <span className="flex flex-col">
          <span className="text-muted-foreground">Allocated</span>
          <span className="tnum">{formatMoney(s.allocated)}</span>
        </span>
        <span className="flex flex-col text-right">
          <span className="text-muted-foreground">Unallocated</span>
          <span className={cn("tnum", over && "text-warn")}>{formatUnallocated(s.unallocated)}</span>
        </span>
      </div>
    </Card>
  );
}

export function KpiRowSkeleton() {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,0.9fr)_minmax(0,1.1fr)] gap-4">
      {Array.from({ length: 4 }, (_, i) => (
        <Card key={i} className="flex flex-col gap-3 px-[18px] py-4">
          <Skeleton className="h-3.5 w-20" />
          <Skeleton className="h-8 w-32" />
          <Skeleton className="h-3.5 w-24" />
        </Card>
      ))}
    </div>
  );
}
