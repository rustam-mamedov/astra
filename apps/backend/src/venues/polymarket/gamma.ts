import { z } from "zod";
import { decOf, jsonStringArray, toMs } from "../json.js";
import type { HttpTransport } from "../transport.js";
import {
  TICK_SIZES,
  type FeeSchedule,
  type Hex,
  type MarketQuery,
  type SeriesRef,
  type TickSize,
  type VenueMarket,
  isFeeExponent,
} from "../types.js";

/**
 * Gamma API client: markets, events, series, keyset pagination and the series
 * rollover lookup. Response shapes were checked against the live API on 2026-09-26:
 * - `clobTokenIds` / `outcomes` / `outcomePrices` are JSON **strings**;
 * - `orderPriceMinTickSize` / `orderMinSize` are JSON numbers (`0.01`, `5`), `feeSchedule` is
 *   `{ exponent: 1, rate: 0.07, takerOnly: true, rebateRate: 0.2 }` (numbers), `secondsDelay` is often `null`;
 * - `startDate` of a recurring market is its **creation** time — the window start is `eventStartTime`
 *   (event: `startTime`);
 * - `/markets/keyset` → `{ markets, next_cursor? }`, `/events/keyset` → `{ events, next_cursor? }`. A full
 *   last page still carries a cursor; the page after it is empty without one. `limit` is capped at 100.
 * Multi-valued filters are repeated keys (`slug=a&slug=b`); a comma-joined value matches nothing.
 */

/** A market Gamma returned that cannot be mapped without guessing (money is never coerced). */
export class GammaFormatError extends Error {
  override readonly name = "GammaFormatError";
  constructor(
    message: string,
    /** `slug` or `conditionId` of the offending entity, when known. */
    readonly ref: string | null = null,
  ) {
    super(ref ? `${message} (${ref})` : message);
  }
}

/** Called for a malformed item of a list endpoint; without it the list throws on the first one. */
export type OnMalformed = (raw: unknown, err: GammaFormatError) => void;

export interface GammaEvent {
  id: string;
  slug: string;
  title: string;
  seriesSlug: string | null;
  seriesId: string | null;
  /** Window start (`startTime`), unix ms. */
  startTime: number | null;
  endDate: number | null;
  closed: boolean;
  negRisk: boolean;
  markets: VenueMarket[];
}

export interface GammaSeriesEvent {
  id: string;
  slug: string;
  startTime: number | null;
  endDate: number | null;
  closed: boolean;
}

export interface GammaSeries {
  id: string;
  slug: string;
  title: string;
  /** `"15m"`, `"5m"`, `"1h"`, `"daily"`, … */
  recurrence: string | null;
  active: boolean;
  closed: boolean;
  /** Without markets (Gamma does not embed them here). */
  events: GammaSeriesEvent[];
}

export interface GammaClientOptions {
  /** Skip malformed items of list endpoints (events' markets, keyset pages) instead of throwing. */
  onMalformed?: OnMalformed;
}

export const GAMMA_PAGE_MAX = 100;
/** Events the rollover fallback looks at (current + upcoming windows). */
const FALLBACK_EVENTS = 20;

/* ---------------------------------------------------------------- raw schemas (extra fields ignored) */

const idLike = z.union([z.string(), z.number()]).transform(String);
const optStr = z.string().nullish();
const optBool = z.boolean().nullish();
/** A decimal as delivered by the lossless transport: source text of a non-integer, or a safe integer. */
const decLike = z.union([z.string(), z.number()], { error: "expected a decimal" });

const rawFeeSchedule = z.object({
  rate: decLike,
  exponent: decLike,
  takerOnly: z.boolean(),
  rebateRate: decLike,
});

const rawMarket = z.object({
  conditionId: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "conditionId must be bytes32 hex"),
  question: z.string(),
  slug: z.string().min(1),
  clobTokenIds: z.union([z.string(), z.array(z.string())], {
    error: "expected a JSON array string",
  }),
  outcomes: z.union([z.string(), z.array(z.string())], { error: "expected a JSON array string" }),
  negRisk: optBool,
  orderPriceMinTickSize: decLike,
  orderMinSize: decLike,
  acceptingOrders: optBool,
  closed: optBool,
  eventStartTime: optStr,
  startDate: optStr,
  endDate: optStr,
  feesEnabled: optBool,
  feeSchedule: rawFeeSchedule.nullish(),
  secondsDelay: z.number().int().min(0).nullish(),
  events: z.array(z.object({ slug: optStr, seriesSlug: optStr }).loose()).nullish(),
});

const rawSeriesRef = z.object({ id: idLike, slug: optStr }).loose();

const rawEvent = z.object({
  id: idLike,
  slug: z.string().min(1),
  title: z.string().nullish(),
  seriesSlug: optStr,
  series: z.array(rawSeriesRef).nullish(),
  startTime: optStr,
  startDate: optStr,
  endDate: optStr,
  closed: optBool,
  negRisk: optBool,
  markets: z.array(z.unknown()).nullish(),
});

const rawSeries = z.object({
  id: idLike,
  slug: z.string().min(1),
  title: z.string().nullish(),
  recurrence: optStr,
  active: optBool,
  closed: optBool,
  events: z.array(z.unknown()).nullish(),
});

const rawSeriesEvent = z.object({
  id: idLike,
  slug: z.string().min(1),
  startTime: optStr,
  endDate: optStr,
  closed: optBool,
});

/* ---------------------------------------------------------------- mappers */

function refOf(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  return typeof r.slug === "string" ? r.slug : typeof r.conditionId === "string" ? r.conditionId : null;
}

function describeIssues(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; ");
}

function parseWith<T>(schema: z.ZodType<T>, raw: unknown, what: string): T {
  const res = schema.safeParse(raw);
  if (!res.success) throw new GammaFormatError(`Malformed Gamma ${what}: ${describeIssues(res.error)}`, refOf(raw));
  return res.data;
}

const TICK_MICROS = new Map<bigint, TickSize>(TICK_SIZES.map((t) => [decOf(t), t]));

/** `orderPriceMinTickSize` → one of `TICK_SIZES` (compared as micros, so `0.010` and `0.01` match). */
export function tickSizeOf(v: unknown): TickSize {
  let micros: bigint;
  try {
    micros = decOf(v);
  } catch {
    throw new GammaFormatError(`Invalid tick size ${JSON.stringify(v)}`);
  }
  const tick = TICK_MICROS.get(micros);
  if (!tick) throw new GammaFormatError(`Unsupported tick size ${JSON.stringify(v)}`);
  return tick;
}

function dec(v: unknown, field: string, ref: string): bigint {
  try {
    return decOf(v);
  } catch (e) {
    throw new GammaFormatError(`Invalid ${field} ${JSON.stringify(v)}: ${(e as Error).message}`, ref);
  }
}

function feeScheduleOf(raw: z.infer<typeof rawFeeSchedule>, ref: string): FeeSchedule {
  const exponent = Number(raw.exponent);
  if (!isFeeExponent(exponent)) throw new GammaFormatError(`Invalid feeSchedule.exponent ${raw.exponent}`, ref);
  return {
    rate: dec(raw.rate, "feeSchedule.rate", ref),
    exponent,
    takerOnly: raw.takerOnly,
    rebateRate: dec(raw.rebateRate, "feeSchedule.rebateRate", ref),
  };
}

function date(v: string | null | undefined, field: string, ref: string): number | null {
  if (v === null || v === undefined || v === "") return null;
  const ms = toMs(v);
  if (ms === null) throw new GammaFormatError(`Invalid ${field} ${JSON.stringify(v)}`, ref);
  return ms;
}

export interface MarketContext {
  eventSlug?: string | null;
  seriesSlug?: string | null;
}

/**
 * Gamma market → `VenueMarket`. Throws `GammaFormatError` on anything that would need a guess: missing
 * or mismatched tokens, a tick outside `TICK_SIZES`, non-decimal sizes / fees, unparsable dates.
 * `startDate` is the window start (`eventStartTime`) when Gamma reports one, else `startDate`.
 * `eventSlug` / `seriesSlug` come from the embedded `events[0]` (list endpoints) or from `ctx` (event).
 */
export function toVenueMarket(raw: unknown, ctx: MarketContext = {}): VenueMarket {
  const m = parseWith(rawMarket, raw, "market");
  const ref = m.slug;
  let tokenIds: string[];
  let outcomes: string[];
  try {
    tokenIds = jsonStringArray(m.clobTokenIds);
    outcomes = jsonStringArray(m.outcomes);
  } catch (e) {
    throw new GammaFormatError(`Invalid clobTokenIds / outcomes: ${(e as Error).message}`, ref);
  }
  if (tokenIds.length !== 2 || outcomes.length !== 2) {
    throw new GammaFormatError(`Expected 2 tokens and 2 outcomes, got ${tokenIds.length} / ${outcomes.length}`, ref);
  }
  if (!tokenIds.every((t) => /^\d+$/.test(t)))
    throw new GammaFormatError("clobTokenIds must be decimal uint256 strings", ref);
  const tickSize = (() => {
    try {
      return tickSizeOf(m.orderPriceMinTickSize);
    } catch (e) {
      throw new GammaFormatError((e as Error).message, ref);
    }
  })();
  const minOrderSize = dec(m.orderMinSize, "orderMinSize", ref);
  if (minOrderSize < 0n) throw new GammaFormatError(`Negative orderMinSize ${m.orderMinSize}`, ref);
  const ev = m.events?.[0];
  return {
    conditionId: m.conditionId as Hex,
    question: m.question,
    slug: m.slug,
    eventSlug: ctx.eventSlug ?? ev?.slug ?? null,
    seriesSlug: ctx.seriesSlug ?? ev?.seriesSlug ?? null,
    tokens: tokenIds.map((tokenId, i) => ({ tokenId, outcome: outcomes[i] })),
    negRisk: m.negRisk ?? false,
    tickSize,
    minOrderSize,
    acceptingOrders: m.acceptingOrders ?? false,
    closed: m.closed ?? false,
    startDate: date(m.eventStartTime, "eventStartTime", ref) ?? date(m.startDate, "startDate", ref),
    endDate: date(m.endDate, "endDate", ref),
    feesEnabled: m.feesEnabled ?? false,
    feeSchedule: m.feeSchedule ? feeScheduleOf(m.feeSchedule, ref) : null,
    secondsDelay: m.secondsDelay ?? 0,
  };
}

function mapList<T>(items: readonly unknown[], map: (raw: unknown) => T, onMalformed: OnMalformed | undefined): T[] {
  const out: T[] = [];
  for (const raw of items) {
    try {
      out.push(map(raw));
    } catch (e) {
      if (!(e instanceof GammaFormatError) || !onMalformed) throw e;
      onMalformed(raw, e);
    }
  }
  return out;
}

export function toGammaEvent(raw: unknown, onMalformed?: OnMalformed): GammaEvent {
  const e = parseWith(rawEvent, raw, "event");
  const seriesSlug = e.seriesSlug ?? e.series?.[0]?.slug ?? null;
  const ctx = { eventSlug: e.slug, seriesSlug };
  return {
    id: e.id,
    slug: e.slug,
    title: e.title ?? "",
    seriesSlug,
    seriesId: e.series?.[0]?.id ?? null,
    startTime: date(e.startTime, "startTime", e.slug),
    endDate: date(e.endDate, "endDate", e.slug),
    closed: e.closed ?? false,
    negRisk: e.negRisk ?? false,
    markets: mapList(e.markets ?? [], (m) => toVenueMarket(m, ctx), onMalformed),
  };
}

export function toGammaSeries(raw: unknown, onMalformed?: OnMalformed): GammaSeries {
  const s = parseWith(rawSeries, raw, "series");
  return {
    id: s.id,
    slug: s.slug,
    title: s.title ?? "",
    recurrence: s.recurrence ?? null,
    active: s.active ?? false,
    closed: s.closed ?? false,
    events: mapList(
      s.events ?? [],
      (r) => {
        const ev = parseWith(rawSeriesEvent, r, "series event");
        return {
          id: ev.id,
          slug: ev.slug,
          startTime: date(ev.startTime, "startTime", ev.slug),
          endDate: date(ev.endDate, "endDate", ev.slug),
          closed: ev.closed ?? false,
        };
      },
      onMalformed,
    ),
  };
}

/* ---------------------------------------------------------------- series math */

const RECURRENCE_SEC: Record<string, number> = { "5m": 300, "15m": 900, "1h": 3600, "4h": 14_400 };

/** Start (unix s) of the window after the one containing `nowSec`: `floor(t/interval)*interval + interval`. */
export function nextWindowStart(nowSec: number, intervalSec: number): number {
  if (!Number.isInteger(intervalSec) || intervalSec <= 0) throw new RangeError(`Invalid interval ${intervalSec}`);
  return Math.floor(nowSec / intervalSec) * intervalSec + intervalSec;
}

export const seriesEventSlug = (series: SeriesRef, startSec: number): string => `${series.eventSlugPrefix}-${startSec}`;

/**
 * Derives a `SeriesRef` from a Gamma series whose event slugs are `<prefix>-<unix start>` aligned to the
 * recurrence (e.g. `btc-updown-15m-1790376300`). `null` when the scheme does not fit (hourly / daily
 * series use human-readable slugs).
 */
export function seriesRefOf(series: GammaSeries): SeriesRef | null {
  const intervalSec = series.recurrence ? RECURRENCE_SEC[series.recurrence] : undefined;
  if (!intervalSec || series.events.length === 0) return null;
  let prefix: string | null = null;
  for (const ev of series.events) {
    const m = /^(.*)-(\d{9,11})$/.exec(ev.slug);
    if (!m || Number(m[2]) % intervalSec !== 0) return null;
    if (prefix !== null && prefix !== m[1]) return null;
    prefix = m[1];
  }
  return prefix === null ? null : { seriesId: series.id, eventSlugPrefix: prefix, intervalSec };
}

/* ---------------------------------------------------------------- client */

export interface KeysetOptions {
  /** Page size, 1–100 (Gamma caps it at 100). */
  pageSize?: number;
  /** Stop after this many items. */
  max?: number;
  signal?: AbortSignal;
}

type Params = Record<string, string | number | boolean | readonly (string | number)[] | undefined | null>;

/** Query string with repeated keys for arrays (`HttpTransport`'s `Query` has scalars only). */
function pathWithQuery(path: string, params: Params): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    for (const item of Array.isArray(v) ? v : [v])
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(item))}`);
  }
  return parts.length ? `${path}?${parts.join("&")}` : path;
}

export class GammaClient {
  private readonly onMalformed: OnMalformed | undefined;

  constructor(
    private readonly transport: HttpTransport,
    opts: GammaClientOptions = {},
  ) {
    this.onMalformed = opts.onMalformed;
  }

  /** `GET /markets/slug/{slug}`; `null` on 404. */
  async marketBySlug(slug: string, signal?: AbortSignal): Promise<VenueMarket | null> {
    const res = await this.transport.get(`/markets/slug/${encodeURIComponent(slug)}`, undefined, {
      route: "GET /markets/slug/:slug",
      accept: [404],
      signal,
    });
    return res.status === 404 ? null : toVenueMarket(res.body);
  }

  /** `GET /events/slug/{slug}` with its markets; `null` on 404. */
  async eventBySlug(slug: string, signal?: AbortSignal): Promise<GammaEvent | null> {
    const res = await this.transport.get(`/events/slug/${encodeURIComponent(slug)}`, undefined, {
      route: "GET /events/slug/:slug",
      accept: [404],
      signal,
    });
    return res.status === 404 ? null : toGammaEvent(res.body, this.onMalformed);
  }

  /** `GET /series?slug=`; `null` when no series has that slug. */
  async series(slug: string, signal?: AbortSignal): Promise<GammaSeries | null> {
    const res = await this.transport.get("/series", { slug }, { route: "GET /series", signal });
    if (!Array.isArray(res.body)) throw new GammaFormatError("Expected an array from /series", slug);
    const hit = res.body.find((s) => refOf(s) === slug);
    return hit === undefined ? null : toGammaSeries(hit, this.onMalformed);
  }

  /** `GET /series/{id}`; `null` on 404. */
  async seriesById(id: string, signal?: AbortSignal): Promise<GammaSeries | null> {
    const res = await this.transport.get(`/series/${encodeURIComponent(id)}`, undefined, {
      route: "GET /series/:id",
      accept: [404],
      signal,
    });
    return res.status === 404 ? null : toGammaSeries(res.body, this.onMalformed);
  }

  /** `GET /events?…` (offset list, one page). */
  async events(params: Params, signal?: AbortSignal): Promise<GammaEvent[]> {
    const res = await this.transport.get(pathWithQuery("/events", params), undefined, {
      route: "GET /events",
      signal,
    });
    if (!Array.isArray(res.body)) throw new GammaFormatError("Expected an array from /events");
    return mapList(res.body, (e) => toGammaEvent(e, this.onMalformed), this.onMalformed);
  }

  /** Raw keyset pages of `/markets/keyset` or `/events/keyset` (`after_cursor`). */
  async *keysetPages(kind: "markets" | "events", params: Params, opts: KeysetOptions = {}): AsyncGenerator<unknown[]> {
    const limit = Math.min(Math.max(1, opts.pageSize ?? GAMMA_PAGE_MAX), GAMMA_PAGE_MAX);
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const path = pathWithQuery(`/${kind}/keyset`, { ...params, limit, after_cursor: cursor });
      const res = await this.transport.get(path, undefined, {
        route: `GET /${kind}/keyset`,
        signal: opts.signal,
      });
      const body = res.body as Record<string, unknown> | null;
      const items = body && typeof body === "object" ? body[kind] : undefined;
      if (!Array.isArray(items)) throw new GammaFormatError(`Keyset response without a "${kind}" array`);
      if (items.length) yield items;
      const next = body?.next_cursor;
      if (next === undefined || next === null || items.length === 0) return;
      if (typeof next !== "string" || next === "") throw new GammaFormatError("Invalid next_cursor");
      if (seen.has(next)) throw new GammaFormatError("Keyset cursor repeated");
      seen.add(next);
      cursor = next;
    }
  }

  /** All markets of `/markets/keyset` matching `params` (Gamma filter names), mapped. */
  async *marketsKeyset(params: Params = {}, opts: KeysetOptions = {}): AsyncGenerator<VenueMarket> {
    let n = 0;
    for await (const page of this.keysetPages("markets", params, opts)) {
      for (const m of mapList(page, (r) => toVenueMarket(r), this.onMalformed)) {
        if (opts.max !== undefined && n >= opts.max) return;
        n++;
        yield m;
      }
    }
  }

  /** All events of `/events/keyset` matching `params`, with their markets. */
  async *eventsKeyset(params: Params = {}, opts: KeysetOptions = {}): AsyncGenerator<GammaEvent> {
    let n = 0;
    for await (const page of this.keysetPages("events", params, opts)) {
      for (const e of mapList(page, (r) => toGammaEvent(r, this.onMalformed), this.onMalformed)) {
        if (opts.max !== undefined && n >= opts.max) return;
        n++;
        yield e;
      }
    }
  }

  /**
   * Markets by `MarketQuery`. `eventSlug` reads the event (its markets, filtered by the other fields);
   * otherwise `/markets/keyset` with `slug` / `condition_ids` / `closed`. `limit` caps the total yielded.
   * Without `closed` a lookup by slug / condition id returns open and closed markets: the keyset serves only open
   * ones unless `closed` is given, and a market can resolve before its endDate.
   */
  async *markets(query: MarketQuery, opts: Omit<KeysetOptions, "max"> = {}): AsyncGenerator<VenueMarket> {
    if (query.eventSlug !== undefined) {
      const ev = await this.eventBySlug(query.eventSlug, opts.signal);
      const slugs = query.slugs && new Set(query.slugs);
      const cids = query.conditionIds && new Set(query.conditionIds.map((c) => c.toLowerCase()));
      let n = 0;
      for (const m of ev?.markets ?? []) {
        if (slugs && !slugs.has(m.slug)) continue;
        if (cids && !cids.has(m.conditionId.toLowerCase())) continue;
        if (query.closed !== undefined && m.closed !== query.closed) continue;
        if (query.limit !== undefined && n >= query.limit) return;
        n++;
        yield m;
      }
      return;
    }
    const params: Params = {
      slug: query.slugs,
      condition_ids: query.conditionIds,
      closed: query.closed,
    };
    const pageSize = opts.pageSize ?? (query.limit !== undefined ? Math.min(query.limit, GAMMA_PAGE_MAX) : undefined);
    if (query.closed !== undefined || (query.slugs === undefined && query.conditionIds === undefined)) {
      yield* this.marketsKeyset(params, { ...opts, pageSize, max: query.limit });
      return;
    }
    let n = 0;
    for (const closed of [false, true]) {
      const max = query.limit === undefined ? undefined : query.limit - n;
      if (max !== undefined && max <= 0) return;
      for await (const m of this.marketsKeyset({ ...params, closed }, { ...opts, pageSize, max })) {
        n++;
        yield m;
      }
    }
  }

  /**
   * The market of the series window that starts after the one containing `afterMs`: first
   * `GET /events/slug/<prefix>-<start>`, then the fallback `GET /events?series_id=<id>&closed=false
   * &order=endDate&ascending=true` → the first event whose window starts at or after that start.
   * `null` when neither finds it (the caller retries every 2 s).
   */
  async nextSeriesMarket(series: SeriesRef, afterMs: number, signal?: AbortSignal): Promise<VenueMarket | null> {
    const startSec = nextWindowStart(Math.floor(afterMs / 1000), series.intervalSec);
    const direct = await this.eventBySlug(seriesEventSlug(series, startSec), signal);
    const hit = direct?.markets[0];
    if (hit) return hit;
    const startMs = startSec * 1000;
    const events = await this.events(
      {
        series_id: series.seriesId,
        closed: false,
        order: "endDate",
        ascending: true,
        limit: FALLBACK_EVENTS,
      },
      signal,
    );
    for (const ev of events) {
      for (const m of ev.markets) {
        // The event's `startTime` is the window start; a market's `startDate` may be its creation time.
        const inWindow = ev.startTime !== null ? ev.startTime >= startMs : m.endDate !== null && m.endDate > startMs;
        if (inWindow && !m.closed) return m;
      }
    }
    return null;
  }
}
