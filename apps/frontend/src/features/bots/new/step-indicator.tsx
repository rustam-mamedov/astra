import { Check } from "lucide-react";
import { Fragment } from "react";
import { cn } from "@/lib/utils";
import { STEPS } from "./schema";

/** Numbered steps; completed ones show a check. Steps up to `maxReached` are clickable. */
export function StepIndicator({
  current,
  maxReached,
  errorSteps,
  onGo,
}: {
  current: number;
  maxReached: number;
  /** Steps that currently hold validation errors. */
  errorSteps?: ReadonlySet<number>;
  onGo: (index: number) => void;
}) {
  return (
    <ol className="flex items-center gap-2" aria-label="Steps">
      {STEPS.map((s, i) => {
        const active = i === current;
        const done = i < maxReached && !active;
        const reachable = i <= maxReached && !active;
        const hasError = errorSteps?.has(i) && !active;
        return (
          <Fragment key={s.id}>
            {i > 0 && (
              <li aria-hidden className={cn("h-px w-6 shrink-0", i <= maxReached ? "bg-line-strong" : "bg-line")} />
            )}
            <li>
              <button
                type="button"
                disabled={!reachable}
                aria-current={active ? "step" : undefined}
                onClick={() => onGo(i)}
                className={cn(
                  "flex h-7 items-center gap-2 rounded-md px-1.5 text-[13px] whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                  active ? "font-medium text-foreground" : "text-muted-foreground",
                  reachable && "hover:bg-hover hover:text-foreground",
                  !reachable && !active && "cursor-default",
                )}
              >
                <span
                  className={cn(
                    "tnum flex size-5 shrink-0 items-center justify-center rounded-full border text-[11.5px] font-medium",
                    active && "border-foreground bg-foreground text-background",
                    !active && hasError && "border-loss text-loss-text",
                    !active && !hasError && done && "border-line-strong bg-hover text-foreground",
                    !active && !hasError && !done && "border-line",
                  )}
                >
                  {done && !hasError ? <Check className="size-3" strokeWidth={2.5} /> : i + 1}
                </span>
                {s.label}
              </button>
            </li>
          </Fragment>
        );
      })}
    </ol>
  );
}
