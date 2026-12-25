import { readFile } from "node:fs/promises";

/** Nearest integer (half up) for times, ids and PRNG draws — never money (amounts are bigint). */
export const nearest = (x: number): number => Math.floor(x + 0.5);

/**
 * Replay records: one NDJSON line per venue message, `{t, source, msg}` — `t` is the unix ms
 * the message was received (recorder) or is due (generator), `msg` is the frame as the venue sends it:
 *
 * - `market`   — a market WS event (`book`, `price_change`, `last_trade_price`, `tick_size_change`,
 *                `best_bid_ask`, `new_market`, `market_resolved`) or an array of them;
 * - `polybolt` — a PolyBolt data envelope `{v, channel, seq, ts, snapshot?, payload}` (the server re-sequences
 *                per connection; a `snapshot` record only refreshes the history sent on subscribe);
 * - `binance`  — a combined-stream frame `{stream, data}` (or the bare `data`);
 * - `gamma`    — an upsert of a Gamma object `{type: "market" | "event" | "series", data}` as Gamma returns it;
 *                the HTTP endpoints answer from the objects seen so far.
 *
 * Rebasing maps every time field to the wall clock of the replay and shifts the unix-seconds suffix of slugs
 * (`btc-updown-15m-1790376300`) by a multiple of the series interval, so series math still applies.
 */

export type ReplaySource = "market" | "polybolt" | "binance" | "gamma";

const REPLAY_SOURCES: readonly ReplaySource[] = ["market", "polybolt", "binance", "gamma"];

export interface ReplayRecord {
  t: number;
  source: ReplaySource;
  msg: unknown;
}

/** Parses NDJSON; blank lines are skipped, anything else malformed throws with its line number. */
export function parseReplay(text: string): ReplayRecord[] {
  const out: ReplayRecord[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let r: unknown;
    try {
      r = JSON.parse(line);
    } catch (e) {
      throw new Error(`replay line ${i + 1}: ${(e as Error).message}`, { cause: e });
    }
    const rec = r as Partial<ReplayRecord>;
    if (!rec || typeof rec !== "object" || typeof rec.t !== "number" || !Number.isFinite(rec.t))
      throw new Error(`replay line ${i + 1}: missing t`);
    if (!REPLAY_SOURCES.includes(rec.source as ReplaySource))
      throw new Error(`replay line ${i + 1}: bad source ${String(rec.source)}`);
    out.push({ t: rec.t, source: rec.source!, msg: rec.msg });
  }
  // Stable: records of the same ms keep their file order.
  return out
    .map((r, i) => [r, i] as const)
    .sort((a, b) => a[0].t - b[0].t || a[1] - b[1])
    .map(([r]) => r);
}

export async function readReplayFile(path: string): Promise<ReplayRecord[]> {
  return parseReplay(await readFile(path, "utf8"));
}

export const toNdjson = (records: readonly ReplayRecord[]): string =>
  records.map((r) => JSON.stringify(r)).join("\n") + "\n";

/* ---------------------------------------------------------------- rebasing */

export interface Rebase {
  /** Fixture unix ms → replay unix ms. */
  time: (ms: number) => number;
  /** Added to the unix-seconds suffix of slugs. */
  slugShiftSec: number;
  /** Added to Binance update / aggregate trade ids (keeps them increasing across loops). */
  idShift: bigint;
}

/** Unix-ms fields (numbers or digit strings; values below 1e11 are taken as seconds). */
const TIME_KEYS = new Set(["timestamp", "ts", "received_at", "E", "T"]);
/** ISO-8601 fields of Gamma objects. */
const ISO_KEYS = new Set([
  "startDate",
  "endDate",
  "eventStartTime",
  "startTime",
  "endTime",
  "closedTime",
  "createdAt",
  "updatedAt",
  "creationDate",
]);
/** Date-only (`YYYY-MM-DD`) companions of the ISO fields. */
const DAY_KEYS = new Set(["startDateIso", "endDateIso"]);
const SLUG_KEYS = new Set(["slug", "ticker"]);
const SLUG_SUFFIX = /-(\d{9,11})$/;

function shiftTime(v: unknown, rb: Rebase): unknown {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return v;
  const secs = n < 1e11;
  const out = secs ? nearest(rb.time(n * 1000) / 1000) : nearest(rb.time(n));
  return typeof v === "number" ? out : String(out);
}

function shiftIso(v: unknown, rb: Rebase, dayOnly: boolean): unknown {
  if (typeof v !== "string") return v;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) return v;
  const iso = new Date(nearest(rb.time(ms))).toISOString();
  return dayOnly ? iso.slice(0, 10) : iso;
}

function shiftSlug(v: unknown, shiftSec: number): unknown {
  if (typeof v !== "string" || shiftSec === 0) return v;
  return v.replace(SLUG_SUFFIX, (_, s: string) => `-${Number(s) + shiftSec}`);
}

function walk(v: unknown, rb: Rebase): unknown {
  if (Array.isArray(v)) return v.map((x) => walk(x, rb));
  if (!v || typeof v !== "object") return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (TIME_KEYS.has(k) && (typeof x === "number" || typeof x === "string")) out[k] = shiftTime(x, rb);
    else if (ISO_KEYS.has(k)) out[k] = shiftIso(x, rb, false);
    else if (DAY_KEYS.has(k)) out[k] = shiftIso(x, rb, true);
    else if (SLUG_KEYS.has(k)) out[k] = shiftSlug(x, rb.slugShiftSec);
    else out[k] = walk(x, rb);
  }
  return out;
}

function shiftId(v: unknown, by: bigint): unknown {
  if (by === 0n || (typeof v !== "number" && typeof v !== "string")) return v;
  const s = String(v);
  if (!/^\d+$/.test(s)) return v;
  const n = BigInt(s) + by;
  return typeof v === "number" && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n.toString();
}

/** A rebased deep copy of `msg`. */
export function rebaseMsg(source: ReplaySource, msg: unknown, rb: Rebase): unknown {
  const out = walk(msg, rb);
  if (source !== "binance" || !out || typeof out !== "object") return out;
  const frame = out as Record<string, unknown>;
  const data = (frame.data && typeof frame.data === "object" ? frame.data : frame) as Record<string, unknown>;
  if (data.e === "aggTrade") {
    for (const k of ["a", "f", "l"]) if (k in data) data[k] = shiftId(data[k], rb.idShift);
  } else if (data.u !== undefined) {
    data.u = shiftId(data.u, rb.idShift);
  }
  return out;
}

/** Largest Binance id in the records (the per-loop id shift is this + 1). */
export function maxBinanceId(records: readonly ReplayRecord[]): bigint {
  let max = 0n;
  for (const r of records) {
    if (r.source !== "binance" || !r.msg || typeof r.msg !== "object") continue;
    const f = r.msg as Record<string, unknown>;
    const d = (f.data && typeof f.data === "object" ? f.data : f) as Record<string, unknown>;
    for (const k of d.e === "aggTrade" ? ["a", "l"] : ["u"]) {
      const s = d[k] === undefined ? "" : String(d[k]);
      if (/^\d+$/.test(s) && BigInt(s) > max) max = BigInt(s);
    }
  }
  return max;
}
