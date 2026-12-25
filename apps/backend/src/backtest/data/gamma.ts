import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReplayRecord } from "../../venues/sim/replay/records.js";
import { httpGet, writeAtomic } from "./http.js";

/**
 * Gamma side of the historical data. A 15-minute Up/Down window has a deterministic event slug,
 * `{asset}-updown-15m-{unix start}`; its event (with the market and the series) comes from the public Gamma API
 * in its final state and is cached once closed. The replay replays it as it looked over time:
 *
 * - `listAtMs` — listed and open: `closed: false`, accepting orders, `outcomePrices` 0.5 / 0.5, tick 0.01;
 * - the window end — `acceptingOrders: false`;
 * - `closedTime` — the final event (closed, `outcomePrices` of the result) and the market channel's
 *   `market_resolved` with the winning token.
 */

const GAMMA = "https://gamma-api.polymarket.com";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export const WINDOW_MS = 900_000;

export const eventSlug = (asset: string, startMs: number) => `${asset}-updown-15m-${Math.floor(startMs / 1000)}`;

/** The final Gamma event of a window (cached when closed); `null` when Gamma has none. */
export async function windowEvent(cacheDir: string, slug: string): Promise<Obj | null> {
  const path = join(cacheDir, "gamma", "events", `${slug}.json`);
  try {
    return JSON.parse(await readFile(path, "utf8")) as Obj;
  } catch {
    /* not cached */
  }
  const body = await httpGet(`${GAMMA}/events/slug/${slug}`);
  if (!body) return null;
  const ev = JSON.parse(body.toString("utf8")) as Obj;
  if (ev.closed === true) await writeAtomic(path, JSON.stringify(ev));
  return ev;
}

/** Gamma's `closedTime` ("2026-09-26 08:46:35+00") → ms. */
function gammaTime(v: unknown): number | null {
  if (typeof v !== "string" || !v) return null;
  let s = v.replace(" ", "T");
  if (/[+-]\d\d$/.test(s)) s += ":00";
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

const jsonArray = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v !== "string") return [];
  try {
    const a = JSON.parse(v) as unknown;
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
};

export interface WindowInfo {
  slug: string;
  marketId: string;
  conditionId: string;
  /** Primary (Up) first. */
  tokens: [string, string];
  outcomes: [string, string];
  startMs: number;
  endMs: number;
  /** Gamma `closedTime` (resolution), `null` if the market never closed. */
  closedMs: number | null;
  /** Index of the winning outcome, `null` when not resolved to one side. */
  winner: 0 | 1 | null;
  series: Obj | null;
}

export function windowInfo(ev: Obj): WindowInfo | null {
  const m = Array.isArray(ev.markets) ? ev.markets.find(isObj) : undefined;
  if (!m) return null;
  const tokens = jsonArray(m.clobTokenIds);
  const outcomes = jsonArray(m.outcomes);
  const startMs = Date.parse(String(m.eventStartTime ?? ev.startTime ?? ""));
  const endMs = Date.parse(String(m.endDate ?? ev.endDate ?? ""));
  if (tokens.length !== 2 || outcomes.length !== 2 || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const prices = jsonArray(m.outcomePrices);
  const winner =
    m.closed === true && prices[0] === "1" && prices[1] === "0"
      ? 0
      : m.closed === true && prices[0] === "0" && prices[1] === "1"
        ? 1
        : null;
  return {
    slug: String(ev.slug),
    marketId: String(m.id),
    conditionId: String(m.conditionId),
    tokens: [tokens[0]!, tokens[1]!],
    outcomes: [outcomes[0]!, outcomes[1]!],
    startMs,
    endMs,
    closedMs: gammaTime(m.closedTime),
    winner,
    series: Array.isArray(ev.series) && isObj(ev.series[0]) ? ev.series[0] : null,
  };
}

/**
 * Fields of the final event that were not known while the window was open: left in, a strategy reading the catalog
 * could see the result (the final reference price, the price changes) or the whole window's volume.
 */
const HINDSIGHT = [
  "closedTime",
  "eventMetadata", // `{priceToBeat, finalPrice}` of an Up/Down event
  "umaResolutionStatus",
  "umaResolutionStatuses",
  "umaEndDate",
  "automaticallyResolved",
  "bestBid",
  "bestAsk",
  "lastTradePrice",
  "spread",
  "oneHourPriceChange",
  "oneDayPriceChange",
  "oneWeekPriceChange",
  "oneMonthPriceChange",
  "volume",
  "volumeNum",
  "volumeClob",
  "volume24hr",
  "openInterest",
  "liquidity",
  "liquidityNum",
  "liquidityClob",
  "updatedAt",
];

const withoutHindsight = (o: Obj): Obj => Object.fromEntries(Object.entries(o).filter(([k]) => !HINDSIGHT.includes(k)));

function openMarket(m: Obj): Obj {
  return {
    ...withoutHindsight(m),
    closed: false,
    active: true,
    acceptingOrders: true,
    outcomePrices: JSON.stringify(["0.5", "0.5"]),
    orderPriceMinTickSize: 0.01,
  };
}

/** The window's Gamma records (and its `market_resolved`), listed at `listAtMs`. */
export function windowRecords(ev: Obj, info: WindowInfo, listAtMs: number): ReplayRecord[] {
  const m = (ev.markets as unknown[]).find(isObj)!;
  const open = openMarket(m);
  const out: ReplayRecord[] = [
    {
      t: listAtMs,
      source: "gamma",
      msg: { type: "event", data: { ...withoutHindsight(ev), closed: false, active: true, markets: [open] } },
    },
    { t: info.endMs, source: "gamma", msg: { type: "market", data: { ...open, acceptingOrders: false } } },
  ];
  if (info.closedMs !== null && ev.closed === true) {
    out.push({ t: info.closedMs, source: "gamma", msg: { type: "event", data: ev } });
    if (info.winner !== null) {
      out.push({
        t: info.closedMs,
        source: "market",
        msg: {
          event_type: "market_resolved",
          id: info.marketId,
          market: info.conditionId,
          assets_ids: info.tokens,
          winning_asset_id: info.tokens[info.winner],
          winning_outcome: info.outcomes[info.winner],
          timestamp: String(info.closedMs),
        },
      });
    }
  }
  return out;
}

/** The series record replayed at the run start (Gamma's series with no events of its own). */
export function seriesRecord(series: Obj, t: number): ReplayRecord {
  return { t, source: "gamma", msg: { type: "series", data: { ...series, events: [] } } };
}
