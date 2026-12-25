import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Card } from "./card";

/** Stat tile: label, hero number, supporting line. */
export function Kpi({
  label,
  value,
  sub,
  right,
  children,
  className,
  size = "lg",
}: {
  label: ReactNode;
  value?: ReactNode;
  sub?: ReactNode;
  right?: ReactNode;
  children?: ReactNode;
  className?: string;
  size?: "lg" | "md";
}) {
  return (
    <Card className={cn("flex flex-col px-[18px] py-4", className)}>
      <div className="flex items-baseline justify-between gap-2 text-[13px] text-muted-foreground">
        <span className="min-w-0">{label}</span>
        {right}
      </div>
      {value !== undefined && (
        <div
          className={cn(
            "tnum mt-2 font-semibold tracking-[-0.02em]",
            size === "lg" ? "text-[30px] leading-9" : "text-[22px] leading-7",
          )}
        >
          {value}
        </div>
      )}
      {sub !== undefined && <div className="mt-1.5 text-[13px] text-muted-foreground">{sub}</div>}
      {children}
    </Card>
  );
}

/** Label / value pair for dense stat grids (bot page header, account page). */
export function Stat({ label, value, className }: { label: ReactNode; value: ReactNode; className?: string }) {
  return (
    <div className={cn("min-w-0", className)}>
      <div className="truncate text-[12.5px] text-muted-foreground">{label}</div>
      <div className="tnum mt-0.5 truncate text-sm font-medium">{value}</div>
    </div>
  );
}
