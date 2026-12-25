import { PAGE_LIMIT_MAX, type Page } from "@astra/shared";
import { describe, expect, it, vi } from "vitest";
import { csvCell, fetchAllPages } from "./export";

describe("csvCell", () => {
  it("prefixes cells a spreadsheet would evaluate as a formula", () => {
    for (const v of ["=1+1", "+cmd", "-2+3", "@SUM(A1)", "\t=1", "\r=1", "＝1+1", "＋1", "－1", "＠A1"]) {
      expect(csvCell(v).replace(/^"|"$/g, "").startsWith("'")).toBe(true);
    }
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell("\n=1")).toBe(`"'\n=1"`);
  });

  it("leaves numbers and decimal strings untouched", () => {
    expect(csvCell(-12.5)).toBe("-12.5");
    expect(csvCell(10n)).toBe("10");
    expect(csvCell("-12.5")).toBe("-12.5");
    expect(csvCell("-0.000001")).toBe("-0.000001");
    expect(csvCell("-1.1234567")).toBe("-1.1234567");
    expect(csvCell("-1.12345678")).toBe("-1.12345678");
    expect(csvCell("42")).toBe("42");
    // Not a plain number → treated as text.
    expect(csvCell("-1.123456789")).toBe("'-1.123456789");
    expect(csvCell("-1e5")).toBe("'-1e5");
  });

  it("quotes commas, quotes and newlines", () => {
    expect(csvCell("a,b")).toBe(`"a,b"`);
    expect(csvCell(`say "hi"`)).toBe(`"say ""hi"""`);
    expect(csvCell("line1\nline2")).toBe(`"line1\nline2"`);
    expect(csvCell("cr\rhere")).toBe(`"cr\rhere"`);
    expect(csvCell("plain")).toBe("plain");
  });

  it("renders empty values and objects", () => {
    expect(csvCell(undefined)).toBe("");
    expect(csvCell(null)).toBe("");
    expect(csvCell({ a: 1 })).toBe(`"{""a"":1}"`);
  });
});

describe("fetchAllPages", () => {
  const pages = (map: Record<string, Page<number>>) =>
    vi.fn(async (q: { cursor?: string; limit: number }) => map[q.cursor ?? ""]!);

  it("reads every page with the max page size", async () => {
    const fetchPage = pages({
      "": { items: [1, 2], nextCursor: "A" },
      A: { items: [3], nextCursor: "B" },
      B: { items: [4], nextCursor: null },
    });
    await expect(fetchAllPages(fetchPage)).resolves.toEqual([1, 2, 3, 4]);
    expect(fetchPage.mock.calls.map(([q]) => q)).toEqual([
      { cursor: undefined, limit: PAGE_LIMIT_MAX },
      { cursor: "A", limit: PAGE_LIMIT_MAX },
      { cursor: "B", limit: PAGE_LIMIT_MAX },
    ]);
  });

  it("throws on a cursor cycle (A → B → A)", async () => {
    const fetchPage = pages({
      "": { items: [1], nextCursor: "A" },
      A: { items: [2], nextCursor: "B" },
      B: { items: [3], nextCursor: "A" },
    });
    await expect(fetchAllPages(fetchPage)).rejects.toThrow(/repeated a page cursor/);
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it("throws past the page cap", async () => {
    let i = 0;
    const fetchPage = vi.fn(async () => ({ items: [i], nextCursor: `c${++i}` }));
    await expect(fetchAllPages(fetchPage, { maxPages: 5 })).rejects.toThrow(/more than 5 pages/);
    expect(fetchPage).toHaveBeenCalledTimes(5);
  });

  it("throws past the row cap", async () => {
    let i = 0;
    const fetchPage = vi.fn(async () => ({ items: [1, 2, 3], nextCursor: `c${++i}` }));
    await expect(fetchAllPages(fetchPage, { maxRows: 7 })).rejects.toThrow(/more than 7 rows/);
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it("propagates a rejected page", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ items: [1], nextCursor: "A" })
      .mockRejectedValueOnce(new Error("boom"));
    await expect(fetchAllPages(fetchPage)).rejects.toThrow("boom");
  });
});
