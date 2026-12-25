import { defaultParams, type StrategySummary } from "@astra/shared";
import { Check, Layers } from "lucide-react";
import { useWatch, type UseFormReturn } from "react-hook-form";
import { Link } from "react-router";
import { EmptyState } from "@/components/empty-state";
import { Pct } from "@/components/num";
import { cn } from "@/lib/utils";
import { autoMarkets, type WizardContext, type WizardValues } from "./schema";
import { plainExcerpt, selectionLabel } from "./util";

/** Step 1: strategy cards with name, version and description. */
export function StrategyStep({
  form,
  strategies,
  onChange,
}: {
  form: UseFormReturn<WizardValues, WizardContext>;
  strategies: StrategySummary[];
  /** Called after the strategy changed (markets and params were reset). */
  onChange?: () => void;
}) {
  const selected = useWatch({ control: form.control, name: "strategyId" });
  const error = form.formState.errors.strategyId?.message;

  const choose = (s: StrategySummary) => {
    if (s.strategy.id === selected) return;
    form.setValue("strategyId", s.strategy.id, { shouldDirty: true, shouldValidate: true });
    // Markets and params belong to the strategy — start from its defaults.
    form.setValue("marketIds", autoMarkets(s.strategy), { shouldDirty: true });
    form.setValue("params", defaultParams(s.strategy.params), { shouldDirty: true });
    form.clearErrors(["marketIds", "params"]);
    onChange?.();
  };

  if (strategies.length === 0) {
    return (
      <EmptyState
        compact
        icon={Layers}
        title="No strategies yet"
        description="Strategies are added in code. Once one is deployed it shows up here."
      />
    );
  }

  return (
    <div className="grid gap-3">
      <div role="radiogroup" aria-label="Strategy" className="grid grid-cols-2 gap-3 xl:grid-cols-3">
        {strategies.map((s) => {
          const on = s.strategy.id === selected;
          return (
            <button
              key={s.strategy.id}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => choose(s)}
              className={cn(
                "group relative flex min-h-40 flex-col rounded-[10px] border p-4 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                on ? "border-line-strong bg-hover" : "border-line bg-card hover:bg-hover",
              )}
            >
              <div className="flex items-start gap-2 pr-6">
                <span className="text-[13.5px] font-semibold">{s.strategy.name}</span>
                <span className="mt-px rounded-md border border-line px-1.5 text-[11.5px] leading-[18px] text-muted-foreground">
                  v{s.strategy.version}
                </span>
              </div>
              <span
                className={cn(
                  "absolute top-4 right-4 flex size-4 items-center justify-center rounded-full border",
                  on ? "border-foreground bg-foreground text-background" : "border-line-strong",
                )}
              >
                {on && <Check className="size-3" strokeWidth={2.5} />}
              </span>
              <p className="mt-2 line-clamp-3 text-[12.5px] leading-relaxed text-muted-foreground">
                {plainExcerpt(s.strategy.description)}
              </p>
              <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 pt-3 text-[12px] text-muted-foreground">
                <span>{selectionLabel(s.strategy.marketSelection)}</span>
                <span>{s.strategy.params.length} params</span>
                <span>
                  {s.activeBots}/{s.totalBots} bots active
                </span>
                {s.totalBots > 0 && (
                  <span>
                    ROI <Pct value={s.roi} />
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </div>
      {error && (
        <p role="alert" className="text-[12.5px] text-loss-text">
          {error}
        </p>
      )}
      {selected && (
        <p className="text-[12.5px] text-muted-foreground">
          The bot stays on this strategy and version after creation.{" "}
          <Link
            to={`/strategies/${selected}`}
            className="text-text-2 underline underline-offset-4 hover:text-foreground"
          >
            Read the strategy description
          </Link>
        </p>
      )}
    </div>
  );
}
