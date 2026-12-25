import { z } from "zod";

/**
 * Trading schedule of a bot (DEC-055): when it may open new positions. Pure, DST-aware functions shared by the
 * engine (risk gate, boundary tick), the mock API and the UI.
 *
 * - Times are local wall-clock times of `timezone` (IANA), so a schedule anchored to a market (New York) follows
 *   its DST. Days are ISO weekdays, 1 = Mon … 7 = Sun.
 * - A window `start`–`end` covers `[start, end)`. `end < start` runs overnight into the next day (the window
 *   belongs to its start day). `end` "24:00" (or "00:00") is midnight at the end of the day.
 * - `block`: no new entries inside any window. `allow`: new entries only inside a window.
 */

export const SCHEDULE_MODES = ["block", "allow"] as const;
export type ScheduleMode = (typeof SCHEDULE_MODES)[number];

export const WEEKDAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const DAY_MIN = 1440;
const WEEK_MIN = 7 * DAY_MIN;
const H = 3_600_000;
const D = 86_400_000;
/** How far ahead `scheduleStateAt` looks for the next change. */
const HORIZON_MS = 8 * D;

const START_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const END_RE = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;

/** Whether `tz` is an IANA timezone known to the runtime. */
export function isValidTimezone(tz: string): boolean {
  if (tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const TradingWindowSchema = z
  .object({
    days: z
      .array(z.number().int().min(1).max(7))
      .min(1, "Pick at least one day")
      .max(7)
      .refine((d) => new Set(d).size === d.length, "Days repeat"),
    start: z.string().regex(START_RE, "Use HH:MM"),
    end: z.string().regex(END_RE, "Use HH:MM"),
  })
  .refine(
    (w) => !(START_RE.test(w.start) && END_RE.test(w.end)) || startMin(w) !== endMin(w) || endMin(w) === DAY_MIN,
    {
      path: ["end"],
      message: "Start and end are the same",
    },
  );
export type TradingWindow = z.infer<typeof TradingWindowSchema>;

export const TradingScheduleSchema = z
  .object({
    mode: z.enum(SCHEDULE_MODES),
    timezone: z.string().refine(isValidTimezone, "Unknown timezone"),
    windows: z.array(TradingWindowSchema).min(1, "Add at least one window").max(8, "At most 8 windows"),
  })
  .superRefine((s, ctx) => {
    if (!TradingWindowSchema.array().safeParse(s.windows).success) return;
    if (s.mode === "block" && coveredMinutes(s.windows) === WEEK_MIN) {
      ctx.addIssue({ code: "custom", path: ["windows"], message: "The schedule never allows new entries" });
    }
  });
export type TradingSchedule = z.infer<typeof TradingScheduleSchema>;

/* ---------------------------------------------------------------- local time */

const startMin = (w: { start: string }): number => hhmm(w.start);
/** Minute of day the window ends at; midnight ("24:00", or "00:00" after a later start) is 1440. */
function endMin(w: { end: string }): number {
  const e = hhmm(w.end);
  return e === 0 ? DAY_MIN : e;
}
function hhmm(v: string): number {
  return Number(v.slice(0, 2)) * 60 + Number(v.slice(3, 5));
}

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = FORMATTERS.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      weekday: "short",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
    FORMATTERS.set(tz, f);
  }
  return f;
}
const WEEKDAY_INDEX: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export interface LocalParts {
  /** ISO weekday, 1 = Mon. */
  day: number;
  /** Minute of the day. */
  min: number;
  year: number;
  month: number;
  date: number;
}

/** Local weekday / minute / calendar date of the instant `t` in `tz`. */
export function localParts(t: number, tz: string): LocalParts {
  let day = 1;
  let year = 1970;
  let month = 1;
  let date = 1;
  let hour = 0;
  let minute = 0;
  for (const p of formatter(tz).formatToParts(t)) {
    if (p.type === "weekday") day = WEEKDAY_INDEX[p.value] ?? 1;
    else if (p.type === "year") year = Number(p.value);
    else if (p.type === "month") month = Number(p.value);
    else if (p.type === "day") date = Number(p.value);
    else if (p.type === "hour") hour = Number(p.value);
    else if (p.type === "minute") minute = Number(p.value);
  }
  return { day, min: hour * 60 + minute, year, month, date };
}

/** Offset of `tz` from UTC (ms, positive east) at the instant `t`, to the minute. */
function offsetAt(t: number, tz: string): number {
  const p = localParts(t, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.date) + p.min * 60_000;
  return asUtc - Math.floor(t / 60_000) * 60_000;
}

/**
 * UTC instant of the local wall-clock time `min` (may be ≥ 1440) on the local date `y-m-d` in `tz`. Two passes
 * handle a DST change; a time inside a spring-forward gap lands just after it.
 */
function localToUtc(y: number, m: number, d: number, min: number, tz: string): number {
  const wall = Date.UTC(y, m - 1, d) + min * 60_000;
  let guess = wall - offsetAt(wall, tz);
  guess = wall - offsetAt(guess, tz);
  return guess;
}

/* ---------------------------------------------------------------- state */

function inWindow(w: TradingWindow, day: number, min: number): boolean {
  const s = startMin(w);
  const e = endMin(w);
  if (s < e) return w.days.includes(day) && min >= s && min < e;
  const prev = day === 1 ? 7 : day - 1;
  return (w.days.includes(day) && min >= s) || (w.days.includes(prev) && min < e);
}

/** Whether the bot may open new positions at the instant `t`. */
export function isOpenAt(s: TradingSchedule, t: number): boolean {
  const { day, min } = localParts(t, s.timezone);
  const inside = s.windows.some((w) => inWindow(w, day, min));
  return s.mode === "allow" ? inside : !inside;
}

/** Minutes of the local week covered by at least one window (DST-free: wall-clock minutes). */
function coveredMinutes(windows: readonly TradingWindow[]): number {
  const week = new Uint8Array(WEEK_MIN);
  for (const w of windows) {
    const s = startMin(w);
    const e = endMin(w);
    const len = s < e ? e - s : DAY_MIN - s + e;
    for (const day of w.days) {
      const from = (day - 1) * DAY_MIN + s;
      for (let i = 0; i < len; i++) week[(from + i) % WEEK_MIN] = 1;
    }
  }
  let n = 0;
  for (const v of week) n += v;
  return n;
}

/** Instants in `(from, to]` at which the schedule may change state: window edges and local midnights on every
 * local date, plus the DST changes of the zone (a repeated or skipped local hour can flip the state there). */
function edges(s: TradingSchedule, from: number, to: number): number[] {
  const tz = s.timezone;
  const mins = new Set<number>([0]);
  for (const w of s.windows) {
    mins.add(startMin(w));
    mins.add(endMin(w) % DAY_MIN);
  }
  const out: number[] = [];
  // Local calendar dates from the day before `from` to the day after `to` — stepped by date, not by 24 h of UTC
  // (a 23-hour day would be skipped). Each edge is tried with the offsets at both ends of its day, so an edge in a
  // repeated fall-back hour is a candidate on both of its occurrences; extra candidates are harmless.
  const p0 = localParts(from - D, tz);
  const days = Math.ceil((to - from) / D) + 3;
  for (let i = 0; i < days; i++) {
    const c = new Date(Date.UTC(p0.year, p0.month - 1, p0.date + i));
    const [y, mo, d] = [c.getUTCFullYear(), c.getUTCMonth() + 1, c.getUTCDate()];
    const midnight = localToUtc(y, mo, d, 0, tz);
    const offs = [offsetAt(midnight, tz), offsetAt(midnight + D, tz)];
    for (const m of mins) {
      const wall = Date.UTC(y, mo - 1, d) + m * 60_000;
      out.push(localToUtc(y, mo, d, m, tz), wall - offs[0]!, wall - offs[1]!);
    }
  }
  // Offset changes: sampled hourly, each pinned to the minute by bisection.
  let prevT = Math.floor(from / H) * H;
  let prevOff = offsetAt(prevT, tz);
  for (let t = prevT + H; t <= to + H; t += H) {
    const off = offsetAt(t, tz);
    if (off !== prevOff) {
      let lo = prevT;
      let hi = t;
      while (hi - lo > 60_000) {
        const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
        if (offsetAt(mid, tz) === prevOff) lo = mid;
        else hi = mid;
      }
      out.push(hi);
    }
    prevT = t;
    prevOff = off;
  }
  return [...new Set(out.filter((at) => at > from && at <= to))].sort((x, y) => x - y);
}

export interface ScheduleState {
  open: boolean;
  /** Next instant the state flips; `null` when it doesn't within 8 days. */
  until: number | null;
}

export function scheduleStateAt(s: TradingSchedule, t: number): ScheduleState {
  const open = isOpenAt(s, t);
  for (const at of edges(s, t, t + HORIZON_MS)) {
    if (isOpenAt(s, at) !== open) return { open, until: at };
  }
  return { open, until: null };
}

export interface ScheduleSegment {
  from: number;
  to: number;
  open: boolean;
}

/** Open / blocked stretches covering `[from, to)` (adjacent equal stretches merged). */
export function scheduleSegments(s: TradingSchedule, from: number, to: number): ScheduleSegment[] {
  const out: ScheduleSegment[] = [];
  let cur: ScheduleSegment = { from, to, open: isOpenAt(s, from) };
  for (const at of edges(s, from, to)) {
    if (at >= to) break;
    const open = isOpenAt(s, at);
    if (open === cur.open) continue;
    out.push({ ...cur, to: at });
    cur = { from: at, to, open };
  }
  out.push(cur);
  return out;
}

/**
 * Hot-path form for the risk gate. `open` is exact: it caches per UTC minute (a state can only change on a
 * minute) and asks `isOpenAt` on a miss. Never throws: a schedule that doesn't parse (or whose timezone the
 * runtime doesn't know) compiles fail-closed — `invalid` set, never open.
 */
export interface CompiledSchedule {
  readonly schedule: TradingSchedule | null;
  /** Why the stored schedule is unusable; entries stay blocked. */
  readonly invalid: string | null;
  open(t: number): boolean;
}

export function compileSchedule(raw: unknown): CompiledSchedule {
  const r = TradingScheduleSchema.safeParse(raw);
  if (!r.success) {
    const invalid = r.error.issues[0]?.message ?? "invalid schedule";
    return { schedule: null, invalid, open: () => false };
  }
  const schedule = r.data;
  let minute = Number.NaN;
  let state = false;
  return {
    schedule,
    invalid: null,
    open(t) {
      const m = Math.floor(t / 60_000);
      if (m !== minute) {
        state = isOpenAt(schedule, t);
        minute = m;
      }
      return state;
    },
  };
}

export interface ScheduleStatus {
  state: "open" | "blocked" | "invalid";
  /** Next change (open / blocked only); `null` when none within 8 days. */
  until: number | null;
  /** Why the stored schedule is unusable (`invalid`). */
  reason?: string;
}

/** Never-throwing state of a stored (unvalidated) schedule at `t`, for display. `null`: no schedule. */
export function scheduleStatus(raw: unknown, t: number): ScheduleStatus | null {
  if (raw === undefined || raw === null) return null;
  const r = TradingScheduleSchema.safeParse(raw);
  if (!r.success) return { state: "invalid", until: null, reason: r.error.issues[0]?.message ?? "invalid schedule" };
  try {
    const st = scheduleStateAt(r.data, t);
    return { state: st.open ? "open" : "blocked", until: st.until };
  } catch (err) {
    return { state: "invalid", until: null, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Canonical form, so equal schedules compare (and describe) equal: days sorted, `end` "00:00" → "24:00". The
 * timezone is kept as picked (browsers and Node may spell aliases differently). Not a schema transform — callers
 * apply it after validating.
 */
export function normalizeSchedule(s: TradingSchedule): TradingSchedule {
  return {
    mode: s.mode,
    timezone: s.timezone,
    windows: s.windows.map((w) => ({
      days: [...w.days].sort((a, b) => a - b),
      start: w.start,
      end: w.end === "00:00" ? "24:00" : w.end,
    })),
  };
}

/** Equality of two optional schedules after normalising. */
export function sameSchedule(a: TradingSchedule | null | undefined, b: TradingSchedule | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return JSON.stringify(normalizeSchedule(a)) === JSON.stringify(normalizeSchedule(b));
}

/* ---------------------------------------------------------------- text */

/** `America/New_York` → `New York`. */
export function timezoneCity(tz: string): string {
  if (tz === "UTC" || tz === "Etc/UTC") return "UTC";
  return (tz.split("/").pop() ?? tz).replace(/_/g, " ");
}

/** `[1,2,3,4,5]` → `Mon–Fri`, all → `Every day`, `[1,3,5]` → `Mon, Wed, Fri`. */
export function formatDays(days: readonly number[]): string {
  const ds = [...new Set(days)].sort((a, b) => a - b);
  if (ds.length === 7) return "Every day";
  const runs: number[][] = [];
  for (const d of ds) {
    const last = runs[runs.length - 1];
    if (last && last[last.length - 1] === d - 1) last.push(d);
    else runs.push([d]);
  }
  return runs
    .flatMap((r) =>
      r.length >= 2
        ? [`${WEEKDAY_SHORT[r[0]! - 1]}–${WEEKDAY_SHORT[r[r.length - 1]! - 1]}`]
        : r.map((d) => WEEKDAY_SHORT[d - 1]!),
    )
    .join(", ");
}

export function formatWindow(w: TradingWindow): string {
  const end = endMin(w) === DAY_MIN ? "24:00" : w.end;
  const allDay = startMin(w) === 0 && endMin(w) === DAY_MIN;
  return `${formatDays(w.days)} ${allDay ? "all day" : `${w.start}–${end}`}`;
}

/** One line for lists, diffs and logs: `Block entries Mon–Fri 08:00–12:00 · New York`. */
export function describeSchedule(s: TradingSchedule): string {
  const verb = s.mode === "block" ? "Block entries" : "Allow entries only";
  return `${verb} ${s.windows.map(formatWindow).join("; ")} · ${timezoneCity(s.timezone)}`;
}

/* ---------------------------------------------------------------- presets */

export interface SchedulePreset {
  id: string;
  name: string;
  description: string;
  /** `tz`: the system timezone, for presets that aren't anchored to a market. */
  build(tz: string): TradingSchedule;
  /** Anchored to a market's timezone (otherwise built in the system timezone). */
  anchored: boolean;
}

const WEEKDAYS = [1, 2, 3, 4, 5];

export const SCHEDULE_PRESETS: readonly SchedulePreset[] = [
  {
    id: "skip-us-open",
    name: "Skip US open",
    description:
      "No new entries 08:00–12:00 New York time on weekdays: pre-market, 08:30 data releases and the first hours of the stock session.",
    anchored: true,
    build: () => ({
      mode: "block",
      timezone: "America/New_York",
      windows: [{ days: WEEKDAYS, start: "08:00", end: "12:00" }],
    }),
  },
  {
    id: "us-session",
    name: "US session",
    description: "New entries only during the US stock session, 09:30–16:00 New York time on weekdays.",
    anchored: true,
    build: () => ({
      mode: "allow",
      timezone: "America/New_York",
      windows: [{ days: WEEKDAYS, start: "09:30", end: "16:00" }],
    }),
  },
  {
    id: "london-session",
    name: "London session",
    description: "New entries only during the London session, 08:00–16:30 London time on weekdays.",
    anchored: true,
    build: () => ({
      mode: "allow",
      timezone: "Europe/London",
      windows: [{ days: WEEKDAYS, start: "08:00", end: "16:30" }],
    }),
  },
  {
    id: "asia-session",
    name: "Asia session",
    description: "New entries only during the Tokyo session, 09:00–15:00 Tokyo time on weekdays.",
    anchored: true,
    build: () => ({
      mode: "allow",
      timezone: "Asia/Tokyo",
      windows: [{ days: WEEKDAYS, start: "09:00", end: "15:00" }],
    }),
  },
  {
    id: "weekdays",
    name: "Weekdays only",
    description: "New entries Monday to Friday, all day in your timezone; none on weekends.",
    anchored: false,
    build: (tz) => ({ mode: "allow", timezone: tz, windows: [{ days: WEEKDAYS, start: "00:00", end: "24:00" }] }),
  },
];

function sameWindows(a: readonly TradingWindow[], b: readonly TradingWindow[]): boolean {
  const key = (w: TradingWindow) => `${[...w.days].sort().join("")}|${startMin(w)}|${endMin(w)}`;
  return a.length === b.length && a.every((w, i) => key(w) === key(b[i]!));
}

/** The preset `s` equals, if any; `systemTz` is the timezone of the presets that aren't anchored to a market. */
export function matchPreset(s: TradingSchedule, systemTz: string): SchedulePreset | null {
  return (
    SCHEDULE_PRESETS.find((p) => {
      const b = p.build(systemTz);
      return b.mode === s.mode && b.timezone === s.timezone && sameWindows(b.windows, s.windows);
    }) ?? null
  );
}
