import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { ReplayRecord } from "../../venues/sim/replay/records.js";
import { klineCsv, klineFile, klineFrames } from "./binance.js";
import { bookFrames, chainlinkFrames, TWAP_WINDOW_SEC, twapAt, tradeFrames, type Span } from "./convert.js";
import {
  eventSlug,
  seriesRecord,
  WINDOW_MS,
  windowEvent,
  windowInfo,
  windowRecords,
  type WindowInfo,
} from "./gamma.js";
import { cacheState, mapLimit, writeAtomic } from "./http.js";
import { readParquet, type Row } from "./parquet.js";
import type { Telonex, TelonexChannel, TelonexIdent } from "./telonex.js";

/**
 * A backtest dataset: the replay records of one 15-minute Up/Down series over a range of UTC days,
 * prepared once into the cache and streamed from there by hour.
 *
 *   {cache}/replay/{asset}/windows-{book}-{step}ms/{slug}.ndjson.gz   Gamma + market frames of one window
 *   {cache}/replay/{asset}/windows-{book}-{step}ms/{slug}.json         its `WindowMeta`
 *   {cache}/replay/{asset}/polybolt/{date}.ndjson.gz   Chainlink → PolyBolt frames of a day
 *   {cache}/replay/{asset}/binance/{date}.ndjson.gz    1 s klines → bookTicker frames of a day
 *
 * A window's market frames cover [start − PRE_MS, resolution + 5 s]; it is listed on Gamma LIST_LEAD_MS before
 * its start. Days are prepared independently and never re-fetched, so a month can be filled in pieces.
 */

export const ASSETS = { btc: "10192", eth: "10191", sol: "10423", xrp: "10422" } as const;
export type Asset = keyof typeof ASSETS;

const PRE_MS = 15 * 60_000;
const LIST_LEAD_MS = 20 * 60_000;
const RESOLVE_FALLBACK_MS = 3 * 60_000;
/** A run goes on this long after its last window ends (resolution comes ~1–3 min after the end). */
export const TAIL_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export interface DatasetSpec {
  cacheDir: string;
  asset: Asset;
  /** Start, UTC: `YYYY-MM-DD` (midnight) or `YYYY-MM-DDTHH:MM`. */
  from: string;
  /** End (exclusive), the same forms. Windows starting in [from, to) are prepared. */
  to: string;
  /** Book channel (default `book_snapshot_5`). */
  book?: TelonexChannel;
  /** Book changes are coalesced to one frame per token per this many ms (default 100; 0 keeps every row). */
  bookStepMs?: number;
}

export interface WindowMeta extends WindowInfo {
  /** Market frames in the window file (0: Telonex had no data). */
  bookFrames: number;
  tradeFrames: number;
  /** The 60 s TWAP (8 dp) at the start / end from the Chainlink ticks (filled by `checkResolutions`). */
  twapStart?: string | null;
  twapEnd?: string | null;
  /** Winner implied by the TWAPs (end ≥ start → 0 = Up), to compare with Gamma's. */
  twapWinner?: 0 | 1 | null;
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (date: string) => Date.parse(`${date}T00:00:00Z`);

/** `YYYY-MM-DD` / `YYYY-MM-DDTHH:MM[:SS]` (UTC) → ms. */
export function timeMs(s: string): number {
  const ms = Date.parse(/^\d{4}-\d\d-\d\d$/.test(s) ? `${s}T00:00:00Z` : /Z$/.test(s) ? s : `${s}Z`);
  if (!Number.isFinite(ms)) throw new Error(`bad time ${s} (YYYY-MM-DD or YYYY-MM-DDTHH:MM, UTC)`);
  return ms;
}

/** The UTC days touching [fromMs, toMs]. */
function daysOf(fromMs: number, toMs: number): string[] {
  const out: string[] = [];
  for (let t = dayMs(dayOf(fromMs)); t <= toMs; t += DAY_MS) out.push(dayOf(t));
  return out;
}

const root = (s: Pick<DatasetSpec, "cacheDir" | "asset">) => join(s.cacheDir, "replay", s.asset);
const DEFAULT_BOOK: TelonexChannel = "book_snapshot_5";
const DEFAULT_BOOK_STEP_MS = 100;
/** Window files depend on the book channel and step. */
const windowsDir = (s: DatasetSpec) =>
  join(root(s), `windows-${s.book ?? DEFAULT_BOOK}-${s.bookStepMs ?? DEFAULT_BOOK_STEP_MS}ms`);

async function writeRecords(path: string, records: readonly ReplayRecord[]): Promise<void> {
  await writeAtomic(path, gzipSync(records.map((r) => JSON.stringify(r)).join("\n")));
}

async function readRecords(path: string): Promise<ReplayRecord[]> {
  const text = gunzipSync(await readFile(path)).toString("utf8");
  return text ? text.split("\n").map((l) => JSON.parse(l) as ReplayRecord) : [];
}

/** `push(...xs)` without the argument-count limit (a day of rows is 10⁵–10⁶). */
function append<T>(out: T[], xs: readonly T[]): void {
  for (const x of xs) out.push(x);
}

const byT = (a: ReplayRecord, b: ReplayRecord) => a.t - b.t;
const localUs = (r: Row) => (r.local_timestamp_us ?? r.timestamp_us) as bigint | number;
const sortRows = (rows: Row[]) => rows.sort((a, b) => (localUs(a) < localUs(b) ? -1 : localUs(a) > localUs(b) ? 1 : 0));

export type PrepareLog = (msg: string) => void;

/** Where the Telonex rows come from: the API (`telonexRows`), or rows in memory in tests. */
export interface RowSource {
  /** The rows of one asset-day; `null` when there are none. */
  rows(channel: TelonexChannel, date: string, id: TelonexIdent): Promise<Row[] | null>;
}

export const telonexRows = (tx: Telonex): RowSource => ({
  async rows(channel, date, id) {
    const path = await tx.file(channel, date, id);
    return path ? readParquet(path) : null;
  },
});

/* ---------------------------------------------------------------- windows */

async function readRows(
  src: RowSource,
  channel: TelonexChannel,
  slug: string,
  outcome: string,
  span: Span,
): Promise<Row[]> {
  const rows: Row[] = [];
  for (let d = dayMs(dayOf(span.fromMs)); d <= span.toMs; d += DAY_MS)
    append(rows, (await src.rows(channel, dayOf(d), { slug, outcome })) ?? []);
  return sortRows(rows);
}

async function prepareWindow(spec: DatasetSpec, src: RowSource, startMs: number): Promise<WindowMeta | null> {
  const slug = eventSlug(spec.asset, startMs);
  const dir = windowsDir(spec);
  const metaPath = join(dir, `${slug}.json`);
  if ((await cacheState(metaPath)) === "file") return JSON.parse(await readFile(metaPath, "utf8")) as WindowMeta;
  const ev = await windowEvent(spec.cacheDir, slug);
  const info = ev ? windowInfo(ev) : null;
  if (!ev || !info) return null;
  const span: Span = {
    fromMs: info.startMs - PRE_MS,
    toMs: (info.closedMs ?? info.endMs + RESOLVE_FALLBACK_MS) + 5_000,
  };
  const records = windowRecords(ev, info, info.startMs - LIST_LEAD_MS);
  let books = 0;
  let trades = 0;
  for (const outcome of info.outcomes) {
    const b = bookFrames(
      await readRows(src, spec.book ?? DEFAULT_BOOK, slug, outcome, span),
      span,
      spec.bookStepMs ?? DEFAULT_BOOK_STEP_MS,
    );
    const tr = tradeFrames(await readRows(src, "trades", slug, outcome, span), span);
    books += b.length;
    trades += tr.length;
    append(records, b);
    append(records, tr);
  }
  // The venue's `market` is the condition id.
  for (const r of records) if (r.source === "market") (r.msg as Record<string, unknown>).market = info.conditionId;
  records.sort(byT);
  const meta: WindowMeta = { ...info, bookFrames: books, tradeFrames: trades };
  await writeRecords(join(dir, `${slug}.ndjson.gz`), records);
  // Only a closed window is final; an open one is prepared again next time.
  if (ev.closed === true) await writeAtomic(metaPath, JSON.stringify(meta));
  return meta;
}

/* ---------------------------------------------------------------- reference feeds */

async function preparePolybolt(spec: DatasetSpec, src: RowSource, date: string): Promise<number | null> {
  const path = join(root(spec), "polybolt", `${date}.ndjson.gz`);
  if ((await cacheState(path)) === "file") return -1;
  const assetId = `${spec.asset}usd`;
  const d = dayMs(date);
  const rows: Row[] = [];
  // The previous day's last minute seeds the TWAP of the first seconds.
  const seedFrom = BigInt(d - TWAP_WINDOW_SEC * 1000 - 5_000) * 1000n;
  append(
    rows,
    ((await src.rows("crypto_prices", dayOf(d - DAY_MS), { assetId })) ?? []).filter(
      (r) => BigInt(r.timestamp_us as bigint) >= seedFrom,
    ),
  );
  const cur = await src.rows("crypto_prices", date, { assetId });
  if (!cur) return null;
  append(rows, cur);
  const frames = chainlinkFrames(rows, assetId, { fromMs: d, toMs: d + DAY_MS - 1 });
  await writeRecords(path, frames);
  return frames.length;
}

async function prepareBinance(spec: DatasetSpec, date: string): Promise<number | null> {
  const path = join(root(spec), "binance", `${date}.ndjson.gz`);
  if ((await cacheState(path)) === "file") return -1;
  const symbol = `${spec.asset.toUpperCase()}USDT`;
  const zip = await klineFile(spec.cacheDir, symbol, date);
  if (!zip) return null;
  const frames = klineFrames(await klineCsv(zip), symbol);
  await writeRecords(path, frames);
  return frames.length;
}

/* ---------------------------------------------------------------- prepare */

export interface PrepareResult {
  windows: WindowMeta[];
  missingWindows: string[];
  polyboltDays: Record<string, number | null>;
  binanceDays: Record<string, number | null>;
}

/**
 * Fills the cache for the spec's days. `telonex: false` does only the free parts (Gamma events and Binance
 * klines need no key) and writes no window files.
 */
export async function prepareDataset(
  spec: DatasetSpec,
  src: RowSource,
  o: { log?: PrepareLog; concurrency?: number; telonex?: boolean } = {},
): Promise<PrepareResult> {
  const log = o.log ?? (() => {});
  const withTelonex = o.telonex ?? true;
  const fromMs = timeMs(spec.from);
  const toMs = timeMs(spec.to);
  // Through the last window's resolution (possibly the next day).
  const feedDays = daysOf(fromMs, toMs + WINDOW_MS + RESOLVE_FALLBACK_MS);
  const res: PrepareResult = { windows: [], missingWindows: [], polyboltDays: {}, binanceDays: {} };

  for (const date of feedDays) {
    res.binanceDays[date] = await prepareBinance(spec, date);
    if (withTelonex) res.polyboltDays[date] = await preparePolybolt(spec, src, date);
    log(
      `feeds ${date}: binance ${fmtCount(res.binanceDays[date])}${withTelonex ? `, chainlink ${fmtCount(res.polyboltDays[date])}` : ""}`,
    );
  }

  const starts: number[] = [];
  for (let t = Math.ceil(fromMs / WINDOW_MS) * WINDOW_MS; t < toMs; t += WINDOW_MS) starts.push(t);
  let done = 0;
  const metas = await mapLimit(starts, o.concurrency ?? 6, async (s) => {
    const m = withTelonex ? await prepareWindow(spec, src, s) : await gammaOnly(spec, s);
    if (++done % 96 === 0 || done === starts.length) log(`windows ${done}/${starts.length}`);
    return m;
  });
  metas.forEach((m, i) => (m ? res.windows.push(m) : res.missingWindows.push(eventSlug(spec.asset, starts[i]!))));
  if (withTelonex) await checkResolutions(spec, res.windows);
  return res;
}

const fmtCount = (n: number | null | undefined) =>
  n === null || n === undefined ? "none" : n < 0 ? "cached" : `${n} frames`;

/** Without Telonex: only the Gamma event is fetched (the free part), nothing is written for the window. */
async function gammaOnly(spec: DatasetSpec, startMs: number): Promise<WindowMeta | null> {
  const ev = await windowEvent(spec.cacheDir, eventSlug(spec.asset, startMs));
  const info = ev ? windowInfo(ev) : null;
  return info ? { ...info, bookFrames: 0, tradeFrames: 0 } : null;
}

/** Fills each window's TWAP start / end and the winner they imply (a check of the TWAP rule against Gamma). */
async function checkResolutions(spec: DatasetSpec, windows: WindowMeta[]): Promise<void> {
  const byDay = new Map<string, WindowMeta[]>();
  for (const w of windows) {
    if (w.twapStart !== undefined || w.closedMs === null) continue;
    for (const d of new Set([dayOf(w.startMs), dayOf(w.endMs)])) byDay.set(d, [...(byDay.get(d) ?? []), w]);
  }
  const partial = new Map<WindowMeta, { s?: bigint | null; e?: bigint | null }>();
  for (const [date, ws] of byDay) {
    const path = join(root(spec), "polybolt", `${date}.ndjson.gz`);
    if ((await cacheState(path)) !== "file") continue;
    const frames = await readRecords(path);
    for (const w of ws) {
      const p = partial.get(w) ?? {};
      if (dayOf(w.startMs) === date) p.s = twapAt(frames, w.startMs);
      if (dayOf(w.endMs) === date || dayOf(w.endMs - 1) === date) p.e = twapAt(frames, w.endMs) ?? p.e;
      partial.set(w, p);
    }
  }
  for (const [w, p] of partial) {
    w.twapStart = p.s?.toString() ?? null;
    w.twapEnd = p.e?.toString() ?? null;
    w.twapWinner = p.s != null && p.e != null ? (p.e >= p.s ? 0 : 1) : null;
    await writeAtomic(join(windowsDir(spec), `${w.slug}.json`), JSON.stringify(w));
  }
}

/* ---------------------------------------------------------------- reading */

/** The prepared windows of a spec (their meta), in start order. */
export async function datasetWindows(spec: DatasetSpec): Promise<WindowMeta[]> {
  const dir = windowsDir(spec);
  const names = await readdir(dir).catch(() => [] as string[]);
  const from = timeMs(spec.from);
  const to = timeMs(spec.to);
  const out: WindowMeta[] = [];
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const m = JSON.parse(await readFile(join(dir, n), "utf8")) as WindowMeta;
    if (m.startMs >= from && m.startMs < to) out.push(m);
  }
  return out.sort((a, b) => a.startMs - b.startMs);
}

/**
 * The records of a run in hourly batches, merged from the cached windows and day files: the windows starting in
 * [fromMs, toMs) (a run never sees a window of the next period, so train and holdout stay apart), and the feeds
 * until `endMs` (default `toMs` + `TAIL_MS`, time for the last window to resolve). Only the day files of the
 * current day and the windows overlapping the current hour are in memory.
 */
export async function* datasetRecords(
  spec: DatasetSpec,
  fromMs: number,
  toMs: number,
  endMs = toMs + TAIL_MS,
): AsyncGenerator<ReplayRecord[]> {
  const iso = (ms: number) => new Date(ms).toISOString();
  const windows = await datasetWindows({ ...spec, from: iso(fromMs), to: iso(toMs) });
  const spanOf = (w: WindowMeta) => ({
    from: w.startMs - LIST_LEAD_MS,
    to: (w.closedMs ?? w.endMs + RESOLVE_FALLBACK_MS) + 5_000,
  });
  const loaded = new Map<string, ReplayRecord[]>();
  const days = new Map<string, ReplayRecord[]>();
  const dayFile = async (kind: "polybolt" | "binance", date: string) => {
    const key = `${kind}/${date}`;
    let r = days.get(key);
    if (!r) {
      const path = join(root(spec), kind, `${date}.ndjson.gz`);
      r = (await cacheState(path)) === "file" ? await readRecords(path) : [];
      days.set(key, r);
    }
    return r;
  };
  const series = windows.find((w) => w.series)?.series;
  let first = true;
  // Batches end on the hour, so one never spans two day files (a period may start at any minute).
  for (let h = fromMs, hEnd: number; h < endMs; h = hEnd) {
    hEnd = Math.min((Math.floor(h / HOUR_MS) + 1) * HOUR_MS, endMs);
    const date = dayOf(h);
    for (const k of days.keys()) if (!k.endsWith(date)) days.delete(k);
    const batch: ReplayRecord[] = [];
    if (first && series) batch.push(seriesRecord(series, fromMs));
    for (const kind of ["polybolt", "binance"] as const)
      for (const r of await dayFile(kind, date)) if (r.t >= h && r.t < hEnd) batch.push(r);
    for (const w of windows) {
      const s = spanOf(w);
      if (s.to < h || s.from >= hEnd) {
        if (s.to < h) loaded.delete(w.slug);
        continue;
      }
      let recs = loaded.get(w.slug);
      if (!recs) {
        const path = join(windowsDir(spec), `${w.slug}.ndjson.gz`);
        recs = (await cacheState(path)) === "file" ? await readRecords(path) : [];
        loaded.set(w.slug, recs);
      }
      // The first batch also carries what came before the run (listings of windows in progress).
      for (const r of recs) if (r.t < hEnd && (r.t >= h || first)) batch.push(r);
    }
    first = false;
    yield batch.sort(byT);
  }
}
