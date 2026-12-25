import { toDec } from "@astra/shared";
import { decOf } from "../../venues/json.js";
import type { ClobMarketInfo } from "../../venues/polymarket/clob.js";
import type { Resolution } from "../../venues/polymarket/data-api.js";
import { seriesRefOf, type GammaEvent, type GammaSeries } from "../../venues/polymarket/gamma.js";
import type { FeeSchedule, MarketQuery, SeriesRef, TickSize, VenueMarket } from "../../venues/types.js";
import type { WsLogger } from "../../venues/ws/resilient-ws.js";
import { systemClock, type Clock } from "../core/clock.js";
import type { MarketRuntime, MarketStatus, TakerDelayMode } from "../model.js";
import type { MarketCatalog } from "../ports.js";

/**
 * Market catalog: the markets and series the engine trades, as mutable `MarketRuntime` records
 * looked up by condition id or token id. A market is loaded from Gamma (question, tokens in Gamma order, dates,
 * `acceptingOrders` / `closed`, fee flags, `secondsDelay`) and refined from CLOB `/clob-markets/:id` (tick `mts`,
 * min size `mos` in shares, fee `fd.r` / `fd.e`, `nr`). Every (re)load upserts the `markets` row (and
 * the `series` row first, FK) through `enqueue`; rows use the drizzle property names, times in epoch ms.
 *
 * Records are updated in place (`Object.assign`), so a `MarketRuntime` held by a bot or the risk gate stays
 * current. `refresh()` (every `refreshMs`, 5 min by default) reloads open markets and asks the Data API for the
 * resolution of closed ones; `applyTickSize` / `applyResolved` take the live WS events (hub hooks).
 */

/** The subset of `GammaClient` used here (tests use the real client over a mocked transport). */
export interface CatalogGamma {
  markets(query: MarketQuery): AsyncGenerator<VenueMarket>;
  eventBySlug(slug: string): Promise<GammaEvent | null>;
  seriesById(id: string): Promise<GammaSeries | null>;
  events(params: Record<string, string | number | boolean>): Promise<GammaEvent[]>;
  nextSeriesMarket(series: SeriesRef, afterMs: number): Promise<VenueMarket | null>;
}

export type CatalogRecord =
  { kind: "market"; row: Record<string, unknown> } | { kind: "series"; row: Record<string, unknown> };

interface CategoryHint {
  slug: string | null;
  title: string;
  /** Taker fee rate, micros (`null` for a series). */
  feeRate: bigint | null;
}

export interface MarketCatalogOptions {
  gamma: CatalogGamma;
  clob: { clobMarket(conditionId: string): Promise<ClobMarketInfo> };
  /** Data API `/v2/resolutions` (closed markets → resolved / canceled). Optional. */
  resolutions?: (conditionIds: readonly string[]) => Promise<Resolution[]>;
  /** `PersistWriter.enqueue`. */
  enqueue: (rec: CatalogRecord) => void;
  clock?: Clock;
  /** Default `CATALOG_REFRESH_MS`. */
  refreshMs?: number;
  /** Current delay of `itode` markets, ms (configured, then calibrated); default `DEFAULT_ITODE_MS`. */
  itodeMs?: () => number;
  logger?: WsLogger;
}

/** Default of `TAKER_DELAY_ITODE_MS`, from the venue's changelog of 2026-09-04. */
export const DEFAULT_ITODE_MS = 150;

/**
 * Mode and length of a market's taker delay (DEC-047): how long the venue holds a marketable order before it
 * matches. The CLOB answer wins (`itode` → sync, `itodeMs`; `sd` → async, that many seconds); without it a known
 * market keeps its mode; Gamma `secondsDelay` is the fallback for sports.
 */
export function takerDelayOf(
  venue: Pick<VenueMarket, "secondsDelay">,
  clob: Pick<ClobMarketInfo, "takerDelay"> | null,
  prev: Pick<MarketRuntime, "takerDelayMode" | "takerDelayMs"> | undefined,
  itodeMs: number,
): { mode: TakerDelayMode | null; ms: number } {
  const gammaMs = Math.max(0, venue.secondsDelay) * 1000;
  const td = clob?.takerDelay;
  if (td?.kind === "itode") return { mode: "sync", ms: itodeMs };
  if (td?.kind === "sports") return { mode: "async", ms: td.ms };
  if (clob === null && prev?.takerDelayMode === "sync") return { mode: "sync", ms: itodeMs };
  if (clob === null && prev?.takerDelayMode === "async") return { mode: "async", ms: prev.takerDelayMs };
  return gammaMs > 0 ? { mode: "async", ms: gammaMs } : { mode: null, ms: 0 };
}

export const CATALOG_REFRESH_MS = 300_000;
/** Taker fee rate of the venue's crypto category: 0.07. */
const CRYPTO_FEE_RATE = 70_000n;
const CRYPTO_RE = /\b(btc|eth|sol|xrp|doge|bnb|bitcoin|ethereum|solana|crypto)\b/i;
/** Condition ids per Gamma `condition_ids` request of the refresh. */
const REFRESH_BATCH = 20;
/** Events of the fallback `/events?series_id=` lookup. */
const SERIES_EVENTS_LIMIT = 10;

/**
 * Category of a market or series, which Gamma does not carry on the endpoints used here: `Crypto` for the crypto fee
 * rate or a crypto ticker in the slug / title, else `Other`.
 */
export function categoryOf(h: CategoryHint): string {
  if (h.feeRate === CRYPTO_FEE_RATE) return "Crypto";
  return CRYPTO_RE.test(`${(h.slug ?? "").replace(/-/g, " ")} ${h.title}`) ? "Crypto" : "Other";
}

/** `btc-updown-15m` → `BTC`; `null` for other slug schemes. */
export function assetSymbolOf(eventSlugPrefix: string | null): string | null {
  const m = eventSlugPrefix ? /^([a-z0-9]+)-updown-/.exec(eventSlugPrefix) : null;
  return m ? m[1]!.toUpperCase() : null;
}

interface SeriesInfo {
  id: string;
  slug: string;
  title: string;
  ref: SeriesRef | null;
}

export class PolymarketCatalog implements MarketCatalog {
  private readonly markets = new Map<string, MarketRuntime>();
  private readonly tokens = new Map<string, MarketRuntime>();
  private readonly series = new Map<string, SeriesInfo>();
  private readonly loading = new Map<string, Promise<MarketRuntime>>();
  private readonly clock: Clock;
  private timer: NodeJS.Timeout | undefined;
  private refreshing: Promise<void> | null = null;
  private statusListener: ((m: MarketRuntime, prev: MarketStatus) => void) | null = null;

  constructor(private readonly opts: MarketCatalogOptions) {
    this.clock = opts.clock ?? systemClock;
  }

  private itodeMs(): number {
    return this.opts.itodeMs?.() ?? DEFAULT_ITODE_MS;
  }

  /** The delay of `itode` markets was calibrated: they take the new value; returns the markets changed. */
  applyItodeMs(): MarketRuntime[] {
    const ms = this.itodeMs();
    const changed: MarketRuntime[] = [];
    for (const m of this.markets.values()) {
      if (m.takerDelayMode !== "sync" || m.takerDelayMs === ms) continue;
      m.takerDelayMs = ms;
      this.writeMarket(m);
      changed.push(m);
    }
    return changed;
  }

  get(marketId: string): MarketRuntime | undefined {
    return this.markets.get(marketId.toLowerCase());
  }

  byToken(tokenId: string): MarketRuntime | undefined {
    return this.tokens.get(tokenId);
  }

  all(): MarketRuntime[] {
    return [...this.markets.values()];
  }

  /** Called after every status transition (close at `endDate`, Gamma `closed`, resolution, cancellation). */
  setStatusListener(fn: (m: MarketRuntime, prev: MarketStatus) => void): void {
    this.statusListener = fn;
  }

  /**
   * The series' display label for logs: "BTC Up/Down 15m" for the aligned crypto series (asset + interval), else
   * the series title; `null` while the series is not cached.
   */
  seriesLabel(seriesId: string): string | null {
    const s = this.series.get(seriesId);
    if (!s) return null;
    const asset = assetSymbolOf(s.ref?.eventSlugPrefix ?? null);
    return asset && s.ref ? `${asset} Up/Down ${intervalLabel(s.ref.intervalSec)}` : s.title;
  }

  /** Open markets past `endDate` close, whatever Gamma still says. */
  closeExpired(now = this.clock.now()): void {
    for (const m of this.markets.values()) {
      if (m.status === "open" && m.endDate <= now) this.close(m);
    }
  }

  private close(m: MarketRuntime): void {
    m.status = "closed";
    m.acceptingOrders = false;
    this.writeMarket(m);
    this.changed(m, "open");
  }

  /** Data API resolution check for the given closed markets (batches of `REFRESH_BATCH`); errors are logged. */
  async checkResolutions(ids: readonly string[]): Promise<void> {
    if (!this.opts.resolutions || !ids.length) return;
    for (let i = 0; i < ids.length; i += REFRESH_BATCH) {
      try {
        for (const r of await this.opts.resolutions(ids.slice(i, i + REFRESH_BATCH))) this.applyResolution(r);
      } catch (err) {
        this.opts.logger?.warn({ err: (err as Error).message }, "catalog resolutions check failed");
      }
    }
  }

  /** Loads (or reloads) the market from Gamma + CLOB; concurrent calls share one load. */
  ensure(marketId: string): Promise<MarketRuntime> {
    const id = marketId.toLowerCase();
    let p = this.loading.get(id);
    if (!p) {
      p = this.load(id).finally(() => this.loading.delete(id));
      this.loading.set(id, p);
    }
    return p;
  }

  /**
   * The market of the series window containing now: a known open market of the series whose window
   * contains now, else `/events/slug/<prefix>-<floor(now/interval)*interval>` with the `/events?series_id=`
   * fallback. `null` when Gamma has none open (between windows, series ended).
   */
  async currentOfSeries(seriesId: string): Promise<MarketRuntime | null> {
    const now = this.clock.now();
    const known = this.findOfSeries(
      seriesId,
      (m) => m.status === "open" && (m.startDate ?? 0) <= now && now < m.endDate,
    );
    if (known) return known;
    const s = await this.seriesInfo(seriesId);
    if (!s) return null;
    // `nextSeriesMarket` finds the window after the one containing its argument: one interval back = this one.
    // Its slug is on the wall-clock grid; a window off the grid (a replay at speed ≠ 1) → the listed one containing now.
    const direct = s.ref ? await this.opts.gamma.nextSeriesMarket(s.ref, now - s.ref.intervalSec * 1000) : null;
    const live = (m: VenueMarket | null): m is VenueMarket =>
      m !== null && !m.closed && (m.startDate ?? 0) <= now && (m.endDate === null || m.endDate > now);
    const venue = live(direct) ? direct : await this.firstOpen(seriesId, now);
    if (!live(venue)) return null;
    return this.install(venue, seriesId);
  }

  /** The market of the next window (rollover prefetch, `ROLLOVER_PREFETCH_SEC`); `null` when not listed yet. */
  async nextOfSeries(seriesId: string): Promise<MarketRuntime | null> {
    const now = this.clock.now();
    const s = await this.seriesInfo(seriesId);
    if (!s?.ref) return null;
    const next = this.findOfSeries(seriesId, (m) => m.status === "open" && (m.startDate ?? 0) > now);
    if (next) return next;
    const venue = await this.opts.gamma.nextSeriesMarket(s.ref, now);
    return venue && !venue.closed ? this.install(venue, seriesId) : null;
  }

  /** Hub hook (`tick_size_change`): updates the market's tick and its row. */
  applyTickSize(_tokenId: string, marketId: string, tick: TickSize): void {
    const m = this.get(marketId);
    if (!m || m.tick === tick) return;
    m.tick = tick;
    m.tickSize = decOf(tick);
    this.writeMarket(m);
  }

  /**
   * Hub hook (`market_resolved`). Without a winning token of this market the event only closes it: `resolved` is
   * final, so the positions would wait for a winner forever; a closed market is resolved from the Data API.
   */
  applyResolved(marketId: string, winningTokenId: string | null, ts: number): void {
    const m = this.get(marketId);
    if (!m || m.status === "resolved" || m.status === "canceled") return;
    const winner = m.tokens.find((t) => t.tokenId === winningTokenId)?.outcome ?? null;
    if (winner === null) {
      this.opts.logger?.warn({ market: m.id, winningTokenId }, "market resolved without a known winner");
      if (m.status === "open") this.close(m);
      return;
    }
    const prev = m.status;
    m.status = "resolved";
    m.acceptingOrders = false;
    m.winningOutcome = winner;
    this.writeMarket(m, { resolvedAt: ts });
    this.changed(m, prev);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.refresh(), this.opts.refreshMs ?? CATALOG_REFRESH_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Status refresh: reloads markets that are open (Gamma `closed` / `acceptingOrders`, CLOB params), closes
   * the ones past `endDate`, and resolves closed ones from the Data API. One run at a time; errors are logged.
   */
  refresh(): Promise<void> {
    this.refreshing ??= this.doRefresh().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  /* ------------------------------------------------------------ loading */

  private async load(id: string): Promise<MarketRuntime> {
    let venue: VenueMarket | undefined;
    for await (const m of this.opts.gamma.markets({ conditionIds: [id], limit: 1 })) {
      if (m.conditionId.toLowerCase() === id) venue = m;
    }
    if (!venue) throw new Error(`Market ${id} not found on Gamma`);
    return this.install(venue, this.markets.get(id)?.seriesId ?? null);
  }

  /** Gamma market + `/clob-markets` → the runtime record (created or updated in place) and its row. */
  private async install(venue: VenueMarket, seriesId: string | null): Promise<MarketRuntime> {
    let clob: ClobMarketInfo | null = null;
    try {
      clob = await this.opts.clob.clobMarket(venue.conditionId);
    } catch (err) {
      // Gamma's values still describe the market; the next refresh retries the CLOB.
      this.opts.logger?.warn(
        { market: venue.conditionId, err: (err as Error).message },
        "clob-markets failed, using Gamma params",
      );
    }
    if (venue.endDate === null) throw new Error(`Market ${venue.conditionId} has no endDate`);
    const id = venue.conditionId.toLowerCase();
    const prev = this.markets.get(id);
    // Without the CLOB answer a known market keeps its CLOB-derived params.
    const keep = clob === null && prev !== undefined;
    const feeSchedule = keep ? prev.feeSchedule : feeScheduleOf(venue, clob);
    const tick = clob?.tickSize ?? (keep ? prev.tick : venue.tickSize);
    const delay = takerDelayOf(venue, clob, prev, this.itodeMs());
    const next: MarketRuntime = {
      id,
      seriesId: seriesId ?? prev?.seriesId ?? null,
      slug: venue.slug,
      seriesSlug: venue.seriesSlug ?? prev?.seriesSlug ?? null,
      eventSlug: venue.eventSlug,
      title: venue.question,
      category:
        prev?.category ??
        categoryOf({
          slug: venue.eventSlug ?? venue.slug,
          title: venue.question,
          feeRate: feeSchedule?.rate ?? null,
        }),
      tokens: venue.tokens.map((t) => ({ outcome: t.outcome, tokenId: t.tokenId })),
      negRisk: clob?.negRisk ?? (keep ? prev.negRisk : venue.negRisk),
      tick,
      tickSize: decOf(tick),
      minOrderSize: clob?.minOrderSize ?? (keep ? prev.minOrderSize : venue.minOrderSize),
      feesEnabled: feeSchedule !== null,
      feeSchedule,
      takerDelayMode: delay.mode,
      takerDelayMs: delay.ms,
      startDate: venue.startDate,
      endDate: venue.endDate,
      status: statusOf(prev, venue),
      acceptingOrders: venue.acceptingOrders && !venue.closed && (prev === undefined || prev.status === "open"),
      winningOutcome: prev?.winningOutcome ?? null,
    };
    if (clob && !sameTokens(clob.tokenIds, next.tokens)) {
      this.opts.logger?.warn(
        { market: id, gamma: next.tokens, clob: clob.tokenIds },
        "clob-markets tokens differ from Gamma",
      );
    }
    const was = prev?.status;
    const m = prev ? Object.assign(prev, next) : next;
    this.markets.set(id, m);
    for (const t of m.tokens) this.tokens.set(t.tokenId, m);
    if (m.seriesId) {
      const series = await this.seriesInfo(m.seriesId).catch(() => null);
      if (series && !m.seriesSlug) m.seriesSlug = series.slug;
    }
    this.writeMarket(m);
    if (was !== undefined && was !== m.status) this.changed(m, was);
    return m;
  }

  /** Cached series (id, slug scheme); the first lookup upserts the `series` row. */
  private async seriesInfo(seriesId: string): Promise<SeriesInfo | null> {
    const hit = this.series.get(seriesId);
    if (hit) return hit;
    const s = await this.opts.gamma.seriesById(seriesId);
    if (!s) return null;
    const info: SeriesInfo = { id: s.id, slug: s.slug, title: s.title, ref: seriesRefOf(s) };
    this.series.set(seriesId, info);
    this.opts.enqueue({
      kind: "series",
      row: {
        id: s.id,
        slug: s.slug,
        title: s.title,
        category: categoryOf({ slug: s.slug, title: s.title, feeRate: null }),
        recurrence: s.recurrence,
        eventSlugPrefix: info.ref?.eventSlugPrefix ?? null,
        intervalSec: info.ref?.intervalSec ?? null,
        assetSymbol: assetSymbolOf(info.ref?.eventSlugPrefix ?? null),
        updatedAt: this.clock.now(),
      },
    });
    return info;
  }

  /** Fallback for series without an aligned slug scheme (or off it): the open market whose window contains `now`. */
  private async firstOpen(seriesId: string, now: number): Promise<VenueMarket | null> {
    const events = await this.opts.gamma.events({
      series_id: seriesId,
      closed: false,
      order: "endDate",
      ascending: true,
      limit: SERIES_EVENTS_LIMIT,
    });
    for (const ev of events) {
      for (const m of ev.markets) {
        if (!m.closed && m.endDate !== null && m.endDate > now && (ev.startTime ?? m.startDate ?? 0) <= now) return m;
      }
    }
    return null;
  }

  private findOfSeries(seriesId: string, pred: (m: MarketRuntime) => boolean): MarketRuntime | undefined {
    let best: MarketRuntime | undefined;
    for (const m of this.markets.values()) {
      if (m.seriesId === seriesId && pred(m) && (!best || m.endDate < best.endDate)) best = m;
    }
    return best;
  }

  /* ------------------------------------------------------------ refresh */

  private async doRefresh(): Promise<void> {
    this.closeExpired();
    const open: string[] = [];
    const closed: string[] = [];
    for (const m of this.markets.values()) {
      if (m.status === "open") open.push(m.id);
      else if (m.status === "closed") closed.push(m.id);
    }
    for (const id of open) {
      try {
        await this.ensure(id);
      } catch (err) {
        this.opts.logger?.warn({ market: id, err: (err as Error).message }, "catalog refresh failed");
      }
    }
    await this.checkResolutions(closed);
  }

  private applyResolution(r: Resolution): void {
    const m = this.get(r.conditionId);
    if (!m || m.status === "resolved" || m.status === "canceled" || r.kind === "pending" || !r.payouts) return;
    const prev = m.status;
    m.status = r.kind === "canceled" ? "canceled" : "resolved";
    m.acceptingOrders = false;
    m.winningOutcome = r.winnerIndex === null ? null : (m.tokens[r.winnerIndex]?.outcome ?? null);
    this.writeMarket(m, { payoutNumerators: r.payouts.map(String), resolvedAt: r.resolvedAt ?? this.clock.now() });
    this.changed(m, prev);
  }

  private changed(m: MarketRuntime, prev: MarketStatus): void {
    try {
      this.statusListener?.(m, prev);
    } catch (err) {
      this.opts.logger?.warn({ market: m.id, err: (err as Error).message }, "market status listener failed");
    }
  }

  /* ------------------------------------------------------------ rows */

  private writeMarket(m: MarketRuntime, extra: Record<string, unknown> = {}): void {
    const fs = m.feeSchedule;
    this.opts.enqueue({
      kind: "market",
      row: {
        id: m.id,
        seriesId: m.seriesId,
        eventSlug: m.eventSlug,
        title: m.title,
        category: m.category,
        outcomes: m.tokens.map((t) => t.outcome),
        tokenIds: Object.fromEntries(m.tokens.map((t) => [t.outcome, t.tokenId])),
        negRisk: m.negRisk,
        tickSizeMicros: m.tickSize,
        minOrderSizeMicros: m.minOrderSize,
        feeSchedule: fs
          ? {
              rate: toDec(fs.rate),
              exponent: String(fs.exponent),
              takerOnly: fs.takerOnly,
              rebateRate: toDec(fs.rebateRate),
            }
          : null,
        takerDelayMs: m.takerDelayMs,
        takerDelayMode: m.takerDelayMode ?? null,
        endDate: m.endDate,
        status: m.status,
        acceptingOrders: m.acceptingOrders,
        winningOutcome: m.winningOutcome,
        updatedAt: this.clock.now(),
        ...extra,
      },
    });
  }
}

/**
 * CLOB `fd` is what the venue charges by: its rate / exponent, with Gamma's `takerOnly` / `rebateRate`. Without
 * the CLOB answer, Gamma's schedule when fees are enabled. No fee → `null`.
 */
export function feeScheduleOf(
  venue: Pick<VenueMarket, "feesEnabled" | "feeSchedule"> | null,
  clob: Pick<ClobMarketInfo, "feeRate" | "feeExponent"> | null,
): FeeSchedule | null {
  if (clob) {
    if (clob.feeRate <= 0n) return null;
    return {
      rate: clob.feeRate,
      exponent: clob.feeExponent,
      takerOnly: venue?.feeSchedule?.takerOnly ?? true,
      rebateRate: venue?.feeSchedule?.rebateRate ?? 0n,
    };
  }
  return venue?.feesEnabled && venue.feeSchedule && venue.feeSchedule.rate > 0n ? { ...venue.feeSchedule } : null;
}

/** Resolved / canceled stay; otherwise Gamma's `closed`. */
function statusOf(prev: MarketRuntime | undefined, venue: VenueMarket): MarketStatus {
  if (prev && (prev.status === "resolved" || prev.status === "canceled")) return prev.status;
  if (prev?.status === "closed") return "closed";
  return venue.closed ? "closed" : "open";
}

/** 900 → "15m", 3600 → "1h", 86400 → "1d". */
function intervalLabel(sec: number): string {
  if (sec % 86_400 === 0) return `${sec / 86_400}d`;
  if (sec % 3_600 === 0) return `${sec / 3_600}h`;
  return `${Math.round(sec / 60)}m`;
}

function sameTokens(clobIds: readonly string[], tokens: readonly { tokenId: string }[]): boolean {
  return clobIds.length === tokens.length && tokens.every((t) => clobIds.includes(t.tokenId));
}
