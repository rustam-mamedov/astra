import { abs, fromDec, max, ONE, ratio, type Bot } from "@astra/shared";
import { format } from "date-fns";
import { useMemo } from "react";
import { Card, CardHeader } from "@/components/card";
import { Hint } from "@/components/hint";
import { QueryError } from "@/components/query-error";
import { Skeleton } from "@/components/ui/skeleton";
import { useBotEquity } from "@/hooks/queries";
import { cssPercent } from "@/lib/chart";
import { formatMoney, signClass, signOf } from "@/lib/format";
import { cn } from "@/lib/utils";
import { dailyPnl } from "./lib";

const HEIGHT = 120;

/** Daily PnL bars for the last 14 days. Today is in progress, drawn hatched. */
export function DailyPnlCard({ bot }: { bot: Bot }) {
  const q = useBotEquity(bot.id, "30d");
  const days = useMemo(() => dailyPnl(q.data, bot.metrics.pnlToday, 14), [q.data, bot.metrics.pnlToday]);
  const up = days.filter((d) => signOf(d.pnl) > 0).length;
  const down = days.filter((d) => signOf(d.pnl) < 0).length;
  const today = days.find((d) => d.today);

  // Bar geometry as exact fractions (micro-units) of the [−maxNeg, maxPos] span.
  const pnls = days.map((d) => fromDec(d.pnl));
  const maxPos = pnls.reduce((m, v) => max(m, v), 0n);
  const maxNeg = pnls.reduce((m, v) => max(m, -v), 0n);
  const span = maxPos + maxNeg || 1n;
  const zeroTop = ratio(maxPos, span);

  return (
    <Card>
      <CardHeader
        title="Daily PnL"
        meta={days.length ? `${days.length} days · ${up} up, ${down} down` : undefined}
        right={
          today ? (
            <span className="inline-flex items-center gap-1.5 text-[12px] text-muted-foreground">
              <span
                className={cn("hatch size-2.5 rounded-[2px]", signOf(today.pnl, 6) < 0 ? "text-loss" : "text-gain")}
              />
              Today, in progress{" "}
              <span className={cn("tnum", signClass(today.pnl))}>{formatMoney(today.pnl, { sign: true })}</span>
            </span>
          ) : undefined
        }
      />
      <div className="px-[18px] pb-3">
        {q.isError ? (
          <QueryError what="daily PnL" onRetry={() => void q.refetch()} />
        ) : q.isLoading ? (
          <Skeleton className="w-full" style={{ height: HEIGHT }} />
        ) : days.length === 0 ? (
          <div
            className="flex items-center justify-center text-[13px] text-muted-foreground"
            style={{ height: HEIGHT }}
          >
            No trading days yet
          </div>
        ) : (
          <>
            <div className="relative" style={{ height: HEIGHT }} role="img" aria-label="Daily PnL, last 14 days">
              <div className="absolute inset-x-0 h-px bg-line-strong" style={{ top: cssPercent(zeroTop) }} />
              <div className="absolute inset-0 flex gap-[2px]">
                {days.map((d) => {
                  const v = fromDec(d.pnl);
                  const h = cssPercent(ratio(abs(v), span));
                  const pos = v >= 0n;
                  return (
                    <Hint
                      key={d.day}
                      content={
                        <span className="tnum">
                          {d.today ? "Today (in progress)" : format(d.day, "EEE, MMM d")} ·{" "}
                          {formatMoney(d.pnl, { sign: true })}
                        </span>
                      }
                    >
                      <div className="group relative h-full min-w-0 flex-1 cursor-default rounded-sm hover:bg-hover">
                        {signOf(d.pnl) !== 0 && (
                          <div
                            className={cn(
                              "absolute inset-x-[18%]",
                              pos ? "rounded-t-[4px]" : "rounded-b-[4px]",
                              d.today ? cn("hatch", pos ? "text-gain" : "text-loss") : pos ? "bg-gain" : "bg-loss",
                            )}
                            style={
                              pos
                                ? { bottom: cssPercent(ONE - zeroTop), height: `max(${h}, 2px)` }
                                : { top: cssPercent(zeroTop), height: `max(${h}, 2px)` }
                            }
                          />
                        )}
                      </div>
                    </Hint>
                  );
                })}
              </div>
            </div>
            <div className="mt-1.5 flex gap-[2px] text-[11px] text-tertiary">
              {days.map((d, i) => (
                <div key={d.day} className="tnum min-w-0 flex-1 truncate text-center">
                  {d.today ? "Today" : i % 3 === 0 ? format(d.day, "MMM d") : ""}
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </Card>
  );
}
