import { describe, expect, it } from "vitest";
import {
  compileSchedule,
  describeSchedule,
  formatDays,
  isOpenAt,
  matchPreset,
  normalizeSchedule,
  sameSchedule,
  scheduleStatus,
  SCHEDULE_PRESETS,
  scheduleSegments,
  scheduleStateAt,
  TradingScheduleSchema,
  type TradingSchedule,
} from "./schedule.js";

const utc = (s: string) => Date.parse(`${s}Z`);
const skipUsOpen = SCHEDULE_PRESETS.find((p) => p.id === "skip-us-open")!.build("UTC");

describe("isOpenAt", () => {
  it("block: closed inside the window, open outside, start inclusive / end exclusive", () => {
    const s: TradingSchedule = {
      mode: "block",
      timezone: "UTC",
      windows: [{ days: [1, 2, 3, 4, 5], start: "12:00", end: "16:00" }],
    };
    // 2026-10-05 is a Monday.
    expect(isOpenAt(s, utc("2026-10-05T11:59:59"))).toBe(true);
    expect(isOpenAt(s, utc("2026-10-05T12:00:00"))).toBe(false);
    expect(isOpenAt(s, utc("2026-10-05T15:59:59"))).toBe(false);
    expect(isOpenAt(s, utc("2026-10-05T16:00:00"))).toBe(true);
    expect(isOpenAt(s, utc("2026-10-04T13:00:00"))).toBe(true); // Sunday
  });

  it("allow: open only inside", () => {
    const s: TradingSchedule = {
      mode: "allow",
      timezone: "UTC",
      windows: [{ days: [6, 7], start: "00:00", end: "24:00" }],
    };
    expect(isOpenAt(s, utc("2026-10-03T00:00:00"))).toBe(true); // Sat
    expect(isOpenAt(s, utc("2026-10-04T23:59:00"))).toBe(true); // Sun
    expect(isOpenAt(s, utc("2026-10-05T00:00:00"))).toBe(false); // Mon
  });

  it("overnight window belongs to its start day", () => {
    const s: TradingSchedule = {
      mode: "block",
      timezone: "UTC",
      windows: [{ days: [5], start: "22:00", end: "02:00" }],
    };
    expect(isOpenAt(s, utc("2026-10-09T22:30:00"))).toBe(false); // Fri
    expect(isOpenAt(s, utc("2026-10-10T01:59:00"))).toBe(false); // Sat early
    expect(isOpenAt(s, utc("2026-10-10T02:00:00"))).toBe(true);
    expect(isOpenAt(s, utc("2026-10-08T23:00:00"))).toBe(true); // Thu night
    expect(isOpenAt(s, utc("2026-10-09T01:00:00"))).toBe(true); // Fri early: Thu isn't a start day
  });

  it("Sunday overnight wraps into Monday", () => {
    const s: TradingSchedule = {
      mode: "block",
      timezone: "UTC",
      windows: [{ days: [7], start: "23:00", end: "01:00" }],
    };
    expect(isOpenAt(s, utc("2026-10-05T00:30:00"))).toBe(false);
  });

  it("end 00:00 means midnight", () => {
    const s: TradingSchedule = {
      mode: "block",
      timezone: "UTC",
      windows: [{ days: [1], start: "20:00", end: "00:00" }],
    };
    expect(isOpenAt(s, utc("2026-10-05T23:59:00"))).toBe(false);
    expect(isOpenAt(s, utc("2026-10-06T00:00:00"))).toBe(true);
  });

  it("Skip US open follows New York DST: 12–16 UTC in October, 13–17 UTC after Nov 1", () => {
    expect(isOpenAt(skipUsOpen, utc("2026-10-30T12:00:00"))).toBe(false);
    expect(isOpenAt(skipUsOpen, utc("2026-10-30T16:00:00"))).toBe(true);
    expect(isOpenAt(skipUsOpen, utc("2026-11-02T12:30:00"))).toBe(true);
    expect(isOpenAt(skipUsOpen, utc("2026-11-02T13:00:00"))).toBe(false);
    expect(isOpenAt(skipUsOpen, utc("2026-11-02T16:59:00"))).toBe(false);
    expect(isOpenAt(skipUsOpen, utc("2026-11-02T17:00:00"))).toBe(true);
  });
});

describe("scheduleStateAt", () => {
  it("finds the next change, across the weekend", () => {
    expect(scheduleStateAt(skipUsOpen, utc("2026-10-05T13:00:00"))).toEqual({
      open: false,
      until: utc("2026-10-05T16:00:00"),
    });
    expect(scheduleStateAt(skipUsOpen, utc("2026-10-05T16:00:00"))).toEqual({
      open: true,
      until: utc("2026-10-06T12:00:00"),
    });
    expect(scheduleStateAt(skipUsOpen, utc("2026-10-09T17:00:00"))).toEqual({
      open: true,
      until: utc("2026-10-12T12:00:00"),
    });
  });

  it("across the DST change", () => {
    expect(scheduleStateAt(skipUsOpen, utc("2026-10-30T17:00:00")).until).toBe(utc("2026-11-02T13:00:00"));
    // Spring forward 2026-03-08: Monday 9th 08:00 EDT = 12:00 UTC.
    expect(scheduleStateAt(skipUsOpen, utc("2026-03-06T17:00:00")).until).toBe(utc("2026-03-09T12:00:00"));
  });

  it("no change: until null", () => {
    const s: TradingSchedule = {
      mode: "allow",
      timezone: "UTC",
      windows: [{ days: [1, 2, 3, 4, 5, 6, 7], start: "00:00", end: "24:00" }],
    };
    expect(scheduleStateAt(s, utc("2026-10-05T00:00:00"))).toEqual({ open: true, until: null });
  });

  it("compiled form is exact across both 2026 New York DST changes; state is constant on [t, until)", () => {
    const c = compileSchedule(skipUsOpen);
    let seed = 7;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (const [a, b] of [
      ["2026-03-05", "2026-03-12"],
      ["2026-10-29", "2026-11-05"],
    ] as const) {
      const lo = utc(`${a}T00:00:00`);
      const span = utc(`${b}T00:00:00`) - lo;
      for (let i = 0; i < 150; i++) {
        const t = lo + Math.floor(rnd() * span);
        expect(c.open(t)).toBe(isOpenAt(skipUsOpen, t));
        const st = scheduleStateAt(skipUsOpen, t);
        expect(st.open).toBe(isOpenAt(skipUsOpen, t));
        if (st.until !== null) {
          expect(isOpenAt(skipUsOpen, st.until)).toBe(!st.open);
          for (let k = 1; k < 8; k++) {
            const mid = t + Math.floor(((st.until - t) * k) / 8);
            expect(isOpenAt(skipUsOpen, mid)).toBe(st.open);
          }
        }
      }
    }
    expect(c.open(utc("2026-10-05T13:00:00"))).toBe(false);
  });

  it("a repeated local hour on the fall-back night is found as a change", () => {
    // Blocks 01:00–01:30 New York: on 2026-11-01 that local half hour happens twice (05:00 and 06:00 UTC).
    const s: TradingSchedule = {
      mode: "block",
      timezone: "America/New_York",
      windows: [{ days: [7], start: "01:00", end: "01:30" }],
    };
    expect(scheduleStateAt(s, utc("2026-11-01T05:40:00"))).toEqual({ open: true, until: utc("2026-11-01T06:00:00") });
  });

  it("a 23-hour spring-forward day isn't skipped, even asked late the evening before", () => {
    // Block Sun 10:00–11:00 New York; 2026-03-08 is 23 h long. Asked Sat 23:30 EST = Sun 04:30 UTC.
    const s: TradingSchedule = {
      mode: "block",
      timezone: "America/New_York",
      windows: [{ days: [7], start: "10:00", end: "11:00" }],
    };
    expect(scheduleStateAt(s, utc("2026-03-08T04:30:00"))).toEqual({ open: true, until: utc("2026-03-08T14:00:00") });
  });

  it("an edge inside the repeated fall-back hour is found on its second occurrence", () => {
    // Block Sun 01:00–01:30 New York, asked at 01:05 EST (the second 01:05): blocked until 01:30 EST = 06:30 UTC.
    const s: TradingSchedule = {
      mode: "block",
      timezone: "America/New_York",
      windows: [{ days: [7], start: "01:00", end: "01:30" }],
    };
    expect(scheduleStateAt(s, utc("2026-11-01T06:05:00"))).toEqual({ open: false, until: utc("2026-11-01T06:30:00") });
  });

  it("compiles fail-closed when the stored schedule is unusable", () => {
    const bad = compileSchedule({ ...skipUsOpen, timezone: "Mars/Olympus" });
    expect(bad.invalid).toBe("Unknown timezone");
    expect(bad.open(utc("2026-10-04T00:00:00"))).toBe(false);
    expect(compileSchedule({ mode: "block" }).invalid).not.toBeNull();
    expect(compileSchedule(skipUsOpen).invalid).toBeNull();
  });
});

describe("scheduleSegments", () => {
  it("keeps the window of a spring-forward day when asked from a zone an hour ahead", () => {
    // London block Sun 10:00–11:00 (BST from 2026-03-29 01:00 UTC), row from Berlin's midnight (Sat 23:00 UTC).
    const s: TradingSchedule = {
      mode: "block",
      timezone: "Europe/London",
      windows: [{ days: [7], start: "10:00", end: "11:00" }],
    };
    const from = utc("2026-03-28T23:00:00");
    expect(scheduleSegments(s, from, from + 23 * 3_600_000)).toEqual([
      { from, to: utc("2026-03-29T09:00:00"), open: true },
      { from: utc("2026-03-29T09:00:00"), to: utc("2026-03-29T10:00:00"), open: false },
      { from: utc("2026-03-29T10:00:00"), to: from + 23 * 3_600_000, open: true },
    ]);
  });

  it("splits a day into open / blocked stretches", () => {
    const from = utc("2026-10-05T00:00:00");
    expect(scheduleSegments(skipUsOpen, from, from + 86_400_000)).toEqual([
      { from, to: utc("2026-10-05T12:00:00"), open: true },
      { from: utc("2026-10-05T12:00:00"), to: utc("2026-10-05T16:00:00"), open: false },
      { from: utc("2026-10-05T16:00:00"), to: from + 86_400_000, open: true },
    ]);
  });
});

describe("schema", () => {
  const ok = (s: unknown) => TradingScheduleSchema.safeParse(s).success;
  it("accepts presets and rejects bad input", () => {
    for (const p of SCHEDULE_PRESETS) expect(ok(p.build("Europe/Moscow"))).toBe(true);
    const w = { days: [1], start: "08:00", end: "12:00" };
    expect(ok({ mode: "block", timezone: "Mars/Olympus", windows: [w] })).toBe(false);
    expect(ok({ mode: "block", timezone: "UTC", windows: [] })).toBe(false);
    expect(ok({ mode: "block", timezone: "UTC", windows: [{ ...w, days: [] }] })).toBe(false);
    expect(ok({ mode: "block", timezone: "UTC", windows: [{ ...w, days: [1, 1] }] })).toBe(false);
    expect(ok({ mode: "block", timezone: "UTC", windows: [{ ...w, end: "08:00" }] })).toBe(false);
    expect(ok({ mode: "block", timezone: "UTC", windows: [{ ...w, start: "24:00" }] })).toBe(false);
    expect(ok({ mode: "block", timezone: "UTC", windows: [{ ...w, end: "8:00" }] })).toBe(false);
    expect(ok({ mode: "block", timezone: "UTC", windows: [{ ...w, start: "00:00", end: "24:00" }] })).toBe(true);
  });

  it("rejects a block schedule that never allows trading", () => {
    const all = { days: [1, 2, 3, 4, 5, 6, 7], start: "00:00", end: "24:00" };
    expect(ok({ mode: "block", timezone: "UTC", windows: [all] })).toBe(false);
    expect(ok({ mode: "allow", timezone: "UTC", windows: [all] })).toBe(true);
    const halves = [
      { days: [1, 2, 3, 4, 5, 6, 7], start: "00:00", end: "12:00" },
      { days: [1, 2, 3, 4, 5, 6, 7], start: "12:00", end: "00:00" },
    ];
    expect(ok({ mode: "block", timezone: "UTC", windows: halves })).toBe(false);
  });
});

describe("text and presets", () => {
  it("formats days", () => {
    expect(formatDays([1, 2, 3, 4, 5])).toBe("Mon–Fri");
    expect(formatDays([7, 6])).toBe("Sat–Sun");
    expect(formatDays([1, 3, 5])).toBe("Mon, Wed, Fri");
    expect(formatDays([1, 2, 3, 4, 5, 6, 7])).toBe("Every day");
    expect(formatDays([1, 2, 4])).toBe("Mon–Tue, Thu");
  });

  it("describes a schedule", () => {
    expect(describeSchedule(skipUsOpen)).toBe("Block entries Mon–Fri 08:00–12:00 · New York");
    expect(
      describeSchedule({
        mode: "allow",
        timezone: "UTC",
        windows: [
          { days: [6, 7], start: "00:00", end: "24:00" },
          { days: [1], start: "22:00", end: "02:00" },
        ],
      }),
    ).toBe("Allow entries only Sat–Sun all day; Mon 22:00–02:00 · UTC");
  });

  it("matches presets; the weekdays preset in the system timezone", () => {
    for (const p of SCHEDULE_PRESETS) expect(matchPreset(p.build("Asia/Dubai"), "Asia/Dubai")?.id).toBe(p.id);
    expect(matchPreset(SCHEDULE_PRESETS.find((p) => p.id === "weekdays")!.build("UTC"), "Asia/Dubai")).toBeNull();
    expect(matchPreset({ ...skipUsOpen, timezone: "UTC" }, "UTC")).toBeNull();
    expect(
      matchPreset({ ...skipUsOpen, windows: [{ days: [5, 4, 3, 2, 1], start: "08:00", end: "12:00" }] }, "UTC")?.id,
    ).toBe("skip-us-open");
  });

  it("status never throws and flags unusable schedules", () => {
    expect(scheduleStatus(undefined, 0)).toBeNull();
    expect(scheduleStatus(null, 0)).toBeNull();
    expect(scheduleStatus({ ...skipUsOpen, timezone: "Mars/Olympus" }, 0)).toEqual({
      state: "invalid",
      until: null,
      reason: "Unknown timezone",
    });
    expect(scheduleStatus(skipUsOpen, utc("2026-10-05T13:00:00"))).toEqual({
      state: "blocked",
      until: utc("2026-10-05T16:00:00"),
    });
  });

  it("normalises: days sorted, end 00:00 → 24:00, idempotent", () => {
    const n = normalizeSchedule({
      mode: "block",
      timezone: "America/New_York",
      windows: [{ days: [3, 1], start: "20:00", end: "00:00" }],
    });
    expect(n).toEqual({
      mode: "block",
      timezone: "America/New_York",
      windows: [{ days: [1, 3], start: "20:00", end: "24:00" }],
    });
    expect(normalizeSchedule(n)).toEqual(n);
    const t = utc("2026-10-05T23:30:00");
    expect(isOpenAt(n, t)).toBe(isOpenAt({ ...n, windows: [{ days: [1, 3], start: "20:00", end: "00:00" }] }, t));
    expect(sameSchedule(n, { ...n, windows: [{ days: [3, 1], start: "20:00", end: "00:00" }] })).toBe(true);
    expect(sameSchedule(undefined, undefined)).toBe(true);
    expect(sameSchedule(n, undefined)).toBe(false);
  });
});
