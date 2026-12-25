import { SCHEDULE_PRESETS, type TradingSchedule } from "@astra/shared";
import { describe, expect, it } from "vitest";
import {
  addWindow,
  customSeed,
  isOvernight,
  MAX_WINDOWS,
  nextOffsetChange,
  normalizeTimeText,
  presetHours,
  presetIdOf,
  previewRows,
  removeWindow,
  scheduleErrors,
  statusText,
  stretchLabel,
  timezoneAliases,
  timezoneOptions,
  toggleDay,
} from "./model";

/* Schedule editor model. Instants are UTC; 2026-10-08 is a Thursday, New York is on EDT (UTC−4). */

const T = (iso: string) => Date.parse(iso);
const skipUsOpen = SCHEDULE_PRESETS.find((p) => p.id === "skip-us-open")!;
const usOpen = skipUsOpen.build("UTC");

describe("time text", () => {
  it.each([
    ["9", false, "09:00"],
    ["930", false, "09:30"],
    ["0930", false, "09:30"],
    ["9:5", false, "09:05"],
    [" 17.45 ", false, "17:45"],
    ["24", true, "24:00"],
    ["24:00", true, "24:00"],
    ["0", true, "00:00"],
  ])("%j → %j", (text, isEnd, out) => {
    expect(normalizeTimeText(text, isEnd)).toBe(out);
  });

  it("leaves what it can't read for the schema to report", () => {
    expect(normalizeTimeText("24", false)).toBe("24");
    expect(normalizeTimeText("25:00", true)).toBe("25:00");
    expect(normalizeTimeText("9:75", false)).toBe("9:75");
    expect(normalizeTimeText("noon", false)).toBe("noon");
  });
});

describe("edits", () => {
  it("seeds a custom schedule per mode in the given zone", () => {
    expect(customSeed("block", "Europe/Moscow")).toEqual({
      mode: "block",
      timezone: "Europe/Moscow",
      windows: [{ days: [1, 2, 3, 4, 5], start: "12:00", end: "13:00" }],
    });
    expect(customSeed("allow", "UTC").windows[0]).toMatchObject({ start: "09:00", end: "17:00" });
  });

  it("names the preset, or custom once edited", () => {
    expect(presetIdOf(usOpen, "UTC")).toBe("skip-us-open");
    expect(presetIdOf(SCHEDULE_PRESETS.find((p) => p.id === "weekdays")!.build("Asia/Tokyo"), "Asia/Tokyo")).toBe(
      "weekdays",
    );
    expect(presetIdOf(toggleDay(usOpen, 0, 6), "UTC")).toBe("custom");
    expect(presetIdOf({ ...usOpen, mode: "allow" }, "UTC")).toBe("custom");
  });

  it("toggles days in order", () => {
    expect(toggleDay(usOpen, 0, 6).windows[0]!.days).toEqual([1, 2, 3, 4, 5, 6]);
    expect(toggleDay(usOpen, 0, 1).windows[0]!.days).toEqual([2, 3, 4, 5]);
  });

  it("adds up to 8 windows and keeps at least one", () => {
    let s: TradingSchedule = usOpen;
    for (let i = 0; i < 10; i++) s = addWindow(s);
    expect(s.windows).toHaveLength(MAX_WINDOWS);
    expect(s.windows[1]).toEqual({ days: [1, 2, 3, 4, 5], start: "12:00", end: "13:00" });
    expect(removeWindow(usOpen, 0)).toBe(usOpen);
    expect(removeWindow(addWindow(usOpen), 0).windows).toHaveLength(1);
  });

  it("flags windows that run into the next day", () => {
    expect(isOvernight({ days: [5], start: "22:00", end: "02:00" })).toBe(true);
    expect(isOvernight({ days: [5], start: "22:00", end: "24:00" })).toBe(false);
    expect(isOvernight({ days: [5], start: "22:00", end: "00:00" })).toBe(false);
    expect(isOvernight({ days: [5], start: "08:00", end: "12:00" })).toBe(false);
    expect(isOvernight({ days: [5], start: "8", end: "2" })).toBe(false);
  });
});

describe("preset hours", () => {
  const now = T("2026-10-08T00:00:00Z");

  it("shows UTC and your hours, and the coming DST shift", () => {
    const h = presetHours(skipUsOpen, "UTC", now, "Europe/Moscow");
    expect(h.utc).toBe("12:00–16:00");
    expect(h.local).toBe("15:00–19:00");
    // New York leaves daylight saving on Nov 1, dated in New York whatever the browser's zone.
    expect(h.dst).toBe("Follows New York daylight saving — shifts by 1 h on Nov 1");
  });

  it("has no DST note for a zone without one, and no hours for unanchored presets", () => {
    expect(
      presetHours(
        SCHEDULE_PRESETS.find((p) => p.id === "asia-session")!,
        "UTC",
        now,
        "UTC",
      ),
    ).toEqual({
      utc: "00:00–06:00",
      local: "00:00–06:00",
    });
    expect(
      presetHours(
        SCHEDULE_PRESETS.find((p) => p.id === "weekdays")!,
        "UTC",
        now,
      ),
    ).toEqual({});
  });

  it("finds the offset change to the hour", () => {
    const c = nextOffsetChange("America/New_York", now)!;
    expect(c.delta).toBe(-60);
    expect(Math.abs(c.at - T("2026-11-01T06:00:00Z"))).toBeLessThanOrEqual(3_600_000);
    expect(nextOffsetChange("Asia/Tokyo", now)).toBeNull();
  });
});

describe("week preview", () => {
  const now = T("2026-10-08T14:00:00Z"); // Thu 10:00 New York

  it("draws the edited windows in the schedule's zone", () => {
    const rows = previewRows(usOpen, "America/New_York", now);
    expect(rows.map((r) => r.label)).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
    expect(rows[0]!.from).toBe(T("2026-10-05T04:00:00Z"));
    const marked = rows[0]!.segments.filter((s) => s.marked);
    expect(marked).toHaveLength(1);
    expect(marked[0]!.left).toBeCloseTo((8 / 24) * 100);
    expect(marked[0]!.width).toBeCloseTo((4 / 24) * 100);
    expect(marked[0]!.open).toBe(false);
    expect(rows[5]!.segments.filter((s) => s.marked)).toEqual([]);
    expect(rows[3]!.now).toBeCloseTo((10 / 24) * 100);
    expect(rows.filter((r) => r.now !== undefined)).toHaveLength(1);
  });

  it("shifts to another zone, from real instants", () => {
    const rows = previewRows(usOpen, "UTC", now);
    const m = rows[0]!.segments.find((s) => s.marked)!;
    expect(m.left).toBeCloseTo((12 / 24) * 100);
    expect(stretchLabel(m.from, m.to, "UTC")).toBe("Mon 12:00–16:00");
    expect(stretchLabel(m.from, m.to, "America/New_York")).toBe("Mon 08:00–12:00");
  });

  it("marks allowed time in allow mode", () => {
    const allow: TradingSchedule = {
      mode: "allow",
      timezone: "UTC",
      windows: [{ days: [1], start: "22:00", end: "24:00" }],
    };
    const m = previewRows(allow, "UTC", now)[0]!.segments.filter((s) => s.marked);
    expect(m).toHaveLength(1);
    expect(m[0]!.open).toBe(true);
    expect(stretchLabel(m[0]!.from, m[0]!.to, "UTC")).toBe("Mon 22:00–24:00");
  });

  it("is empty for a schedule that doesn't compute", () => {
    expect(previewRows({ ...usOpen, timezone: "Mars/Olympus" }, "UTC", now)).toEqual([]);
  });
});

describe("timezone options", () => {
  it("pins browser and account default, then UTC and the market zones", () => {
    const { pinned, all } = timezoneOptions("Europe/Moscow", "Europe/Berlin", T("2026-10-08T00:00:00Z"));
    expect(pinned.map((o) => [o.tz, o.note])).toEqual([
      ["Europe/Berlin", "Browser"],
      ["Europe/Moscow", "Account default"],
      ["UTC", undefined],
      ["America/New_York", undefined],
      ["Europe/London", undefined],
      ["Asia/Tokyo", undefined],
    ]);
    expect(pinned[3]!.label).toBe("New York · America/New_York · UTC−4");
    expect(all.some((o) => o.tz === "America/New_York")).toBe(false);
  });

  it("merges browser and account default when equal, and skips an unknown zone", () => {
    expect(timezoneOptions("UTC", "UTC", 0).pinned[0]).toMatchObject({
      tz: "UTC",
      note: "Browser · account default",
    });
    expect(timezoneOptions("Nowhere/Land", "UTC", 0).pinned.map((o) => o.tz)).not.toContain("Nowhere/Land");
  });
});

describe("status text", () => {
  // The times after "from" / "block" are in the test process' zone, so only the wording is pinned.
  it("reads 'Now' for a running bot and 'If running now' otherwise", () => {
    const inside = T("2026-10-08T13:00:00Z"); // 09:00 New York — blocked
    const outside = T("2026-10-08T17:00:00Z"); // 13:00 New York — allowed
    expect(statusText(usOpen, inside, true)).toMatch(/^Now: entries blocked · allowed from /);
    expect(statusText(usOpen, outside, false)).toMatch(/^If running now: entries allowed · next block /);
  });

  it("is silent while the schedule is invalid", () => {
    expect(statusText({ ...usOpen, windows: [] }, 0, true)).toBeNull();
  });
});

describe("schedule errors", () => {
  it("is empty for no schedule or a valid one", () => {
    expect(scheduleErrors(null)).toBeUndefined();
    expect(scheduleErrors(undefined)).toBeUndefined();
    expect(scheduleErrors(usOpen)).toBeUndefined();
  });

  it("nests issues like react-hook-form, first message per field", () => {
    const e = scheduleErrors({
      mode: "sometimes" as never,
      timezone: "Mars/Olympus",
      windows: [usOpen.windows[0]!, { days: [], start: "9", end: "x" }],
    })!;
    expect(e.mode?.message).toBeTruthy();
    expect(e.timezone?.message).toBe("Unknown timezone");
    expect(e.windows?.[0]).toBeUndefined();
    expect(e.windows?.[1]).toEqual({
      days: { message: "Pick at least one day" },
      start: { message: "Use HH:MM" },
      end: { message: "Use HH:MM" },
    });
  });

  it("puts list-level issues on windows", () => {
    expect(scheduleErrors({ ...usOpen, windows: [] })?.windows?.message).toBe("Add at least one window");
    const always = {
      ...usOpen,
      windows: [{ days: [1, 2, 3, 4, 5, 6, 7], start: "00:00", end: "24:00" }],
    };
    expect(scheduleErrors(always)?.windows?.message).toBe("The schedule never allows new entries");
    expect(
      scheduleErrors({ ...usOpen, windows: [{ days: [1], start: "10:00", end: "10:00" }] })?.windows?.[0]?.end?.message,
    ).toBe("Start and end are the same");
  });
});

describe("timezone aliases", () => {
  it("finds a zone by its old or new name", () => {
    expect(timezoneAliases("Asia/Kolkata")).toEqual(expect.arrayContaining(["Asia/Calcutta", "Calcutta"]));
    expect(timezoneAliases("Asia/Calcutta")).toEqual(expect.arrayContaining(["Asia/Kolkata", "Kolkata"]));
    expect(timezoneAliases("Europe/Kyiv")).toEqual(expect.arrayContaining(["Kiev"]));
    expect(timezoneAliases("Asia/Ho_Chi_Minh")).toEqual(expect.arrayContaining(["Saigon"]));
    expect(timezoneAliases("Europe/Berlin")).toEqual([]);
  });
});
