import { Controller, Get, Query } from "@nestjs/common";
import {
  GroupParamSchema,
  ROI_SERIES_MAX_IDS,
  type ActivityItem,
  type AggregatedEquityPoint,
  type BotMarker,
  type Page,
  type PeriodMetrics,
  type RoiPoint,
} from "@astra/shared";
import { z } from "zod";
import { csv, cursor, id, limit, period, scope } from "../http/query.js";
import { zod } from "../http/zod.pipe.js";
import { ReadService } from "../read/read.service.js";

// `scope`: the bots of one mode, `live` by default; strict, so an unknown param is a 400 rather than silently ignored.
export const PeriodQuery = z.object({ period, scope }).strict();
// `group`: `none` or a group id; absent = every group. Not on `PeriodQuery`: the leaderboard shares it and
// caches by period and scope only.
const group = GroupParamSchema.optional();
export const OverviewEquityQuery = PeriodQuery.extend({ group }).strict();
export const ActivityQuery = z.object({ limit: limit.optional(), cursor: cursor.optional(), scope, group }).strict();
export const MarkersQuery = z.object({ period, botIds: csv(id).optional(), scope }).strict();
export const RoiQuery = z.object({ ids: csv(id, ROI_SERIES_MAX_IDS), period, scope }).strict();

/** Leaderboard period metrics are recomputed at most every 30 s per period and scope. */
const PERIOD_METRICS_TTL_MS = 30_000;

@Controller("overview")
export class OverviewController {
  constructor(private readonly read: ReadService) {}

  @Get("equity")
  equity(@Query(zod(OverviewEquityQuery)) q: z.infer<typeof OverviewEquityQuery>): Promise<AggregatedEquityPoint[]> {
    return this.read.overviewEquity(q.period, q.scope, q.group);
  }

  @Get("activity")
  activity(@Query(zod(ActivityQuery)) q: z.infer<typeof ActivityQuery>): Promise<Page<ActivityItem>> {
    return this.read.activity(q);
  }

  @Get("markers")
  markers(@Query(zod(MarkersQuery)) q: z.infer<typeof MarkersQuery>): Promise<BotMarker[]> {
    return this.read.markers(q);
  }
}

@Controller("leaderboard")
export class LeaderboardController {
  /** Keyed by `${period}:${scope}`. */
  private readonly cache = new Map<string, { at: number; value: Promise<PeriodMetrics[]> }>();

  constructor(private readonly read: ReadService) {}

  @Get("period-metrics")
  periodMetrics(@Query(zod(PeriodQuery)) q: z.infer<typeof PeriodQuery>): Promise<PeriodMetrics[]> {
    const key = `${q.period}:${q.scope}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < PERIOD_METRICS_TTL_MS) return hit.value;
    const value = this.read.periodMetrics(q.period, q.scope);
    this.cache.set(key, { at: Date.now(), value });
    value.catch(() => this.cache.delete(key));
    return value;
  }

  @Get("roi-series")
  roiSeries(@Query(zod(RoiQuery)) q: z.infer<typeof RoiQuery>): Promise<Record<string, RoiPoint[]>> {
    return this.read.roiSeries(q.ids, q.period, q.scope);
  }
}
