import { formatDec, parseDec, parseDecRound, REF_SCALE } from "@astra/shared";
import type { ReplayRecord } from "../../venues/sim/replay/records.js";
import { usToMs, type Row } from "./parquet.js";

/**
 * Telonex rows → replay records, in the venue's own wire shapes, so the production parsers read them:
 *
 * - book snapshots (`book_snapshot_5/25` flattened `bid_price_N` … or `book_snapshot_full` `bids` / `asks`
 *   lists) of one asset → a `book` frame, then one `price_change` per row with the levels that differ from the
 *   previous row; every item carries the best prices after it, as the venue sends them. A price off the 0.01
 *   grid first emits `tick_size_change` 0.01 → 0.001 (the venue's move near 0 / 1; the move back is not
 *   visible in the data and is not replayed);
 * - trades → `last_trade_price` (rows Telonex mirrored from the sibling token are dropped: the venue sent the
 *   trade on one token);
 * - Chainlink `crypto_prices` ticks → PolyBolt `price.crypto` and a 60 s `price.crypto.twap` (the mean of the
 *   last tick price of each of the last 60 seconds — the markets resolve on Chainlink's 60 s TWAP stream, which
 *   the data does not carry).
 *
 * A record's `t` is the collector's receipt time (`local_timestamp_us`): what a live bot saw, when it saw it.
 * Rows before `fromMs` only build the state (the first frame is the book as of `fromMs`); rows after `toMs` are
 * dropped.
 */

export interface Span {
  fromMs: number;
  toMs: number;
}

const COARSE_TICK = 10_000n;

type Levels = Map<bigint, bigint>;

function str(v: unknown): string | null {
  if (typeof v === "string") return v === "" ? null : v;
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  return null;
}

/** Price / size decimal strings → micros (`null` for an empty level); sizes beyond 6 dp are rounded. */
function dec(v: unknown): bigint | null {
  const s = str(v);
  if (s === null) return null;
  return parseDecRound(s, 6, "halfEven");
}

function levelsOfRow(r: Row, side: "bid" | "ask"): Levels {
  const out: Levels = new Map();
  const list = r[side === "bid" ? "bids" : "asks"];
  if (Array.isArray(list)) {
    for (const l of list) {
      const p = dec((l as Row).price);
      const s = dec((l as Row).size);
      if (p !== null && s !== null && s > 0n) out.set(p, s);
    }
    return out;
  }
  for (let i = 0; ; i++) {
    const pk = `${side}_price_${i}`;
    if (!(pk in r)) break;
    const p = dec(r[pk]);
    const s = dec(r[`${side}_size_${i}`]);
    if (p !== null && s !== null && s > 0n) out.set(p, s);
  }
  return out;
}

const bestOf = (m: Levels, side: "bid" | "ask"): bigint | null => {
  let b: bigint | null = null;
  for (const p of m.keys()) if (b === null || (side === "bid" ? p > b : p < b)) b = p;
  return b;
};

const px = (v: bigint) => formatDec(v);

/**
 * Book rows of ONE asset (sorted by receipt time) → `book` / `price_change` / `tick_size_change` frames. With
 * `stepMs` a run of rows inside one `stepMs` bucket is coalesced to its last row (each row is a full top-N
 * snapshot, so the diff to it is the net change), emitted at that row's time: no look-ahead, far fewer frames.
 */
export function bookFrames(rows: readonly Row[], span: Span, stepMs = 0): ReplayRecord[] {
  const out: ReplayRecord[] = [];
  let bids: Levels = new Map();
  let asks: Levels = new Map();
  let tick = "0.01";
  let started = false;
  let assetId = "";
  let market = "";
  const snapshot = (t: number, ts: number) => {
    const lv = (m: Levels, asc: boolean) =>
      [...m]
        .sort((a, b) => (a[0] < b[0] ? (asc ? -1 : 1) : asc ? 1 : -1))
        .map(([p, s]) => ({ price: px(p), size: px(s) }));
    // The venue lists the best level last.
    out.push({
      t,
      source: "market",
      msg: {
        event_type: "book",
        market,
        asset_id: assetId,
        timestamp: String(ts),
        bids: lv(bids, true),
        asks: lv(asks, false),
        tick_size: tick,
        min_order_size: "5",
      },
    });
  };
  const timeOf = (r: Row) => usToMs(r.local_timestamp_us ?? r.timestamp_us);
  const bucket = (t: number) => (t < span.fromMs ? -1 : stepMs > 0 ? Math.floor(t / stepMs) : t);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const t = timeOf(r);
    if (t > span.toMs) break;
    const next = rows[i + 1];
    if (next && (stepMs > 0 || t < span.fromMs)) {
      const nt = timeOf(next);
      if (nt <= span.toMs && bucket(nt) === bucket(t)) continue;
    }
    const ts = usToMs(r.timestamp_us);
    assetId = String(r.asset_id);
    market = String(r.market_id);
    const nb = levelsOfRow(r, "bid");
    const na = levelsOfRow(r, "ask");
    const fine = [...nb.keys(), ...na.keys()].some((p) => p % COARSE_TICK !== 0n);
    const tickChange = fine && tick === "0.01";
    if (tickChange) tick = "0.001";
    if (t < span.fromMs) {
      bids = nb;
      asks = na;
      continue;
    }
    if (!started) {
      started = true;
      if (bids.size || asks.size) snapshot(span.fromMs, ts);
      else {
        bids = nb;
        asks = na;
        snapshot(t, ts);
        continue;
      }
    }
    if (tickChange) {
      out.push({
        t,
        source: "market",
        msg: {
          event_type: "tick_size_change",
          market,
          asset_id: assetId,
          old_tick_size: "0.01",
          new_tick_size: "0.001",
          timestamp: String(ts),
        },
      });
    }
    const items: Record<string, string>[] = [];
    const cur = { bid: bids, ask: asks };
    const diff = (side: "bid" | "ask", next: Levels) => {
      const m = cur[side];
      const changes: [bigint, bigint][] = [];
      for (const p of m.keys()) if (!next.has(p)) changes.push([p, 0n]);
      for (const [p, s] of next) if (m.get(p) !== s) changes.push([p, s]);
      for (const [p, s] of changes) {
        if (s === 0n) m.delete(p);
        else m.set(p, s);
        items.push({
          asset_id: assetId,
          price: px(p),
          size: px(s),
          side: side === "bid" ? "BUY" : "SELL",
          best_bid: px(bestOf(cur.bid, "bid") ?? 0n),
          best_ask: px(bestOf(cur.ask, "ask") ?? 0n),
        });
      }
    };
    diff("bid", nb);
    diff("ask", na);
    if (items.length)
      out.push({
        t,
        source: "market",
        msg: { event_type: "price_change", market, price_changes: items, timestamp: String(ts) },
      });
  }
  if (!started && (bids.size || asks.size)) snapshot(span.fromMs, span.fromMs);
  return out;
}

/** Trade rows of one asset → `last_trade_price` frames. */
export function tradeFrames(rows: readonly Row[], span: Span): ReplayRecord[] {
  const out: ReplayRecord[] = [];
  for (const r of rows) {
    const origin = str(r.origin_asset_id);
    if (origin !== null && origin !== String(r.asset_id)) continue;
    const t = usToMs(r.local_timestamp_us ?? r.timestamp_us);
    if (t < span.fromMs || t > span.toMs) continue;
    const price = dec(r.price);
    const size = dec(r.size);
    if (price === null || size === null) continue;
    out.push({
      t,
      source: "market",
      msg: {
        event_type: "last_trade_price",
        market: String(r.market_id),
        asset_id: String(r.asset_id),
        price: px(price),
        size: px(size),
        side: String(r.side).toUpperCase(),
        timestamp: String(usToMs(r.timestamp_us)),
      },
    });
  }
  return out.sort((a, b) => a.t - b.t);
}

export const TWAP_WINDOW_SEC = 60;

/**
 * Chainlink ticks of one symbol (any order, duplicates allowed) → PolyBolt `price.crypto` and
 * `price.crypto.twap` frames. Ticks before `fromMs` only seed the TWAP.
 */
export function chainlinkFrames(rows: readonly Row[], symbol: string, span: Span): ReplayRecord[] {
  const ticks = new Map<number, { src: number; server: number; local: number; price: string; value: bigint }>();
  for (const r of rows) {
    const src = usToMs(r.timestamp_us);
    if (ticks.has(src)) continue;
    const price = str(r.price);
    if (price === null) continue;
    ticks.set(src, {
      src,
      server: usToMs(r.server_timestamp_us ?? r.timestamp_us),
      local: usToMs(r.local_timestamp_us ?? r.server_timestamp_us ?? r.timestamp_us),
      price,
      value: parseDecRound(price, REF_SCALE, "halfEven"),
    });
  }
  const sorted = [...ticks.values()].sort((a, b) => a.src - b.src);
  const out: ReplayRecord[] = [];
  // Last price of each second, forward-filled over the TWAP window.
  const bySec = new Map<number, bigint>();
  let seq = 0;
  let prevSec: number | null = null;
  let last: bigint | null = null;
  for (const k of sorted) {
    const sec = Math.floor(k.src / 1000);
    if (prevSec !== null && last !== null)
      for (let s = prevSec + 1; s < sec && s <= prevSec + TWAP_WINDOW_SEC; s++) bySec.set(s, last);
    bySec.set(sec, k.value);
    for (const s of bySec.keys()) if (s <= sec - TWAP_WINDOW_SEC) bySec.delete(s);
    prevSec = sec;
    last = k.value;
    if (k.local < span.fromMs || k.local > span.toMs) continue;
    let sum = 0n;
    for (const v of bySec.values()) sum += v;
    const twap = sum / BigInt(bySec.size);
    seq++;
    const value = (v: bigint) => Number(formatDec(v, REF_SCALE, { maxFrac: 2 }));
    out.push({
      t: k.local,
      source: "polybolt",
      msg: {
        v: 1,
        channel: "price.crypto",
        seq,
        ts: k.server,
        payload: {
          symbol,
          value: value(k.value),
          full_accuracy_value: formatDec(k.value, REF_SCALE),
          timestamp: k.src,
          received_at: k.local,
          is_carried_forward: false,
        },
      },
    });
    out.push({
      t: k.local,
      source: "polybolt",
      msg: {
        v: 1,
        channel: "price.crypto.twap",
        seq,
        ts: k.server,
        payload: {
          symbol,
          window_seconds: TWAP_WINDOW_SEC,
          value: value(twap),
          full_accuracy_value: formatDec(twap, REF_SCALE),
          timestamp: k.src,
        },
      },
    });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** The 60 s TWAP at a second (the same rule as the frames), for checking resolutions against Gamma. */
export function twapAt(frames: readonly ReplayRecord[], atMs: number): bigint | null {
  let best: { ts: number; v: string } | null = null;
  for (const r of frames) {
    const m = r.msg as { channel: string; payload: { timestamp: number; full_accuracy_value: string } };
    if (m.channel !== "price.crypto.twap" || m.payload.timestamp > atMs) continue;
    if (!best || m.payload.timestamp >= best.ts) best = { ts: m.payload.timestamp, v: m.payload.full_accuracy_value };
  }
  return best ? parseDec(best.v, REF_SCALE) : null;
}
