import { describeSchedule, localParts, scheduleStatus, timezoneCity, type TradingSchedule } from "@astra/shared";
import { differenceInCalendarDays, format } from "date-fns";

/**
 * Trading schedule: display helpers. "Your time" is always the browser's timezone (like every other
 * time in the UI); `SystemState.timezone` is only the default zone of a new custom schedule.
 */

/** The browser's IANA timezone; UTC when unavailable. */
export function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Offset of `tz` from UTC at the instant `t`, in minutes (positive east). */
export function tzOffsetMin(tz: string, t: number): number {
  const p = localParts(t, tz);
  const wall = Date.UTC(p.year, p.month - 1, p.date) + p.min * 60_000;
  return Math.round((wall - Math.floor(t / 60_000) * 60_000) / 60_000);
}

/** `UTC`, `UTC+3`, `UTC−4`, `UTC+5:30`. */
export function formatUtcOffset(min: number): string {
  if (min === 0) return "UTC";
  const a = Math.abs(min);
  const m = a % 60;
  return `UTC${min < 0 ? "−" : "+"}${Math.floor(a / 60)}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
}

/** `New York · America/New_York · UTC−4` (`UTC` alone for UTC). */
export function timezoneLabel(tz: string, t: number): string {
  if (tz === "UTC" || tz === "Etc/UTC") return "UTC";
  return `${timezoneCity(tz)} · ${tz} · ${formatUtcOffset(tzOffsetMin(tz, t))}`;
}

/** UTC instant of local midnight at the start of `y-m-d` in `tz` (two passes cover a DST change). */
export function localMidnight(y: number, m: number, d: number, tz: string): number {
  const wall = Date.UTC(y, m - 1, d);
  let guess = wall - tzOffsetMin(tz, wall) * 60_000;
  guess = wall - tzOffsetMin(tz, guess) * 60_000;
  return guess;
}

/** `HH:mm` of the instant `t` in `tz`. */
export function clockIn(t: number, tz: string): string {
  const { min } = localParts(t, tz);
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

/** A coming instant in your time, relative to `now`: `16:00` today, `tomorrow 16:00`, `Mon 16:00`, `Oct 15, 16:00`. */
export function formatWhen(t: number, now: number): string {
  const days = differenceInCalendarDays(t, now);
  if (days <= 0) return format(t, "HH:mm");
  if (days === 1) return `tomorrow ${format(t, "HH:mm")}`;
  if (days < 7) return format(t, "EEE HH:mm");
  return format(t, "MMM d, HH:mm");
}

export interface ScheduleDetail {
  /** Short, for the status line ("Blocked · until 18:00"). */
  text: string;
  /** The same in full words, for screen readers ("New entries blocked until 18:00"). */
  label: string;
  tone: "muted" | "warn";
  /** Full explanation (tooltip / aria). */
  title: string;
}

/**
 * Status detail of a running bot whose schedule blocks entries right now (`null` while entries are allowed or
 * without a schedule). Never throws on a malformed stored schedule.
 */
export function scheduleDetail(raw: unknown, now: number): ScheduleDetail | null {
  const st = scheduleStatus(raw, now);
  if (!st || st.state === "open") return null;
  if (st.state === "invalid") {
    return {
      text: "Schedule invalid",
      label: "Schedule invalid, new entries blocked",
      tone: "warn",
      title: `Trading schedule is invalid (${st.reason ?? "unknown error"}) — new entries are blocked. Fix it in Settings.`,
    };
  }
  const until = st.until !== null ? formatWhen(st.until, now) : null;
  return {
    text: until ? `Blocked · until ${until}` : "Blocked",
    label: until ? `New entries blocked until ${until}` : "New entries blocked",
    tone: "muted",
    title: `New entries blocked${until ? ` until ${until}` : ""} — outside the trading schedule: ${describeSchedule(raw as TradingSchedule)}. Open positions are still managed.`,
  };
}
