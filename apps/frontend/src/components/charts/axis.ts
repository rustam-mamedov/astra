import { format } from "date-fns";

/* Axis ticks of the charts: round values and calendar boundaries, evenly spaced, never two equal labels. */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const MINUTE_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 360, 720];
const DAY_STEPS = [1, 2, 3, 5, 7, 14];
const MONTH_STEPS = [1, 2, 3, 6, 12];
const MAX_TICKS = 8;
/** Labels with a date and a time are about twice as wide. */
const MAX_WIDE_TICKS = 4;

export interface TimeAxis {
  ticks: number[];
  label: (ts: number) => string;
}

/**
 * Ticks for a time axis from `from` to `to`, on boundaries of the browser's timezone like every other time in the UI:
 * minutes or hours up to a day, midnights above that, firsts of the month for long spans.
 */
export function timeAxis(from: number, to: number): TimeAxis {
  const span = to - from;
  if (!(span > 0)) return { ticks: [], label: (ts) => format(ts, "MMM d") };

  const withinDay = span <= DAY;
  if (span < 3 * DAY) {
    const max = withinDay ? MAX_TICKS : MAX_WIDE_TICKS;
    const step = MINUTE_STEPS.find((m) => span / (m * MINUTE) <= max) ?? 720;
    const time = withinDay ? "HH:mm" : "MMM d, HH:mm";
    return {
      ticks: walk(from, to, (d, i) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, i * step)),
      label: (ts) => format(ts, isMidnight(ts) ? "MMM d" : time),
    };
  }

  const days = DAY_STEPS.find((n) => span / (n * DAY) <= MAX_TICKS);
  if (days) {
    // Counted from a fixed day, so the ticks stay on the same dates while the window slides.
    const start = new Date(from);
    const phase = Math.floor(Date.UTC(start.getFullYear(), start.getMonth(), start.getDate()) / DAY) % days;
    return {
      ticks: walk(from, to, (d, i) => new Date(d.getFullYear(), d.getMonth(), d.getDate() - phase + i * days)),
      label: (ts) => format(ts, "MMM d"),
    };
  }

  const months = MONTH_STEPS.find((n) => span / (n * 30 * DAY) <= MAX_TICKS) ?? 12 * Math.ceil(span / (365 * DAY) / 8);
  return {
    ticks: walk(from, to, (d, i) => new Date(d.getFullYear(), i * months, 1)),
    label: (ts) => format(ts, "MMM yyyy"),
  };
}

/** Collects `at(from, 0)`, `at(from, 1)`… inside the range. Built from local fields, so DST shifts keep the labels round. */
function walk(from: number, to: number, at: (from: Date, i: number) => Date): number[] {
  const out: number[] = [];
  const start = new Date(from);
  for (let i = 0; ; i++) {
    const t = at(start, i).getTime();
    if (t > to) return out;
    // A local time skipped by DST maps to the next one: do not add it twice.
    if (t >= from && t !== out[out.length - 1]) out.push(t);
  }
}

function isMidnight(ts: number): boolean {
  const d = new Date(ts);
  return d.getHours() === 0 && d.getMinutes() === 0;
}

export interface ValueAxis {
  domain: [number, number];
  ticks: number[];
  step: number;
}

/** About four equal round intervals covering `[lo, hi]`; the domain ends on ticks. */
export function valueAxis(lo: number, hi: number): ValueAxis {
  const step = niceStep((hi - lo) / 4);
  const first = Math.floor(lo / step);
  const last = Math.ceil(hi / step);
  const ticks = Array.from({ length: last - first + 1 }, (_, i) => round((first + i) * step));
  return { domain: [ticks[0]!, ticks[ticks.length - 1]!], ticks, step };
}

function niceStep(raw: number): number {
  if (!(raw > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  return round((f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p);
}

/** Drops the binary noise of `3 * 0.1`. */
const round = (v: number): number => Number(v.toPrecision(12));
