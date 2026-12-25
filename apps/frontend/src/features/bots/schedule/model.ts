import {
  isValidTimezone,
  localParts,
  matchPreset,
  normalizeSchedule,
  SCHEDULE_PRESETS,
  scheduleSegments,
  scheduleStateAt,
  timezoneCity,
  TradingScheduleSchema,
  WEEKDAY_SHORT,
  type ScheduleMode,
  type SchedulePreset,
  type TradingSchedule,
  type TradingWindow,
} from "@astra/shared";
import { browserTimezone, clockIn, formatWhen, localMidnight, timezoneLabel, tzOffsetMin } from "@/lib/schedule";

/** Pure state of the schedule editor, kept out of the component so it can be tested without a DOM. */

/** Errors of a `TradingSchedule` field, shaped as react-hook-form nests them. */
export interface Msg {
  message?: string;
}
export type WindowErrors = Msg & { days?: Msg; start?: Msg; end?: Msg };
export type ScheduleErrors = Msg & {
  mode?: Msg;
  timezone?: Msg;
  windows?: Msg & { root?: Msg } & { [i: number]: WindowErrors | undefined };
};

/**
 * Errors of `s` straight from `TradingScheduleSchema` (first message per slot). The editor shows these as you edit:
 * react-hook-form re-validates a field on change but only keeps an error at the field's own name, so nested
 * ones (`windows.0.start`) would vanish on the next edit.
 */
export function scheduleErrors(s: TradingSchedule | null | undefined): ScheduleErrors | undefined {
  if (!s) return undefined;
  const r = TradingScheduleSchema.safeParse(s);
  if (r.success) return undefined;
  const out: ScheduleErrors = {};
  const put = (slot: Msg, message: string) => {
    slot.message ??= message;
  };
  for (const issue of r.error.issues) {
    const [head, i, key] = issue.path;
    if (head === "mode") put((out.mode ??= {}), issue.message);
    else if (head === "timezone") put((out.timezone ??= {}), issue.message);
    else if (head === "windows") {
      const ws = (out.windows ??= {});
      if (typeof i !== "number") put(ws, issue.message);
      else {
        const w = (ws[i] ??= {});
        if (key === "days" || key === "start" || key === "end") put((w[key] ??= {}), issue.message);
        else put(w, issue.message);
      }
    } else put(out, issue.message);
  }
  return out;
}

export const MAX_WINDOWS = 8;
export const DEFAULT_PRESET_ID = "skip-us-open";
const WEEKDAYS = [1, 2, 3, 4, 5];
const DAY = 86_400_000;

export const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

export function presetById(id: string): SchedulePreset {
  return SCHEDULE_PRESETS.find((p) => p.id === id) ?? SCHEDULE_PRESETS[0]!;
}

/** First "on": the default preset. */
export function initialSchedule(systemTz: string): TradingSchedule {
  return presetById(DEFAULT_PRESET_ID).build(systemTz);
}

/** Starting point of a custom schedule when none was edited yet: a short block / a working day, in `tz`. */
export function customSeed(mode: ScheduleMode, tz: string): TradingSchedule {
  return mode === "block"
    ? { mode, timezone: tz, windows: [{ days: WEEKDAYS, start: "12:00", end: "13:00" }] }
    : { mode, timezone: tz, windows: [{ days: WEEKDAYS, start: "09:00", end: "17:00" }] };
}

/** Preset id of `s`, or `"custom"`. */
export function presetIdOf(s: TradingSchedule, systemTz: string): string {
  return matchPreset(s, systemTz)?.id ?? "custom";
}

/**
 * Typed time → `HH:MM` on blur: `9` → `09:00`, `930` → `09:30`, `9:5` → `09:05`, `24` → `24:00` (end only).
 * Anything else is returned trimmed, for the schema to report.
 */
export function normalizeTimeText(text: string, isEnd: boolean): string {
  const v = text.trim();
  let h: number;
  let m: number;
  const colon = /^(\d{1,2})[:.h](\d{1,2})$/.exec(v);
  if (colon) {
    h = Number(colon[1]);
    m = Number(colon[2]);
  } else if (/^\d{1,4}$/.test(v)) {
    h = v.length <= 2 ? Number(v) : Number(v.slice(0, v.length - 2));
    m = v.length <= 2 ? 0 : Number(v.slice(-2));
  } else {
    return v;
  }
  if (m > 59) return v;
  if (h === 24 && m === 0) return isEnd ? "24:00" : v;
  if (h > 23) return v;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

const minutes = (hhmm: string): number | null =>
  /^\d\d:\d\d$/.test(hhmm) ? Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)) : null;

/** The window runs past midnight into the next day (`end` before `start`; `00:00` / `24:00` is midnight, not overnight). */
export function isOvernight(w: TradingWindow): boolean {
  const s = minutes(w.start);
  const e = minutes(w.end);
  return s !== null && e !== null && e !== 0 && e !== 1440 && e < s;
}

/* ---------------------------------------------------------------- edits */

export function setMode(s: TradingSchedule, mode: ScheduleMode): TradingSchedule {
  return { ...s, mode };
}

export function setTimezone(s: TradingSchedule, timezone: string): TradingSchedule {
  return { ...s, timezone };
}

export function patchWindow(s: TradingSchedule, i: number, patch: Partial<TradingWindow>): TradingSchedule {
  return normalizeSchedule({
    ...s,
    windows: s.windows.map((w, j) => (j === i ? { ...w, ...patch } : w)),
  });
}

export function toggleDay(s: TradingSchedule, i: number, day: number): TradingSchedule {
  const days = s.windows[i]!.days;
  return patchWindow(s, i, {
    days: days.includes(day) ? days.filter((d) => d !== day) : [...days, day],
  });
}

export function addWindow(s: TradingSchedule): TradingSchedule {
  if (s.windows.length >= MAX_WINDOWS) return s;
  const last = s.windows[s.windows.length - 1];
  return {
    ...s,
    windows: [...s.windows, { days: last ? [...last.days] : WEEKDAYS, start: "12:00", end: "13:00" }],
  };
}

export function removeWindow(s: TradingSchedule, i: number): TradingSchedule {
  if (s.windows.length <= 1) return s;
  return { ...s, windows: s.windows.filter((_, j) => j !== i) };
}

/* ---------------------------------------------------------------- presets */

export interface PresetHours {
  /** Hours of the preset's first window in UTC and in your time, e.g. `12:00–16:00`; absent for unanchored presets. */
  utc?: string;
  local?: string;
  /** DST note when the preset's zone shifts within 60 days, e.g. `Follows New York daylight saving — shifts by 1 h on Nov 1`. */
  dst?: string;
}

/** Next offset change of `tz` within `days` days after `now`: when and by how many minutes. */
export function nextOffsetChange(tz: string, now: number, days = 60): { at: number; delta: number } | null {
  const base = tzOffsetMin(tz, now);
  for (let d = 1; d <= days; d++) {
    const t = now + d * DAY;
    const off = tzOffsetMin(tz, t);
    if (off !== base) {
      // Narrow to the hour for the date.
      let lo = t - DAY;
      let hi = t;
      while (hi - lo > 3_600_000) {
        const mid = lo + Math.floor((hi - lo) / 2);
        if (tzOffsetMin(tz, mid) === base) lo = mid;
        else hi = mid;
      }
      return { at: hi, delta: off - base };
    }
  }
  return null;
}

export function presetHours(p: SchedulePreset, systemTz: string, now: number, yourTz = browserTimezone()): PresetHours {
  if (!p.anchored) return {};
  const s = p.build(systemTz);
  // The preset's next marked window (blocked stretch of a block preset, allowed stretch of an allow preset).
  const seg = scheduleSegments(s, now, now + 8 * DAY).find((x) => x.open === (s.mode === "allow") && x.from > now);
  const out: PresetHours = {};
  if (seg) {
    out.utc = `${clockIn(seg.from, "UTC")}–${clockIn(seg.to, "UTC")}`;
    out.local = `${clockIn(seg.from, yourTz)}–${clockIn(seg.to, yourTz)}`;
  }
  const change = nextOffsetChange(s.timezone, now);
  if (change) {
    // The date of the change where it happens (a browser west of London would otherwise read the day before).
    const date = new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      timeZone: s.timezone,
    }).format(change.at);
    out.dst = `Follows ${timezoneCity(s.timezone)} daylight saving — shifts by ${Math.abs(change.delta) / 60} h on ${date}`;
  }
  return out;
}

/* ---------------------------------------------------------------- preview */

export interface PreviewSegment {
  /** Percent of the row. */
  left: number;
  width: number;
  /** Inside an edited window (blocked in block mode, allowed in allow mode). */
  marked: boolean;
  open: boolean;
  from: number;
  to: number;
}

export interface PreviewRow {
  label: string;
  from: number;
  to: number;
  segments: PreviewSegment[];
  /** Percent position of "now" on today's row. */
  now?: number;
}

/**
 * The current week (Mon–Sun, of `viewTz`) as 7 rows of open / blocked stretches. Computed from real instants,
 * so DST and offsets between the schedule's zone and `viewTz` are exact. Returns `[]` when `s` doesn't compute.
 */
export function previewRows(s: TradingSchedule, viewTz: string, now: number): PreviewRow[] {
  try {
    const p = localParts(now, viewTz);
    const mondayUtcDate = Date.UTC(p.year, p.month - 1, p.date) - (p.day - 1) * DAY;
    const rows: PreviewRow[] = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(mondayUtcDate + i * DAY);
      const n = new Date(mondayUtcDate + (i + 1) * DAY);
      const from = localMidnight(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), viewTz);
      const to = localMidnight(n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate(), viewTz);
      const span = to - from;
      const segments = scheduleSegments(s, from, to).map((x) => ({
        left: ((x.from - from) / span) * 100,
        width: ((x.to - x.from) / span) * 100,
        marked: x.open === (s.mode === "allow"),
        open: x.open,
        from: x.from,
        to: x.to,
      }));
      rows.push({
        label: WEEKDAY_SHORT[i]!,
        from,
        to,
        segments,
        ...(now >= from && now < to ? { now: ((now - from) / span) * 100 } : {}),
      });
    }
    return rows;
  } catch {
    return [];
  }
}

/** `Mon 08:00–12:00` of a stretch (under a day) in `tz`; one ending at midnight reads `24:00`. */
export function stretchLabel(from: number, to: number, tz: string): string {
  const day = WEEKDAY_SHORT[localParts(from, tz).day - 1];
  const end = clockIn(to, tz);
  return `${day} ${clockIn(from, tz)}–${end === "00:00" ? "24:00" : end}`;
}

/* ---------------------------------------------------------------- timezone */

const PINNED = ["UTC", "America/New_York", "Europe/London", "Asia/Tokyo"];

function allTimezones(): string[] {
  try {
    return Intl.supportedValuesOf("timeZone");
  } catch {
    return [];
  }
}

export interface TzOption {
  tz: string;
  label: string;
  /** "Browser", "Account default", "Browser · account default". */
  note?: string;
  /** Other names of the zone to search by (`Asia/Calcutta` ↔ Kolkata). */
  aliases?: string[];
}

/** Renamed zones: browsers still list some under the old name (Chrome: `Asia/Calcutta`, `Europe/Kiev`). */
const RENAMED: [string, string][] = [
  ["Asia/Calcutta", "Asia/Kolkata"],
  ["Europe/Kiev", "Europe/Kyiv"],
  ["Asia/Saigon", "Asia/Ho_Chi_Minh"],
  ["Asia/Katmandu", "Asia/Kathmandu"],
  ["Asia/Rangoon", "Asia/Yangon"],
  ["America/Godthab", "America/Nuuk"],
  ["Atlantic/Faeroe", "Atlantic/Faroe"],
  ["Pacific/Truk", "Pacific/Chuuk"],
  ["Pacific/Ponape", "Pacific/Pohnpei"],
  ["America/Buenos_Aires", "America/Argentina/Buenos_Aires"],
  ["Asia/Dacca", "Asia/Dhaka"],
  ["Asia/Thimbu", "Asia/Thimphu"],
  ["Asia/Ulan_Bator", "Asia/Ulaanbaatar"],
];

export function timezoneAliases(tz: string): string[] {
  const out: string[] = [];
  for (const [old, cur] of RENAMED) {
    const other = tz === old ? cur : tz === cur ? old : null;
    if (other) out.push(other, timezoneCity(other));
  }
  return out;
}

/** Pinned zones first (browser, account default — merged when equal — then UTC and the market zones). */
export function timezoneOptions(
  systemTz: string,
  browserTz: string,
  now: number,
): { pinned: TzOption[]; all: TzOption[] } {
  const pinned: TzOption[] = [];
  const add = (tz: string, note?: string) => {
    if (!isValidTimezone(tz) || pinned.some((o) => o.tz === tz)) return;
    pinned.push({ tz, label: timezoneLabel(tz, now), note, aliases: timezoneAliases(tz) });
  };
  if (browserTz === systemTz) add(browserTz, "Browser · account default");
  else {
    add(browserTz, "Browser");
    add(systemTz, "Account default");
  }
  for (const tz of PINNED) add(tz);
  const all = allTimezones()
    .filter((tz) => !pinned.some((o) => o.tz === tz))
    .map((tz) => ({ tz, label: timezoneLabel(tz, now), aliases: timezoneAliases(tz) }));
  return { pinned, all };
}

/* ---------------------------------------------------------------- status */

/** "Now: entries allowed · next block Tue 14:00" (running) / "If running now: …" (otherwise). */
export function statusText(value: TradingSchedule, now: number, running: boolean): string | null {
  const r = TradingScheduleSchema.safeParse(value);
  if (!r.success) return null;
  let st;
  try {
    st = scheduleStateAt(r.data, now);
  } catch {
    return null;
  }
  const head = running ? "Now" : "If running now";
  const when = st.until !== null ? formatWhen(st.until, now) : null;
  return st.open
    ? `${head}: entries allowed${when ? ` · next block ${when}` : ""}`
    : `${head}: entries blocked${when ? ` · allowed from ${when}` : ""}`;
}
