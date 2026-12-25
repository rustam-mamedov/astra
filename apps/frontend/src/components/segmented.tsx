import { PERIOD_LABELS, type Period } from "@astra/shared";
import { useSearchParams } from "react-router";
import { cn } from "@/lib/utils";

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
}

/** Graphite segmented control: grey track, raised active segment. */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  size = "sm",
  className,
  disabled,
  "aria-label": ariaLabel,
}: {
  value: T;
  onChange: (value: T) => void;
  options: readonly SegmentedOption<T>[];
  size?: "sm" | "md";
  className?: string;
  disabled?: boolean;
  "aria-label"?: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={cn("inline-flex items-center gap-0.5 rounded-lg bg-track p-0.5", className)}
    >
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={disabled}
            onClick={() => onChange(o.value)}
            className={cn(
              "rounded-md px-2.5 font-medium text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50",
              size === "sm" ? "h-6 text-[12.5px]" : "h-7 text-[13px]",
              on && "bg-seg-on text-foreground shadow-xs",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Period switcher bound to a URL search param (so a link or a reload keeps the period).
 * `1h` is only offered on the bot page and in logs — pass `periods` to control it.
 */
export function usePeriodParam(defaultPeriod: Period = "7d", param = "period"): [Period, (p: Period) => void] {
  const [params, setParams] = useSearchParams();
  const raw = params.get(param);
  const period = (raw && raw in PERIOD_LABELS ? raw : defaultPeriod) as Period;
  const set = (p: Period) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (p === defaultPeriod) next.delete(param);
        else next.set(param, p);
        return next;
      },
      { replace: true },
    );
  return [period, set];
}

export const PERIODS_NO_1H: Period[] = ["24h", "7d", "30d", "all"];
export const PERIODS_ALL: Period[] = ["1h", "24h", "7d", "30d", "all"];

export function PeriodSwitcher({
  value,
  onChange,
  periods = PERIODS_NO_1H,
  className,
}: {
  value: Period;
  onChange: (p: Period) => void;
  periods?: Period[];
  className?: string;
}) {
  return (
    <Segmented
      aria-label="Period"
      value={value}
      onChange={onChange}
      options={periods.map((p) => ({ value: p, label: PERIOD_LABELS[p] }))}
      className={className}
    />
  );
}
