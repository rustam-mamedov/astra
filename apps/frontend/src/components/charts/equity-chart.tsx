import { useId, useMemo, useState } from "react";
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceDot,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipContentProps,
} from "recharts";
import type { NameType, ValueType } from "recharts/types/component/DefaultTooltipContent";
import { format } from "date-fns";
import { subDec, type Dec, type Period } from "@astra/shared";
import { Pnl } from "@/components/num";
import { formatAxisMoney } from "@/lib/chart";
import { formatMoney } from "@/lib/format";
import { cn } from "@/lib/utils";
import { timeAxis, valueAxis } from "./axis";
import { buildPlot, plotDomain, type ChartPoint, type PlotPoint } from "./equity-plot";

export type { ChartPoint } from "./equity-plot";

export type MarkerKind = "start" | "pause" | "stop" | "stop_loss" | "config" | "top_up" | "withdraw" | "error";

export interface ChartMarker {
  id: string;
  ts: number;
  kind: MarkerKind;
  /** First line, e.g. `xrp-momo-v1 stopped`. */
  label: string;
  /** Emphasised suffix, e.g. `Stop-loss`. */
  detail?: string;
}

const MARKER_STYLE: Record<
  MarkerKind,
  { fill: string; stroke: string; glyph: "plus" | "minus" | "pause" | "stop" | "play" | "dot" }
> = {
  start: { fill: "var(--card)", stroke: "var(--gain)", glyph: "play" },
  pause: { fill: "var(--card)", stroke: "var(--warn)", glyph: "pause" },
  stop: { fill: "var(--card)", stroke: "var(--secondary-text)", glyph: "stop" },
  stop_loss: { fill: "var(--loss)", stroke: "var(--loss)", glyph: "stop" },
  error: { fill: "var(--loss)", stroke: "var(--loss)", glyph: "dot" },
  config: { fill: "var(--card)", stroke: "var(--config)", glyph: "dot" },
  top_up: { fill: "var(--card)", stroke: "var(--secondary-text)", glyph: "plus" },
  withdraw: { fill: "var(--card)", stroke: "var(--secondary-text)", glyph: "minus" },
};

/**
 * Equity curve (overview total, bot page). With capital on the points, a dashed step line marks the zero-PnL
 * baseline (net deposits; it steps on top-ups / withdrawals) and the area between the curve and the baseline
 * is tinted gain above / loss below it; two series → a legend under the plot, with the current capital in it (a label
 * on the line would sit on the curve or on a capital step). Without capital it is a single series: no legend, the card
 * title names it.
 * Crosshair tooltip on hover; event markers sit on the axis floor with their own hover tooltip.
 */
export function EquityChart({
  data,
  markers = [],
  period,
  height = 260,
  valueFormatter = formatMoney,
  className,
  emptyLabel = "No data for this period",
}: {
  data: ChartPoint[];
  markers?: ChartMarker[];
  period: Period;
  height?: number;
  valueFormatter?: (v: Dec) => string;
  className?: string;
  emptyLabel?: string;
}) {
  const gid = useId().replace(/:/g, "");
  const [hover, setHover] = useState<ChartMarker | null>(null);

  const { plot, x, y, hasCapital, last, visibleMarkers } = useMemo(() => {
    const plot = buildPlot(data);
    const last = plot[plot.length - 1];
    return {
      plot,
      x: timeAxis(plot[0]?.ts ?? 0, last?.ts ?? 0),
      y: valueAxis(...plotDomain(plot)),
      hasCapital: last?.cap !== undefined,
      last,
      visibleMarkers:
        data.length > 0 ? markers.filter((m) => m.ts >= data[0]!.ts && m.ts <= data[data.length - 1]!.ts) : [],
    };
  }, [data, markers]);

  if (data.length < 2) {
    return (
      <div
        className={cn("flex items-center justify-center text-[13px] text-muted-foreground", className)}
        style={{ height }}
      >
        {emptyLabel}
      </div>
    );
  }

  const yMin = y.domain[0];

  return (
    <div className={className}>
      <div className="relative" style={{ height }}>
        <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 1, height: 1 }}>
          <ComposedChart data={plot} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
            <defs>
              <linearGradient id={`eq-${gid}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--info)" stopOpacity={0.16} />
                <stop offset="100%" stopColor="var(--info)" stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid vertical={false} stroke="var(--grid)" />
            <XAxis
              dataKey="ts"
              type="number"
              scale="time"
              domain={["dataMin", "dataMax"]}
              ticks={x.ticks}
              tickFormatter={x.label}
              tick={{ fill: "var(--muted-foreground)", fontSize: 12 }}
              tickLine={false}
              axisLine={false}
              minTickGap={48}
              tickMargin={10}
            />
            <YAxis
              domain={y.domain}
              ticks={y.ticks}
              interval={0}
              tickFormatter={(v: number) => formatAxisMoney(v, y.step)}
              tick={{ fill: "var(--muted-foreground)", fontSize: 12 }}
              tickLine={false}
              axisLine={false}
              width={56}
            />
            <Tooltip
              cursor={{ stroke: "var(--line-strong)", strokeWidth: 1 }}
              isAnimationActive={false}
              content={(p: TooltipContentProps<ValueType, NameType>) => (
                <PointTooltip {...p} valueFormatter={valueFormatter} withSeconds={period === "1h"} />
              )}
            />
            {hasCapital ? (
              <>
                <Area
                  type="linear"
                  dataKey="gain"
                  stroke="none"
                  fill="var(--gain)"
                  fillOpacity={0.14}
                  isAnimationActive={false}
                  activeDot={false}
                />
                <Area
                  type="linear"
                  dataKey="loss"
                  stroke="none"
                  fill="var(--loss)"
                  fillOpacity={0.14}
                  isAnimationActive={false}
                  activeDot={false}
                />
                <Line
                  type="linear"
                  dataKey="cap"
                  stroke="var(--secondary-text)"
                  strokeWidth={1.5}
                  strokeDasharray="4 3"
                  dot={false}
                  isAnimationActive={false}
                  activeDot={{ r: 3, fill: "var(--secondary-text)", stroke: "var(--card)", strokeWidth: 2 }}
                />
                <Line
                  type="linear"
                  dataKey="y"
                  stroke="var(--info)"
                  strokeWidth={2}
                  dot={false}
                  isAnimationActive={false}
                  activeDot={{ r: 4, fill: "var(--info)", stroke: "var(--card)", strokeWidth: 2 }}
                />
              </>
            ) : (
              <Area
                type="linear"
                dataKey="y"
                stroke="var(--info)"
                strokeWidth={2}
                fill={`url(#eq-${gid})`}
                isAnimationActive={false}
                activeDot={{ r: 4, fill: "var(--info)", stroke: "var(--card)", strokeWidth: 2 }}
              />
            )}
            {hover && (
              <ReferenceLine x={hover.ts} stroke="var(--line-strong)" strokeDasharray="3 3" ifOverflow="extendDomain" />
            )}
            {visibleMarkers.map((m) => (
              <ReferenceDot
                key={m.id}
                x={m.ts}
                y={yMin}
                r={7}
                ifOverflow="visible"
                shape={(props) => (
                  <MarkerGlyph
                    cx={Number(props.cx)}
                    cy={Number(props.cy)}
                    kind={m.kind}
                    onEnter={() => setHover(m)}
                    onLeave={() => setHover((h) => (h?.id === m.id ? null : h))}
                  />
                )}
              />
            ))}
          </ComposedChart>
        </ResponsiveContainer>
        {hover && (
          <div className="pointer-events-none absolute top-2 left-1/2 z-10 -translate-x-1/2 rounded-md border border-line-strong bg-tip px-2.5 py-1.5 text-[12px] shadow-lg">
            <div className="text-muted-foreground">{format(hover.ts, "MMM d, HH:mm")}</div>
            <div className="font-medium">
              {hover.label}
              {hover.detail && (
                <>
                  {" · "}
                  <span className={hover.kind === "stop_loss" || hover.kind === "error" ? "text-risk" : "text-text-2"}>
                    {hover.detail}
                  </span>
                </>
              )}
            </div>
          </div>
        )}
      </div>
      {last?.src.capital !== undefined && <Legend capital={valueFormatter(last.src.capital)} />}
    </div>
  );
}

/** Equity vs the capital baseline; the tints read as above / below what was put in. */
function Legend({ capital }: { capital: string }) {
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 pl-14 text-[12px] text-muted-foreground">
      <span className="inline-flex items-center gap-1.5">
        <svg width="16" height="8" aria-hidden>
          <path d="M0 4h16" stroke="var(--info)" strokeWidth={2} />
        </svg>
        Equity
      </span>
      <span className="inline-flex items-center gap-1.5">
        <svg width="16" height="8" aria-hidden>
          <path d="M0 4h16" stroke="var(--secondary-text)" strokeWidth={1.5} strokeDasharray="4 3" />
        </svg>
        Capital (net deposits) <span className="tnum text-text-2">{capital}</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="size-2.5 rounded-[3px] bg-gain/25" aria-hidden />
        Above capital
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="size-2.5 rounded-[3px] bg-loss/25" aria-hidden />
        Below capital
      </span>
    </div>
  );
}

function PointTooltip({
  active,
  payload,
  valueFormatter,
  withSeconds,
}: TooltipContentProps<ValueType, NameType> & { valueFormatter: (v: Dec) => string; withSeconds: boolean }) {
  if (!active || !payload?.length) return null;
  const src = (payload[0]?.payload as PlotPoint | undefined)?.src;
  if (!src) return null;
  const when = format(src.ts, withSeconds ? "MMM d, HH:mm:ss" : "MMM d, HH:mm");
  if (src.capital === undefined) {
    return (
      <div className="rounded-md border border-line-strong bg-tip px-2.5 py-1.5 text-[12px] shadow-lg">
        <div className="text-muted-foreground">{when}</div>
        <div className="tnum font-medium">{valueFormatter(src.value)}</div>
      </div>
    );
  }
  return (
    <div className="rounded-md border border-line-strong bg-tip px-2.5 py-1.5 text-[12px] shadow-lg">
      <div className="mb-1 text-muted-foreground">{when}</div>
      <dl className="grid grid-cols-[auto_auto] gap-x-4 gap-y-0.5">
        <dt className="text-muted-foreground">Equity</dt>
        <dd className="tnum text-right font-medium">{valueFormatter(src.value)}</dd>
        <dt className="text-muted-foreground">Capital</dt>
        <dd className="tnum text-right">{valueFormatter(src.capital)}</dd>
        <dt className="text-muted-foreground">PnL</dt>
        <dd className="text-right font-medium">
          <Pnl value={subDec(src.value, src.capital)} />
        </dd>
      </dl>
    </div>
  );
}

function MarkerGlyph({
  cx,
  cy,
  kind,
  onEnter,
  onLeave,
}: {
  cx: number;
  cy: number;
  kind: MarkerKind;
  onEnter: () => void;
  onLeave: () => void;
}) {
  const s = MARKER_STYLE[kind];
  const filled = s.fill !== "var(--card)";
  const ink = filled ? "var(--card)" : s.stroke;
  return (
    <g onMouseEnter={onEnter} onMouseLeave={onLeave} style={{ cursor: "default" }}>
      {/* Hit target larger than the mark. */}
      <circle cx={cx} cy={cy} r={12} fill="transparent" />
      <circle cx={cx} cy={cy} r={6} fill={s.fill} stroke={s.stroke} strokeWidth={1.5} />
      {s.glyph === "plus" && <path d={`M${cx - 2.5} ${cy}h5M${cx} ${cy - 2.5}v5`} stroke={ink} strokeWidth={1.4} />}
      {s.glyph === "minus" && <path d={`M${cx - 2.5} ${cy}h5`} stroke={ink} strokeWidth={1.4} />}
      {s.glyph === "pause" && (
        <path d={`M${cx - 1.4} ${cy - 2.5}v5M${cx + 1.4} ${cy - 2.5}v5`} stroke={ink} strokeWidth={1.3} />
      )}
      {s.glyph === "stop" && <rect x={cx - 2} y={cy - 2} width={4} height={4} fill={ink} />}
      {s.glyph === "play" && (
        <path d={`M${cx - 1.5} ${cy - 2.5}L${cx + 2.5} ${cy}L${cx - 1.5} ${cy + 2.5}Z`} fill={ink} />
      )}
      {s.glyph === "dot" && <circle cx={cx} cy={cy} r={1.8} fill={ink} />}
    </g>
  );
}
