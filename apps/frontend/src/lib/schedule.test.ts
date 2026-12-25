import { SCHEDULE_PRESETS } from "@astra/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clockIn,
  formatUtcOffset,
  formatWhen,
  localMidnight,
  scheduleDetail,
  timezoneLabel,
  tzOffsetMin,
} from "./schedule";

/* Display helpers. 2026-10-08 is a Thursday; New York shifts to EST on 2026-11-01. */

const T = (iso: string) => Date.parse(iso);
const usOpen = SCHEDULE_PRESETS.find((p) => p.id === "skip-us-open")!.build("UTC");

describe("offsets and labels", () => {
  it("reads a zone's offset at an instant", () => {
    expect(tzOffsetMin("America/New_York", T("2026-10-08T12:00:00Z"))).toBe(-240);
    expect(tzOffsetMin("America/New_York", T("2026-11-02T12:00:00Z"))).toBe(-300);
    expect(tzOffsetMin("Asia/Kolkata", 0)).toBe(330);
    expect(tzOffsetMin("UTC", T("2026-10-08T12:34:56Z"))).toBe(0);
  });

  it("formats offsets and labels", () => {
    expect(formatUtcOffset(0)).toBe("UTC");
    expect(formatUtcOffset(180)).toBe("UTC+3");
    expect(formatUtcOffset(-240)).toBe("UTC−4");
    expect(formatUtcOffset(330)).toBe("UTC+5:30");
    expect(timezoneLabel("America/New_York", T("2026-10-08T12:00:00Z"))).toBe("New York · America/New_York · UTC−4");
    expect(timezoneLabel("UTC", 0)).toBe("UTC");
  });

  it("finds local midnight, across a DST change", () => {
    expect(localMidnight(2026, 10, 8, "America/New_York")).toBe(T("2026-10-08T04:00:00Z"));
    expect(localMidnight(2026, 11, 1, "America/New_York")).toBe(T("2026-11-01T04:00:00Z"));
    expect(localMidnight(2026, 11, 2, "America/New_York")).toBe(T("2026-11-02T05:00:00Z"));
    expect(clockIn(T("2026-10-08T12:00:00Z"), "Europe/Moscow")).toBe("15:00");
  });
});

describe("relative time", () => {
  it("says today, tomorrow, a weekday or a date", () => {
    const now = new Date(2026, 9, 8, 10, 0).getTime();
    expect(formatWhen(new Date(2026, 9, 8, 16, 0).getTime(), now)).toBe("16:00");
    expect(formatWhen(new Date(2026, 9, 9, 8, 30).getTime(), now)).toBe("tomorrow 08:30");
    expect(formatWhen(new Date(2026, 9, 12, 9, 0).getTime(), now)).toBe("Mon 09:00");
    expect(formatWhen(new Date(2026, 9, 20, 9, 0).getTime(), now)).toBe("Oct 20, 09:00");
  });
});

describe("status detail", () => {
  afterEach(() => vi.useRealTimers());

  it("is empty without a schedule or while entries are allowed", () => {
    expect(scheduleDetail(undefined, 0)).toBeNull();
    expect(scheduleDetail(null, 0)).toBeNull();
    expect(scheduleDetail(usOpen, T("2026-10-08T17:00:00Z"))).toBeNull();
  });

  it("says until when entries are allowed again", () => {
    const now = T("2026-10-08T13:00:00Z");
    const d = scheduleDetail(usOpen, now)!;
    expect(d.tone).toBe("muted");
    const until = formatWhen(T("2026-10-08T16:00:00Z"), now);
    expect(d.text).toBe(`Blocked · until ${until}`);
    expect(d.label).toBe(`New entries blocked until ${until}`);
    expect(d.title).toBe(
      `New entries blocked until ${until} — outside the trading schedule: Block entries Mon–Fri 08:00–12:00 · New York. Open positions are still managed.`,
    );
  });

  it("flags a stored schedule that doesn't parse, without throwing", () => {
    const d = scheduleDetail({ ...usOpen, timezone: "Mars/Olympus" }, 0)!;
    expect(d.text).toBe("Schedule invalid");
    expect(d.label).toBe("Schedule invalid, new entries blocked");
    expect(d.tone).toBe("warn");
    expect(d.title).toContain("Unknown timezone");
    expect(scheduleDetail({ nonsense: true }, 0)?.tone).toBe("warn");
  });
});
