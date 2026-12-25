import { Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import { and, eq, lt } from "drizzle-orm";
import { readHeartbeat } from "../../bus/heartbeat.js";
import { EventPublisher } from "../../bus/events.js";
import { newId } from "../../common/ids.js";
import { localDate } from "../../common/time.js";
import { downsampleEquity } from "../../db/downsample.js";
import { dropPartitionsBefore, ensurePartitions } from "../../db/partitions.js";
import * as p from "../../db/schema-partitioned.js";
import * as s from "../../db/schema.js";
import { ApiContext } from "../context.js";
import { toNotification } from "../read/mappers.js";
import { withJobLock } from "./job-lock.js";

const DAY_MS = 86_400_000;
export const ACTIVITY_RETENTION_DAYS = 90;
/** The api raises "Engine unavailable" when the heartbeat has been missing this long. */
export const ENGINE_DOWN_ALERT_MS = 30_000;
export const ENGINE_DOWN_DEDUPE_KEY = "engine_unavailable";

/**
 * Api background jobs (`@nestjs/schedule`):
 * - partition maintenance, hourly and at start, under a Redis job lock;
 * - equity downsampling a minute after start and then every 10 minutes under a Redis job lock, one run at a
 *   time per process;
 * - the "Engine unavailable" notification: the only event the api publishes itself (epoch `api`).
 */
@Injectable()
export class JobsService implements OnApplicationBootstrap, OnModuleDestroy {
  private engineMissingSince: number | undefined;
  private downsampling = false;
  private firstDownsample: NodeJS.Timeout | undefined;
  private alerted = false;
  private readonly apiEvents: EventPublisher;

  constructor(private readonly ctx: ApiContext) {
    this.apiEvents = new EventPublisher(ctx.redis, "api");
  }

  onApplicationBootstrap(): void {
    void this.maintainPartitions();
    // Frequent deploys would otherwise push the first run 10 minutes out every time.
    this.firstDownsample = setTimeout(() => void this.downsample(), 60_000);
    this.firstDownsample.unref();
  }

  onModuleDestroy(): void {
    clearTimeout(this.firstDownsample);
  }

  @Interval("partitions", 3_600_000)
  async maintainPartitions(): Promise<void> {
    try {
      await withJobLock(this.ctx.redis, "partitions", 10 * 60_000, async () => {
        const { db, config } = this.ctx;
        const now = Date.now();
        const created = await ensurePartitions(db, new Date(now));
        const droppedLogs = await dropPartitionsBefore(
          db,
          "bot_logs",
          new Date(now - config.LOG_RETENTION_DAYS * DAY_MS),
        );
        const droppedActivity = await dropPartitionsBefore(
          db,
          "activity",
          new Date(now - ACTIVITY_RETENTION_DAYS * DAY_MS),
        );
        const debug = await db
          .delete(p.botLogs)
          .where(
            and(
              eq(p.botLogs.level, "DEBUG"),
              lt(p.botLogs.ts, new Date(now - config.LOG_RETENTION_DEBUG_DAYS * DAY_MS)),
            ),
          );
        this.ctx.log.info(
          { created, droppedLogs, droppedActivity, debugDeleted: debug.count },
          "partition maintenance done",
        );
      });
    } catch (err) {
      this.ctx.log.error({ err }, "partition maintenance failed");
    }
  }

  @Interval("equity-downsample", 10 * 60_000)
  async downsample(): Promise<void> {
    // A run longer than the lock TTL must not overlap the next one in this process.
    if (this.downsampling) return;
    this.downsampling = true;
    try {
      await withJobLock(this.ctx.redis, "equity-downsample", 10 * 60_000, async () => {
        const r = await downsampleEquity(this.ctx.db);
        if (r.deleted1m + r.deleted15m > 0) this.ctx.log.info(r, "equity downsampling done");
      });
    } catch (err) {
      this.ctx.log.error({ err }, "equity downsampling failed");
    } finally {
      this.downsampling = false;
    }
  }

  @Interval("engine-watch", 10_000)
  async watchEngine(): Promise<void> {
    try {
      const hb = await readHeartbeat(this.ctx.redis);
      const now = Date.now();
      if (hb) {
        this.engineMissingSince = undefined;
        this.alerted = false;
        return;
      }
      this.engineMissingSince ??= now;
      if (this.alerted || now - this.engineMissingSince < ENGINE_DOWN_ALERT_MS) return;
      await this.raiseEngineAlert(new Date(now));
      // Only once it is stored: a failed insert is retried on the next tick.
      this.alerted = true;
    } catch (err) {
      this.ctx.log.warn({ err: String(err) }, "engine watch failed");
    }
  }

  private async raiseEngineAlert(now: Date): Promise<void> {
    this.ctx.log.error("engine heartbeat missing for 30 s");
    const [settings] = await this.ctx.db
      .select({ timezone: s.settings.timezone })
      .from(s.settings)
      .where(eq(s.settings.id, 1));
    const [row] = await this.ctx.db
      .insert(s.notifications)
      .values({
        id: newId(),
        ts: now,
        severity: "error",
        title: "Engine unavailable",
        message: "The trading engine is not responding. Bots are not trading until it is back.",
        dedupeKey: ENGINE_DOWN_DEDUPE_KEY,
        dayLocal: localDate(now, settings?.timezone ?? "UTC"),
      })
      .onConflictDoNothing()
      .returning();
    if (row) await this.apiEvents.publish("notifications", { type: "notification", notification: toNotification(row) });
  }
}
