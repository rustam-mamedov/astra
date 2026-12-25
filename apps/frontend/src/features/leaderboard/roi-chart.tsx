import { cmpDec, type Dec, type RoiPoint } from "@astra/shared";
import { format } from "date-fns";
import { useMemo, useState } from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipContentProps,
} from "recharts";
import type { NameType, ValueType } from "recharts/types/component/DefaultTooltipContent";
import { timeAxis, valueAxis } from "@/components/charts/axis";
import { decimalsOf, formatChartPct, toChartNumber } from "@/lib/chart";
import { formatPct } from "@/lib/format";
import { cn } from "@/lib/utils";

export interface Series {
  /** Stable colour slot; also the recharts data key (`s{slot}`). */
  slot: number;
  name: string;
  color: string;
  points: RoiPoint[];
}

type ChartRow = { ts: number } & Record<string, number | Dec>;

const MARGIN = { top: 10, right: 172, bottom: 0, left: 0 };
const X_AXIS_H = 28;
const LABEL_GAP = 17;

/**
 * Overlaid ROI curves: one 2px line per bot, one y-axis (ROI %), recessive grid,
 * crosshair tooltip listing every series sorted by value, legend + direct end labels.
 */
export function RoiChart({ series, height = 320 }: { series: Series[]; height?: number }) {
  const [focus, setFocus] = useState<number | null>(null);

  const { rows, lo, hi, ticks, digits, last } = useMemo(() => {
    // `s{slot}` is the plotted number, `d{slot}` the exact ratio for the tooltip.
    const byTs = new Map<number, ChartRow>();
    let min = 0;
    let max = 0;
    const last = new Map<number, Dec>();
    for (const s of series) {
      for (const p of s.points) {
        const ts = new Date(p.ts).getTime();
        const row = byTs.get(ts) ?? { ts };
        const y = toChartNumber(p.roi);
        row[`s${s.slot}`] = y;
        row[`d${s.slot}`] = p.roi;
        byTs.set(ts, row);
        min = Math.min(min, y);
        max = Math.max(max, y);
      }
      const end = s.points[s.points.length - 1];
      if (end) last.set(s.slot, end.roi);
    }
    const rows = [...byTs.values()].sort((a, b) => a.ts - b.ts);
    if (max - min < 0.002) {
      max += 0.01;
      min -= 0.01;
    }
    const { domain, ticks, step } = valueAxis(min, max);
    return { rows, lo: domain[0], hi: domain[1], ticks, digits: decimalsOf(step * 100), last };
  }, [series]);

  const plotH = height - MARGIN.top - MARGIN.bottom - X_AXIS_H;
  const labels = useMemo(() => {
    const items = series
      .filter((s) => last.has(s.slot))
      .map((s) => {
        const v = last.get(s.slot)!;
        return { s, v, y: MARGIN.top + ((hi - toChartNumber(v)) / (hi - lo || 1)) * plotH };
      })
      .sort((a, b) => a.y - b.y);
    // Push apart so end labels never overlap, then pull back inside the plot.
    for (let i = 1; i < items.length; i++) {
      items[i]!.y = Math.max(items[i]!.y, items[i - 1]!.y + LABEL_GAP);
    }
    const bottom = MARGIN.top + plotH;
    for (let i = items.length - 1; i >= 0; i--) {
      const limit = i === items.length - 1 ? bottom : items[i + 1]!.y - LABEL_GAP;
      items[i]!.y = Math.min(items[i]!.y, limit);
    }
    return items;
  }, [series, last, hi, lo, plotH]);

  const hasData = rows.length >= 2;
  const x = useMemo(() => timeAxis(rows[0]?.ts ?? 0, rows[rows.length - 1]?.ts ?? 0), [rows]);

  return (
    <div>
      <ul className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pb-3" aria-label="Legend">
        {series.map((s) => (
          <li
            key={s.slot}
            onMouseEnter={() => setFocus(s.slot)}
            onMouseLeave={() => setFocus(null)}
            className={cn(
              "flex items-center gap-2 text-[12.5px] text-text-2 transition-opacity",
              focus !== null && focus !== s.slot && "opacity-45",
            )}
          >
            <span aria-hidden className="h-[2px] w-3.5 rounded-full" style={{ background: s.color }} />
            <span className="max-w-48 truncate">{s.name}</span>
            {last.has(s.slot) && (
              <span className="tnum text-muted-foreground">{formatPct(last.get(s.slot)!, { sign: true })}</span>
            )}
          </li>
        ))}
      </ul>
      {!hasData ? (
        <div className="flex items-center justify-center text-[13px] text-muted-foreground" style={{ height }}>
          No ROI history for this period
        </div>
      ) : (
        <div className="relative" style={{ height }}>
          <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 1, height: 1 }}>
            <LineChart data={rows} margin={MARGIN}>
              <CartesianGrid vertical={false} stroke="var(--grid)" />
              <XAxis
                dataKey="ts"
                type="number"
                scale="time"
                domain={["dataMin", "dataMax"]}
                ticks={x.ticks}
                interval={0}
                tickFormatter={x.label}
                tick={{ fill: "var(--muted-foreground)", fontSize: 12 }}
                tickLine={false}
                axisLine={false}
                height={X_AXIS_H}
                tickMargin={10}
              />
              <YAxis
                domain={[lo, hi]}
                ticks={ticks}
                allowDataOverflow
                tickFormatter={(v: number) => formatChartPct(v, digits)}
                tick={{ fill: "var(--muted-foreground)", fontSize: 12 }}
                tickLine={false}
                axisLine={false}
                width={52}
              />
              <ReferenceLine y={0} stroke="var(--line-strong)" />
              <Tooltip
                cursor={{ stroke: "var(--line-strong)", strokeWidth: 1 }}
                isAnimationActive={false}
                content={(p: TooltipContentProps<ValueType, NameType>) => <SeriesTooltip {...p} series={series} />}
              />
              {series.map((s) => (
                <Line
                  key={s.slot}
                  type="linear"
                  dataKey={`s${s.slot}`}
                  name={s.name}
                  stroke={s.color}
                  strokeWidth={2}
                  strokeOpacity={focus === null || focus === s.slot ? 1 : 0.18}
                  dot={false}
                  connectNulls
                  isAnimationActive={false}
                  activeDot={{ r: 4, fill: s.color, stroke: "var(--card)", strokeWidth: 2 }}
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
          {/* Direct labels in the right gutter, aligned to each line's last value. */}
          <div className="pointer-events-none absolute inset-y-0 right-0" style={{ width: MARGIN.right - 12 }}>
            {labels.map(({ s, v, y }) => (
              <div
                key={s.slot}
                className={cn(
                  "absolute right-0 left-0 flex -translate-y-1/2 items-center gap-1.5 text-[12px] leading-none transition-opacity",
                  focus !== null && focus !== s.slot && "opacity-35",
                )}
                style={{ top: y }}
              >
                <span aria-hidden className="h-[2px] w-2 shrink-0 rounded-full" style={{ background: s.color }} />
                <span className="min-w-0 truncate text-text-2">{s.name}</span>
                <span className="tnum ml-auto text-foreground">{formatPct(v, { sign: true })}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function SeriesTooltip({
  active,
  payload,
  label,
  series,
}: TooltipContentProps<ValueType, NameType> & { series: Series[] }) {
  if (!active || !payload?.length) return null;
  const bySlot = new Map(series.map((s) => [`s${s.slot}`, s]));
  const items = payload
    .map((p) => {
      const s = bySlot.get(String(p.dataKey));
      const row = p.payload as ChartRow | undefined;
      return { s, v: s && row ? row[`d${s.slot}`] : undefined };
    })
    .filter((x): x is { s: Series; v: Dec } => x.s !== undefined && typeof x.v === "string")
    .sort((a, b) => cmpDec(b.v, a.v));
  return (
    <div className="min-w-48 rounded-md border border-line-strong bg-tip px-2.5 py-2 text-[12px] shadow-lg">
      <div className="mb-1.5 text-muted-foreground">{format(Number(label), "MMM d, HH:mm")}</div>
      <ul className="flex flex-col gap-1">
        {items.map(({ s, v }) => (
          <li key={s.slot} className="flex items-center gap-2">
            <span aria-hidden className="h-[2px] w-2.5 shrink-0 rounded-full" style={{ background: s.color }} />
            <span className="max-w-40 truncate text-text-2">{s.name}</span>
            <span className="tnum ml-auto pl-3 font-medium text-foreground">{formatPct(v, { sign: true })}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
