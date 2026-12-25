import { formatMoney, formatPct, formatPrice, pctSignClass, signClass, type DecLike } from "@/lib/format";
import { cn } from "@/lib/utils";

/** Plain money in text ink. */
export function Money({ value, className }: { value: DecLike; className?: string }) {
  return <span className={cn("tnum", className)}>{formatMoney(value)}</span>;
}

/** Signed money coloured by sign: `+$18.40`, `−$2.10`, `$0.00`. */
export function Pnl({ value, className }: { value: DecLike; className?: string }) {
  return <span className={cn("tnum", signClass(value), className)}>{formatMoney(value, { sign: true })}</span>;
}

/** Signed percent coloured by sign; value is a fraction. */
export function Pct({ value, className, digits }: { value: DecLike; className?: string; digits?: number }) {
  return (
    <span className={cn("tnum", pctSignClass(value, digits), className)}>
      {formatPct(value, { sign: true, digits })}
    </span>
  );
}

/** `+$84.19 (+4.2%)` on one line, or stacked. */
export function PnlPct({
  pnl,
  roi,
  stacked = false,
  className,
}: {
  pnl: DecLike;
  roi: DecLike;
  stacked?: boolean;
  className?: string;
}) {
  if (stacked) {
    return (
      <span className={cn("inline-flex flex-col items-end leading-tight", className)}>
        <Pnl value={pnl} />
        <Pct value={roi} className="text-[12px]" />
      </span>
    );
  }
  return (
    <span className={cn("tnum whitespace-nowrap", signClass(pnl), className)}>
      {formatMoney(pnl, { sign: true })} ({formatPct(roi, { sign: true })})
    </span>
  );
}

export function Price({ value, className }: { value: DecLike; className?: string }) {
  return <span className={cn("tnum", className)}>{formatPrice(value)}</span>;
}

/** Placeholder for missing values. */
export function Dash() {
  return <span className="text-faint">—</span>;
}
