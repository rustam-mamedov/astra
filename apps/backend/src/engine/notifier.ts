import type { Severity } from "@astra/shared";
import { eq } from "drizzle-orm";
import { toNotification } from "../api/read/mappers.js";
import type { EventPublisher } from "../bus/events.js";
import { newId } from "../common/ids.js";
import { localDate } from "../common/time.js";
import type { Db } from "../db/client.js";
import * as s from "../db/schema.js";

export interface NotificationInput {
  severity: Severity;
  title: string;
  message: string;
  link?: string;
  /** The same key notifies at most once per local day (`settings.timezone`). */
  dedupeKey: string;
}

/** Engine-side notifications: a deduplicated row plus a `notifications` event. */
export class Notifier {
  constructor(
    private readonly db: Db,
    private readonly events: EventPublisher,
  ) {}

  async notify(n: NotificationInput, now = new Date()): Promise<boolean> {
    const [settings] = await this.db
      .select({ timezone: s.settings.timezone })
      .from(s.settings)
      .where(eq(s.settings.id, 1));
    const [row] = await this.db
      .insert(s.notifications)
      .values({
        id: newId(),
        ts: now,
        severity: n.severity,
        title: n.title,
        message: n.message,
        link: n.link ?? null,
        dedupeKey: n.dedupeKey,
        dayLocal: localDate(now, settings?.timezone ?? "UTC"),
      })
      .onConflictDoNothing()
      .returning();
    if (!row) return false;
    await this.events.publish("notifications", { type: "notification", notification: toNotification(row) });
    return true;
  }
}
