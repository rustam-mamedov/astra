/** CSV / JSON export via Blob, no libraries. */
import { PAGE_LIMIT_MAX, type Page } from "@astra/shared";

function download(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  clickLink(url, filename);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function clickLink(href: string, filename?: string) {
  const a = document.createElement("a");
  a.href = href;
  if (filename !== undefined) a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Starts a browser download of a server URL (same-origin, the session cookie goes along). */
export function downloadUrl(url: string) {
  clickLink(url, "");
}

/**
 * Leading characters a spreadsheet may treat as a formula (CSV injection): `= + - @`, their full-width
 * forms (`＝ ＋ － ＠`, normalised by some spreadsheets), and TAB / CR / LF.
 */
const FORMULA_START = /^[=+\-@\t\r\n\uFF1D\uFF0B\uFF0D\uFF20]/;
/** Plain decimal numbers (money `Dec`, prices, fractions up to 8 decimals): data, never a formula. */
const NUMBER_RE = /^-?\d+(\.\d{1,8})?$/;

/**
 * One CSV cell. Text cells that a spreadsheet would evaluate as a formula get a leading `'`;
 * numbers and decimal strings (`-12.5`, `-1.1234567`) are data and stay as they are.
 */
export function csvCell(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  let s = typeof v === "object" ? JSON.stringify(v) : String(v);
  if (FORMULA_START.test(s) && !NUMBER_RE.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function exportCsv<T extends object>(filename: string, rows: T[], columns?: (keyof T & string)[]) {
  const cols = columns ?? (rows[0] ? (Object.keys(rows[0]) as (keyof T & string)[]) : []);
  const lines = [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))];
  download(filename, lines.join("\n"), "text/csv;charset=utf-8");
}

export function exportJson(filename: string, data: unknown) {
  download(filename, JSON.stringify(data, null, 2), "application/json");
}

/** Hard limits of `fetchAllPages`: a runaway pagination fails clearly instead of exhausting memory. */
export const FETCH_ALL_MAX_PAGES = 200;
export const FETCH_ALL_MAX_ROWS = 100_000;

/**
 * Reads every page of a cursor-paginated endpoint (largest page size) until `nextCursor` is null.
 * Throws when the server returns a cursor it already returned (a cycle) or when the result would
 * exceed `maxPages` pages / `maxRows` rows.
 */
export async function fetchAllPages<T>(
  fetchPage: (q: { cursor?: string; limit: number }) => Promise<Page<T>>,
  limits: { maxPages?: number; maxRows?: number } = {},
): Promise<T[]> {
  const maxPages = limits.maxPages ?? FETCH_ALL_MAX_PAGES;
  const maxRows = limits.maxRows ?? FETCH_ALL_MAX_ROWS;
  const out: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let pages = 1; ; pages++) {
    const page = await fetchPage({ cursor, limit: PAGE_LIMIT_MAX });
    out.push(...page.items);
    if (out.length > maxRows) throw new Error(`more than ${maxRows.toLocaleString("en-US")} rows — narrow the filters`);
    if (page.nextCursor === null) return out;
    if (seen.has(page.nextCursor)) throw new Error("the server repeated a page cursor");
    if (pages >= maxPages) throw new Error(`more than ${maxPages} pages — narrow the filters`);
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}
