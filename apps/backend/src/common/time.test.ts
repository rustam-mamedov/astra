import { describe, expect, it } from "vitest";
import { isoMs, isValidTimezone, localDate, periodStart, startOfLocalDay } from "./time.js";

describe("time helpers", () => {
  it("validates IANA zones", () => {
    expect(isValidTimezone("Europe/Berlin")).toBe(true);
    expect(isValidTimezone("Mars/Base")).toBe(false);
    expect(isValidTimezone("")).toBe(false);
  });

  it("finds the local midnight", () => {
    expect(startOfLocalDay(new Date("2026-07-10T15:00:00Z"), "Europe/Berlin").toISOString()).toBe(
      "2026-07-09T22:00:00.000Z",
    );
    expect(startOfLocalDay(new Date("2026-01-10T15:00:00Z"), "Europe/Berlin").toISOString()).toBe(
      "2026-01-09T23:00:00.000Z",
    );
    expect(startOfLocalDay(new Date("2026-07-10T02:00:00Z"), "America/New_York").toISOString()).toBe(
      "2026-07-09T04:00:00.000Z",
    );
    expect(startOfLocalDay(new Date("2026-07-10T15:00:00Z"), "Nope/Zone").toISOString()).toBe(
      "2026-07-10T00:00:00.000Z",
    );
  });

  it("handles DST change days", () => {
    // Berlin switches to summer time on 2026-03-29 at 01:00 UTC: midnight was still CET (+1).
    expect(startOfLocalDay(new Date("2026-03-29T12:00:00Z"), "Europe/Berlin").toISOString()).toBe(
      "2026-03-28T23:00:00.000Z",
    );
    expect(startOfLocalDay(new Date("2026-10-25T12:00:00Z"), "Europe/Berlin").toISOString()).toBe(
      "2026-10-24T22:00:00.000Z",
    );
  });

  it("formats the local date and period start", () => {
    expect(localDate(new Date("2026-07-09T23:30:00Z"), "Europe/Berlin")).toBe("2026-07-10");
    expect(localDate(new Date("2026-07-09T23:30:00Z"), "UTC")).toBe("2026-07-09");
    const now = new Date("2026-07-10T12:00:00Z");
    expect(periodStart("24h", now)?.toISOString()).toBe("2026-07-09T12:00:00.000Z");
    expect(periodStart("all", now)).toBeNull();
  });
});

describe("isoMs", () => {
  it("is `toISOString` of the instant", () => {
    const now = Date.now();
    const cases = [
      0,
      1,
      9,
      10,
      99,
      100,
      999,
      1000,
      1001,
      now,
      now - 1,
      now + 999,
      253_402_300_799_999,
      253_402_300_800_000,
      -1,
      -86_400_001,
      1.5,
      8.64e15,
    ];
    // The same seconds again (cache hits), then seconds that share a slot (misses).
    for (let i = 0; i < 2000; i++)
      cases.push(now + i * 7, now + i * 8000 + (i % 1000), Math.floor(Math.random() * 4e12));
    for (const ms of cases) expect(isoMs(ms), String(ms)).toBe(new Date(ms).toISOString());
  });

  it("throws on NaN like `toISOString`", () => {
    expect(() => isoMs(Number.NaN)).toThrow(RangeError);
  });
});
