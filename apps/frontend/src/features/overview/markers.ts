import type { Bot, Period, Scope } from "@astra/shared";
import { useMemo } from "react";
import type { ChartMarker } from "@/components/charts/equity-chart";
import { useMarkers } from "@/hooks/queries";
import { eventMarker } from "@/lib/markers";

/*
 * Markers for the aggregated equity chart: structured bot events from the markers endpoint
 * for the period, limited to the non-archived bots on the chart. Real-time sync invalidates the markers
 * query on lifecycle / budget activity, so events that happen while the page is open show up too.
 */
export function useChartMarkers(bots: Bot[], period: Period, scope: Scope): ChartMarker[] {
  const { data } = useMarkers(period, scope);
  return useMemo(() => {
    const names = new Map(bots.map((b) => [b.id, b.name]));
    const out = new Map<string, ChartMarker>();
    for (const m of data ?? []) {
      const name = names.get(m.botId);
      if (name === undefined) continue;
      const marker = eventMarker(m, name);
      if (marker && !out.has(marker.id)) out.set(marker.id, marker);
    }
    return [...out.values()].sort((a, b) => a.ts - b.ts);
  }, [bots, data]);
}
