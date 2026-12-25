import { abs, formatDec, fromDec, groupThousands, ratio, type Bot } from "@astra/shared";
import type { ReactNode } from "react";
import { Card } from "@/components/card";
import { Hint } from "@/components/hint";
import { Pct, Pnl } from "@/components/num";
import { Skeleton } from "@/components/ui/skeleton";
import { formatInt, formatMoney, formatPct, signClass } from "@/lib/format";
import { cn } from "@/lib/utils";

/** Metrics, live from the bot entity (real-time patched). */
export function KpiStrip({ bot }: { bot: Bot }) {
  const m = bot.metrics;
  // win rate × closed count, rounded to a whole number of positions
  const wins = groupThousands(formatDec(fromDec(m.winRate) * BigInt(m.closedPositionsCount), 6, { fixed: 0 }));
  const equity = fromDec(m.equity);
  const cashShare = equity > 0n ? ratio(fromDec(m.cash), equity) : 0n;
  const dd = -abs(fromDec(m.maxDrawdownUsd));
  const ddPct = -abs(fromDec(m.maxDrawdownPct));

  return (
    <Card className="grid grid-cols-8 overflow-hidden">
      <Cell
        label="Equity"
        tip="Equity = cash + positions value"
        value={formatMoney(m.equity)}
        sub={`Capital ${formatMoney(m.capital)}`}
      />
      <Cell
        label="Total PnL"
        tip="Total PnL = equity − capital. ROI = total PnL / peak capital"
        value={<Pnl value={m.totalPnl} />}
        sub={
          <>
            <Pct value={m.roi} /> ROI
          </>
        }
      />
      <Cell
        label="Realized"
        tip="From closed and resolved positions, after fees"
        value={<Pnl value={m.realizedPnl} />}
        sub={`${formatInt(m.closedPositionsCount)} closed`}
      />
      <Cell
        label="Unrealized"
        tip="Positions value − cost basis of open positions"
        value={<Pnl value={m.unrealizedPnl} />}
        sub={
          m.awaitingResolution > 0
            ? `${m.openPositions} open · ${m.awaitingResolution} awaiting`
            : `${m.openPositions} open`
        }
      />
      <Cell
        label="Cash"
        tip={`Free funds of the bot. Positions value ${formatMoney(m.positionsValue)}`}
        value={formatMoney(m.cash)}
        sub={`${formatPct(cashShare, { digits: 0 })} of equity`}
      />
      <Cell
        label="Max drawdown"
        tip="Largest fall of PnL from its previous peak; withdrawals don't count"
        value={<span className={signClass(dd)}>{formatMoney(dd)}</span>}
        sub={`${formatPct(ddPct)} at trough`}
      />
      <Cell
        label="Win rate"
        tip="Share of closed or resolved positions with positive realized PnL"
        value={m.closedPositionsCount > 0 ? formatPct(m.winRate, { digits: 0 }) : "—"}
        sub={`${wins} of ${formatInt(m.closedPositionsCount)} closed`}
      />
      <Cell
        label="Trades"
        tip={`Fills only. Avg PnL per closed position ${formatMoney(m.avgTradePnl, { sign: true })}`}
        value={formatInt(m.tradesCount)}
        sub={`Fees ${formatMoney(m.feesPaid)}`}
      />
    </Card>
  );
}

function Cell({ label, tip, value, sub }: { label: string; tip: ReactNode; value: ReactNode; sub: ReactNode }) {
  return (
    <div className="min-w-0 border-l border-line px-3.5 py-3 first:border-l-0">
      <Hint content={tip}>
        <span className="block w-fit max-w-full cursor-help truncate text-[12px] text-muted-foreground decoration-line-strong decoration-dotted underline-offset-4 hover:underline">
          {label}
        </span>
      </Hint>
      <div className="tnum mt-1 truncate text-[20px] leading-7 font-medium tracking-[-0.01em]">{value}</div>
      <div className="mt-0.5 truncate text-[12px] text-tertiary">{sub}</div>
    </div>
  );
}

export function KpiStripSkeleton() {
  return (
    <Card className="grid grid-cols-8 overflow-hidden">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className={cn("px-3.5 py-3", i > 0 && "border-l border-line")}>
          <Skeleton className="h-3 w-14" />
          <Skeleton className="mt-2.5 h-5 w-20" />
          <Skeleton className="mt-2 h-3 w-16" />
        </div>
      ))}
    </Card>
  );
}
