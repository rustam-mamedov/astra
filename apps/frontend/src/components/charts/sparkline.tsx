import { cmpDec, type Dec } from "@astra/shared";
import { useMemo } from "react";
import { toChartNumber } from "@/lib/chart";
import { cn } from "@/lib/utils";

/**
 * Word-sized trend glyph for table rows. Plain SVG (dozens per page); colour follows the exact sign of
 * last − first (`Dec`), the value itself is always printed next to it.
 */
export function Sparkline({
  values,
  width = 64,
  height = 22,
  className,
}: {
  values: Dec[];
  width?: number;
  height?: number;
  className?: string;
}) {
  const { d, tone } = useMemo(() => {
    if (values.length < 2) return { d: "", tone: "flat" as const };
    const tone = ({ 1: "up", 0: "flat", [-1]: "down" } as const)[cmpDec(values[values.length - 1]!, values[0]!)];
    const nums = values.map(toChartNumber);
    const min = Math.min(...nums);
    const max = Math.max(...nums);
    const span = max - min || 1;
    const pad = 2;
    const step = (width - pad * 2) / (nums.length - 1);
    const pts = nums.map((v, i) => {
      const x = pad + i * step;
      const y = max === min ? height / 2 : pad + (1 - (v - min) / span) * (height - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    return { d: `M${pts.join("L")}`, tone };
  }, [values, width, height]);

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden
      className={cn(
        "inline-block shrink-0 overflow-visible",
        tone === "up" ? "text-gain" : tone === "down" ? "text-loss" : "text-muted-foreground",
        className,
      )}
    >
      {d && (
        <path d={d} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
      )}
    </svg>
  );
}
