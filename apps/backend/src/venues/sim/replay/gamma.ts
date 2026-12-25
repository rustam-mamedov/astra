/**
 * Gamma side of the replay server: the objects of `gamma` records (upserts, already
 * rebased) answer the read endpoints `GammaClient` uses —
 *
 *   GET /markets/slug/:slug · GET /events/slug/:slug · GET /series?slug= · GET /series/:id
 *   GET /events?series_id=&slug=&closed=&order=&ascending=&limit=&offset=
 *   GET /markets/keyset?slug=&condition_ids=&closed=&limit=&after_cursor= → { markets, next_cursor? }
 *   GET /events/keyset?slug=&series_id=&closed=&limit=&after_cursor=      → { events, next_cursor? }
 *
 * An event's `markets` and a series' `events` are composed from the latest objects, so a market upsert
 * (`closed: true` after resolution) shows everywhere. Objects not seen yet do not exist (404 / absent).
 */

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);
const closedOf = (o: Obj): boolean => o.closed === true;

export interface GammaResponse {
  status: number;
  body: unknown;
}

const NOT_FOUND: GammaResponse = { status: 404, body: { type: "not found error", error: "not found" } };

export class GammaStore {
  private readonly markets = new Map<string, Obj>();
  /** Events without `markets`; `marketSlugs` keeps their order. */
  private readonly events = new Map<string, { raw: Obj; marketSlugs: string[] }>();
  private readonly series = new Map<string, Obj>();

  apply(msg: unknown): void {
    if (!isObj(msg) || !isObj(msg.data)) return;
    const d = msg.data;
    if (msg.type === "market") this.upsertMarket(d, null);
    else if (msg.type === "event") this.upsertEvent(d);
    else if (msg.type === "series") {
      const slug = str(d.slug);
      if (slug) this.series.set(slug, d);
    }
  }

  reset(): void {
    this.markets.clear();
    this.events.clear();
    this.series.clear();
  }

  private upsertMarket(m: Obj, event: Obj | null): void {
    const slug = str(m.slug);
    if (!slug) return;
    const ref = event ? { slug: event.slug, seriesSlug: seriesSlugOf(event) } : null;
    const prev = this.markets.get(slug);
    const events = Array.isArray(m.events) ? m.events : ref ? [ref] : (prev?.events ?? undefined);
    this.markets.set(slug, events === undefined ? m : { ...m, events });
    const evSlug = event ? str(event.slug) : Array.isArray(events) && isObj(events[0]) ? str(events[0].slug) : null;
    const ev = evSlug ? this.events.get(evSlug) : undefined;
    if (ev && !ev.marketSlugs.includes(slug)) ev.marketSlugs.push(slug);
  }

  private upsertEvent(e: Obj): void {
    const slug = str(e.slug);
    if (!slug) return;
    const { markets, ...raw } = e;
    const prev = this.events.get(slug);
    const entry = { raw, marketSlugs: prev?.marketSlugs ?? [] };
    this.events.set(slug, entry);
    if (Array.isArray(markets)) for (const m of markets) if (isObj(m)) this.upsertMarket(m, e);
  }

  private eventJson(slug: string): Obj | null {
    const e = this.events.get(slug);
    if (!e) return null;
    return { ...e.raw, markets: e.marketSlugs.map((s) => this.markets.get(s)).filter(isObj) };
  }

  private seriesJson(s: Obj): Obj {
    const own = Array.isArray(s.events) ? s.events.filter(isObj) : [];
    const bySlug = new Map<string, Obj>();
    for (const e of own) if (str(e.slug)) bySlug.set(str(e.slug)!, e);
    for (const { raw } of this.events.values()) if (inSeries(raw, s)) bySlug.set(str(raw.slug)!, raw);
    const events = [...bySlug.values()].sort((a, b) => timeOf(a) - timeOf(b));
    return { ...s, events };
  }

  handle(method: string, url: URL): GammaResponse | null {
    if (method !== "GET") return null;
    const p = url.pathname.replace(/\/+$/, "");
    const q = url.searchParams;
    let m: RegExpExecArray | null;
    if ((m = /^\/markets\/slug\/([^/]+)$/.exec(p))) {
      const raw = this.markets.get(decodeURIComponent(m[1]!));
      return raw ? { status: 200, body: raw } : NOT_FOUND;
    }
    if ((m = /^\/events\/slug\/([^/]+)$/.exec(p))) {
      const ev = this.eventJson(decodeURIComponent(m[1]!));
      return ev ? { status: 200, body: ev } : NOT_FOUND;
    }
    if ((m = /^\/series\/([^/]+)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      const s = [...this.series.values()].find((x) => str(x.id) === id);
      return s ? { status: 200, body: this.seriesJson(s) } : NOT_FOUND;
    }
    if (p === "/series") {
      const slugs = q.getAll("slug");
      const list = [...this.series.values()].filter((s) => slugs.length === 0 || slugs.includes(str(s.slug)!));
      return { status: 200, body: page(list, q).items.map((s) => this.seriesJson(s)) };
    }
    if (p === "/events") return { status: 200, body: page(this.filterEvents(q), q).items };
    if (p === "/events/keyset") {
      const r = page(this.filterEvents(q), q);
      return { status: 200, body: r.next === null ? { events: r.items } : { events: r.items, next_cursor: r.next } };
    }
    if (p === "/markets/keyset") {
      const slugs = q.getAll("slug");
      const cids = q.getAll("condition_ids").map((c) => c.toLowerCase());
      const closed = q.get("closed");
      const list = [...this.markets.values()].filter(
        (mk) =>
          (slugs.length === 0 || slugs.includes(str(mk.slug)!)) &&
          (cids.length === 0 || cids.includes(String(mk.conditionId).toLowerCase())) &&
          (closed === null || String(closedOf(mk)) === closed),
      );
      const r = page(list, q);
      return { status: 200, body: r.next === null ? { markets: r.items } : { markets: r.items, next_cursor: r.next } };
    }
    return null;
  }

  private filterEvents(q: URLSearchParams): Obj[] {
    const slugs = q.getAll("slug");
    const seriesId = q.get("series_id");
    const closed = q.get("closed");
    const series =
      seriesId === null ? null : ([...this.series.values()].find((s) => str(s.id) === seriesId) ?? { id: seriesId });
    const list = [...this.events.keys()]
      .map((slug) => this.eventJson(slug)!)
      .filter(
        (e) =>
          (slugs.length === 0 || slugs.includes(str(e.slug)!)) &&
          (series === null || inSeries(e, series)) &&
          (closed === null || String(closedOf(e)) === closed),
      );
    const order = q.get("order");
    if (order) {
      const dir = q.get("ascending") === "false" ? -1 : 1;
      list.sort((a, b) => dir * (Date.parse(String(a[order] ?? "")) - Date.parse(String(b[order] ?? "")) || 0));
    }
    return list;
  }
}

function seriesSlugOf(e: Obj): string | null {
  if (typeof e.seriesSlug === "string") return e.seriesSlug;
  const s = Array.isArray(e.series) ? e.series.find(isObj) : undefined;
  return s ? str(s.slug) : null;
}

function inSeries(e: Obj, s: Obj): boolean {
  if (s.slug !== undefined && seriesSlugOf(e) === s.slug) return true;
  return (
    Array.isArray(e.series) &&
    e.series.some(
      (x) =>
        isObj(x) && ((s.id !== undefined && str(x.id) === str(s.id)) || (s.slug !== undefined && x.slug === s.slug)),
    )
  );
}

function timeOf(e: Obj): number {
  const t = Date.parse(String(e.startTime ?? e.endDate ?? ""));
  return Number.isFinite(t) ? t : 0;
}

/** Offset paging: `offset` or an opaque `after_cursor` (base64url of the offset), `limit` ≤ 500 (default 100). */
function page<T>(list: T[], q: URLSearchParams): { items: T[]; next: string | null } {
  const limit = Math.min(500, Math.max(1, Number(q.get("limit") ?? 100) || 100));
  const cursor = q.get("after_cursor");
  const from = cursor ? Number(Buffer.from(cursor, "base64url").toString()) || 0 : Number(q.get("offset") ?? 0) || 0;
  const items = list.slice(from, from + limit);
  const next = from + limit < list.length ? Buffer.from(String(from + limit)).toString("base64url") : null;
  return { items, next };
}
