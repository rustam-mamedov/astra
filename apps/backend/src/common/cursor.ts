import { ApiError, PAGE_LIMIT_DEFAULT, PAGE_LIMIT_MAX } from "@astra/shared";
import { UUID_RE } from "./ids.js";

/** Keyset cursor: base64url of the JSON `[ts, id]` of the last item of the page. */
export interface Cursor {
  /**
   * ISO-8601 UTC timestamp with the full microsecond precision of Postgres (`…T12:00:00.123456Z`).
   * A millisecond `Date` would skip rows that differ only in microseconds.
   */
  ts: string;
  id: string;
}

const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify([c.ts, c.id]), "utf8").toString("base64url");
}

export function decodeCursor(raw: string): Cursor {
  const bad = () => new ApiError("VALIDATION", "Invalid cursor");
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(raw)) throw bad();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw bad();
  }
  if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") {
    throw bad();
  }
  const [ts, id] = parsed as [string, string];
  if (!TS_RE.test(ts) || !isRealTime(ts) || !UUID_RE.test(id)) throw bad();
  return { ts, id };
}

/** `Date` rolls `02-30` over to March and accepts year 0; Postgres rejects both. */
function isRealTime(ts: string): boolean {
  const d = new Date(ts);
  return !Number.isNaN(d.getTime()) && d.getUTCFullYear() > 0 && d.toISOString().slice(0, 19) === ts.slice(0, 19);
}

export function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return PAGE_LIMIT_DEFAULT;
  return Math.min(Math.max(1, Math.trunc(limit)), PAGE_LIMIT_MAX);
}

/**
 * Builds a page from `limit + 1` fetched rows: the extra row only signals that there is a next page.
 */
export function toPage<R, T>(
  rows: R[],
  limit: number,
  key: (r: R) => Cursor,
  map: (r: R) => T,
): { items: T[]; nextCursor: string | null } {
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows.at(-1);
  return {
    items: pageRows.map(map),
    nextCursor: hasMore && last !== undefined ? encodeCursor(key(last)) : null,
  };
}
