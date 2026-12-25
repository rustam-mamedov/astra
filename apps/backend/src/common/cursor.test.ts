import { PAGE_LIMIT_DEFAULT, PAGE_LIMIT_MAX } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { clampLimit, decodeCursor, encodeCursor, toPage } from "./cursor.js";

const ID = "01a0da6e-619a-7537-abe2-54e081f95c02";

describe("cursor codec", () => {
  it("round-trips microsecond timestamps", () => {
    const c = { ts: "2026-09-25T12:00:00.123456Z", id: ID };
    const raw = encodeCursor(c);
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(raw)).toEqual(c);
  });

  it.each([
    "",
    "not base64!",
    Buffer.from("{}").toString("base64url"),
    Buffer.from(JSON.stringify(["2026-01-01", ID])).toString("base64url"),
    Buffer.from(JSON.stringify(["2026-09-25T12:00:00Z", "nope"])).toString("base64url"),
    Buffer.from(JSON.stringify(["2026-13-45T12:00:00Z", ID])).toString("base64url"),
    // Dates that `Date` accepts and Postgres does not.
    Buffer.from(JSON.stringify(["2026-02-30T12:00:00Z", ID])).toString("base64url"),
    Buffer.from(JSON.stringify(["0000-01-01T00:00:00Z", ID])).toString("base64url"),
    Buffer.from(JSON.stringify(["2026-09-25T12:00:00Z", ID, 1])).toString("base64url"),
    "a".repeat(600),
  ])("rejects %j with VALIDATION", (raw) => {
    expect(() => decodeCursor(raw)).toThrowError(
      expect.objectContaining({ code: "VALIDATION", message: "Invalid cursor" }),
    );
  });
});

describe("paging", () => {
  it("clamps limits", () => {
    expect(clampLimit(undefined)).toBe(PAGE_LIMIT_DEFAULT);
    expect(clampLimit(0)).toBe(1);
    expect(clampLimit(10_000)).toBe(PAGE_LIMIT_MAX);
  });

  it("builds a page from limit + 1 rows", () => {
    const rows = [1, 2, 3].map((n) => ({ ts: `2026-09-25T12:00:0${n}Z`, id: ID, n }));
    const page = toPage(
      rows,
      2,
      (r) => ({ ts: r.ts, id: r.id }),
      (r) => r.n,
    );
    expect(page.items).toEqual([1, 2]);
    expect(decodeCursor(page.nextCursor as string).ts).toBe("2026-09-25T12:00:02Z");
    expect(
      toPage(
        rows,
        3,
        (r) => r,
        (r) => r.n,
      ).nextCursor,
    ).toBeNull();
    expect(
      toPage(
        [],
        3,
        (r: (typeof rows)[number]) => r,
        (r) => r.n,
      ),
    ).toEqual({ items: [], nextCursor: null });
  });
});
