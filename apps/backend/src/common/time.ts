import { PERIOD_MS, isValidTimezone, type Period } from "@astra/shared";

export const iso = (d: Date): string => d.toISOString();
export const isoOpt = (d: Date | null | undefined): string | undefined => (d ? d.toISOString() : undefined);

/** Prefix (`YYYY-MM-DDTHH:mm:ss.`) of the last seconds formatted, 8 slots by the second. */
const isoSecs = new Float64Array(8).fill(Number.NaN);
const isoPrefixes: string[] = new Array<string>(8).fill("");
/** Last instant `toISOString` writes with a 4-digit year. */
const ISO_MAX_MS = 253_402_300_799_999;

/**
 * `new Date(ms).toISOString()` for a timestamp in ms, without a `Date` for most calls (that was a visible share
 * of the engine thread: every log, activity item and DTO carries one): the date and time up to the seconds
 * come from a small cache by the second, the milliseconds are appended.
 */
export function isoMs(ms: number): string {
  if (!Number.isInteger(ms) || ms < 0 || ms > ISO_MAX_MS) return new Date(ms).toISOString();
  const sec = Math.floor(ms / 1000);
  const slot = sec & 7;
  if (isoSecs[slot] !== sec) {
    isoSecs[slot] = sec;
    isoPrefixes[slot] = new Date(sec * 1000).toISOString().slice(0, 20);
  }
  const r = ms - sec * 1000;
  return `${isoPrefixes[slot]!}${r >= 100 ? "" : r >= 10 ? "0" : "00"}${r}Z`;
}

/** Start of a period window ending at `now`; `null` for `all`. */
export function periodStart(period: Period, now: Date = new Date()): Date | null {
  const ms = PERIOD_MS[period];
  return Number.isFinite(ms) ? new Date(now.getTime() - ms) : null;
}

export { isValidTimezone };

/** Offset (ms) of `tz` from UTC at the instant `at` (positive east of Greenwich). */
export function tzOffsetMs(at: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** UTC instant of the last local midnight in `tz`: "today" of `pnlToday`. Invalid zones fall back to UTC. */
export function startOfLocalDay(now: Date, tz: string): Date {
  const zone = isValidTimezone(tz) ? tz : "UTC";
  const local = new Date(now.getTime() + tzOffsetMs(now, zone));
  const midnightAsUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  // Two passes handle a DST change between midnight and now.
  let guess = midnightAsUtc - tzOffsetMs(new Date(midnightAsUtc), zone);
  guess = midnightAsUtc - tzOffsetMs(new Date(guess), zone);
  return new Date(guess);
}

/** Local calendar date `YYYY-MM-DD` of `at` in `tz` (notification dedupe day). */
export function localDate(at: Date, tz: string): string {
  const zone = isValidTimezone(tz) ? tz : "UTC";
  return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
    at,
  );
}
