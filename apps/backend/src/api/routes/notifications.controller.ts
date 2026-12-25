import { Controller, Get, HttpCode, Param, Post } from "@nestjs/common";
import type { Notification } from "@astra/shared";
import { and, eq, isNull } from "drizzle-orm";
import { RELAY_BATCH_MAX } from "../../bus/commands.js";
import { notFound } from "../../common/errors.js";
import { UUID_RE } from "../../common/ids.js";
import * as s from "../../db/schema.js";
import { ApiContext } from "../context.js";
import { CommandsService } from "../http/commands.service.js";
import { toNotification } from "../read/mappers.js";
import { ReadService } from "../read/read.service.js";

/** `read_at` is api-owned: written here, never by the engine. */
@Controller("notifications")
export class NotificationsController {
  constructor(
    private readonly ctx: ApiContext,
    private readonly read: ReadService,
    private readonly commands: CommandsService,
  ) {}

  @Get()
  list(): Promise<Notification[]> {
    return this.read.notifications();
  }

  @Post("read-all")
  @HttpCode(204)
  async markAllRead(): Promise<void> {
    const updated = await this.ctx.db
      .update(s.notifications)
      .set({ readAt: new Date() })
      .where(isNull(s.notifications.readAt))
      .returning();
    // Other tabs learn about it the same way as a single read: one event per notification, relayed in batches.
    const events = updated.map((row) => ({ type: "notification", notification: toNotification(row) }));
    for (let i = 0; i < events.length; i += RELAY_BATCH_MAX) {
      const [first, ...more] = events.slice(i, i + RELAY_BATCH_MAX);
      await this.commands.relay("notifications", first!, ...more);
    }
  }

  @Post(":id/read")
  @HttpCode(204)
  async markRead(@Param("id") id: string): Promise<void> {
    if (!UUID_RE.test(id)) throw notFound("Notification");
    const [updated] = await this.ctx.db
      .update(s.notifications)
      .set({ readAt: new Date() })
      .where(and(eq(s.notifications.id, id), isNull(s.notifications.readAt)))
      .returning();
    if (updated) {
      await this.commands.relay("notifications", { type: "notification", notification: toNotification(updated) });
      return;
    }
    const exists = await this.ctx.db
      .select({ id: s.notifications.id })
      .from(s.notifications)
      .where(eq(s.notifications.id, id));
    if (exists.length === 0) throw notFound("Notification");
  }
}
