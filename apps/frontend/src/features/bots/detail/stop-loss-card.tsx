import { abs, fromDec, max, min, ONE, ratio as ratioOf, stopLossThreshold, type Bot } from "@astra/shared";
import { Card } from "@/components/card";
import { cssPercent } from "@/lib/chart";
import { formatMoney } from "@/lib/format";
import { cn } from "@/lib/utils";
import { zeroLabelFits } from "./lib";

const ACTION_LABEL = { pause: "Pause", stop_close: "Stop & close" } as const;

/** Distance of total PnL from the stop-loss trigger; a bot without one says so. */
export function StopLossCard({ bot }: { bot: Bot }) {
  const sl = bot.risk.stopLoss;
  const threshold = stopLossThreshold(bot);
  if (sl === null || threshold === null) return <StopLossOffCard bot={bot} />;
  const trigger = fromDec(threshold);
  const now = fromDec(bot.metrics.totalPnl);
  const headroom = now - trigger;
  const breached = headroom <= 0n;

  // Bar geometry in exact fractions of the [lo, hi] range (micro-units, 1e6 = 100%).
  const lo = min(trigger, now);
  const hi = max(0n, now);
  const range = hi - lo || 1n;
  const at = (v: bigint) => ratioOf(v - lo, range);
  const zero = at(0n);
  const nowPos = at(now);
  const trigPos = at(trigger);
  const triggerLabel = `${formatMoney(trigger)} trigger`;
  const nowLabel = `${formatMoney(now, { sign: true })} now`;
  const ratio = trigger < 0n ? min(ONE, ratioOf(headroom, -trigger)) : ONE;

  return (
    <Card className="px-[18px] py-3.5">
      <div className="flex items-baseline justify-between gap-2">
        <div className="text-[13px] font-medium">Stop-loss</div>
        <div className="truncate text-[12px] text-muted-foreground">
          {sl.type === "percent" ? `${sl.value}% of peak capital` : `${formatMoney(sl.value)} loss`} ·{" "}
          {ACTION_LABEL[sl.action]}
        </div>
      </div>

      <div className="mt-3 flex items-baseline gap-2">
        <span className={cn("tnum text-[22px] leading-7 font-medium tracking-[-0.01em]", breached && "text-loss-text")}>
          {breached ? "Breached" : formatMoney(headroom)}
        </span>
        <span className="text-[12px] text-muted-foreground">
          {breached ? `by ${formatMoney(-headroom)}` : "headroom before it triggers"}
        </span>
      </div>

      <div className="relative mt-4 h-1.5 rounded-full bg-track" aria-hidden>
        <div
          className={cn(
            "absolute inset-y-0 rounded-full",
            breached ? "bg-loss" : ratio < ONE / 4n ? "bg-warn" : now >= 0n ? "bg-gain" : "bg-warn",
          )}
          style={{ left: cssPercent(min(trigPos, nowPos)), width: cssPercent(abs(nowPos - trigPos)) }}
        />
        <span
          className="absolute -top-1 h-3.5 w-0.5 rounded-full bg-loss"
          style={{ left: `calc(${cssPercent(trigPos)} - 1px)` }}
        />
        <span className="absolute -top-1 h-3.5 w-px bg-line-strong" style={{ left: cssPercent(zero) }} />
        <span
          className="absolute -top-[3px] size-3 rounded-full border-2 border-card bg-foreground"
          style={{ left: `calc(${cssPercent(nowPos)} - 6px)` }}
        />
      </div>
      <div className="tnum relative mt-2 h-4 text-[11.5px] text-muted-foreground">
        <span className={cn("absolute", now < trigger ? "right-0" : "left-0", "text-loss-text")}>{triggerLabel}</span>
        {zeroLabelFits(zero, now < trigger ? [nowLabel, triggerLabel] : [triggerLabel, nowLabel]) && (
          <span className="absolute -translate-x-1/2" style={{ left: cssPercent(zero) }}>
            $0
          </span>
        )}
        <span className={cn("absolute", now < trigger ? "left-0" : "right-0", "text-text-2")}>{nowLabel}</span>
      </div>

      <p className="mt-3 text-[12px] leading-relaxed text-tertiary">
        {sl.type === "percent"
          ? `Triggers when total PnL ≤ −${sl.value}% × peak capital (${formatMoney(bot.metrics.peakCapital)}).`
          : `Triggers when total PnL ≤ ${formatMoney(-fromDec(sl.value))}.`}
      </p>
    </Card>
  );
}

function StopLossOffCard({ bot }: { bot: Bot }) {
  return (
    <Card className="px-[18px] py-3.5">
      <div className="flex items-baseline justify-between gap-2">
        <div className="text-[13px] font-medium">Stop-loss</div>
        <div className="truncate text-[12px] text-muted-foreground">Off</div>
      </div>
      <div className="mt-3 flex items-baseline gap-2">
        <span className="text-[22px] leading-7 font-medium tracking-[-0.01em] text-muted-foreground">No limit</span>
        <span className="text-[12px] text-muted-foreground">
          {formatMoney(bot.metrics.totalPnl, { sign: true })} total PnL now
        </span>
      </div>
      <p className="mt-3 text-[12px] leading-relaxed text-tertiary">
        The bot keeps trading through any loss, down to its whole budget. Turn a stop-loss on in Settings.
      </p>
    </Card>
  );
}
