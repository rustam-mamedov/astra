import { cmpDec, isStopLossBreached, stopLossThreshold, subDec, type Bot, type BotRisk } from "@astra/shared";
import { ArrowRight } from "lucide-react";
import { Card } from "@/components/card";
import { formatMoney } from "@/lib/format";
import { validStopLoss } from "@/lib/risk-form";
import { cn } from "@/lib/utils";
import { InfoRow } from "./field";

/** What the limit being edited means for the bot right now. */
export function StopLossPreview({ bot, risk }: { bot: Bot; risk: BotRisk }) {
  const sl = risk.stopLoss;
  const valid = validStopLoss(sl);
  // Evaluate the trimmed value — the form keeps the raw text.
  const edited = {
    metrics: bot.metrics,
    risk: { ...risk, stopLoss: sl && { ...sl, value: sl.value.trim() } },
  };
  const current = stopLossThreshold(bot);
  // `null`: no stop-loss; `undefined`: the value doesn't parse yet.
  const next = valid ? stopLossThreshold(edited) : undefined;
  const breached = valid ? isStopLossBreached(edited) : false;
  const changed =
    next !== undefined && (next === null || current === null ? next !== current : cmpDec(next, current) !== 0);
  const money = (v: string | null) => (v === null ? "Off" : formatMoney(v));

  return (
    <Card className="px-[18px] py-3.5">
      <div className="text-[13px] font-medium">Stop-loss check</div>
      <dl className="mt-3 grid gap-2 text-[12.5px]">
        <InfoRow label="Total PnL now">
          <span className="tnum">{formatMoney(bot.metrics.totalPnl, { sign: true })}</span>
        </InfoRow>
        <InfoRow label="Trigger">
          <span className="tnum inline-flex items-center gap-1.5">
            {changed && (
              <>
                <span className="text-muted-foreground line-through">{money(current)}</span>
                <ArrowRight className="size-3 text-muted-foreground" />
              </>
            )}
            <span className={cn(breached && "text-loss-text")}>{next !== undefined ? money(next) : "—"}</span>
          </span>
        </InfoRow>
        <InfoRow label="Headroom">
          <span className={cn("tnum", breached && "text-loss-text")}>
            {next === undefined
              ? "—"
              : next === null
                ? "No limit"
                : breached
                  ? "Breached"
                  : formatMoney(subDec(bot.metrics.totalPnl, next))}
          </span>
        </InfoRow>
      </dl>
      {breached && (
        <p className="mt-3 text-[12px] leading-relaxed text-loss-text">
          With this limit the stop-loss is already met — the bot can't be started or resumed until the limit is raised.
        </p>
      )}
    </Card>
  );
}
