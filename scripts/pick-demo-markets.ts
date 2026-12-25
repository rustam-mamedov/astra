/**
 * Picks the real Polymarket markets of the demo strategy manifests from the public Gamma API
 * (read-only GETs, no credentials) and prints them — or writes them next to a strategy version:
 *
 *   node scripts/pick-demo-markets.ts                  # print what would be committed
 *   node scripts/pick-demo-markets.ts --write 1.0.0    # write the data modules of strategy version 1.0.0
 *
 * Written modules (a released version is immutable: pick markets for a NEW version):
 * - `crypto-updown-momentum/<v>/series.ts` — BTC / ETH / SOL / XRP 15m series (Gamma id + slug);
 * - `spread-market-maker/<v>/markets.ts` — 10 liquid binary markets (≥ 7 days to go, tick 1¢, spread ≤ 2¢, mid
 *   10–90¢, no taker delay), spread over categories;
 * - `favorite-near-resolution/<v>/markets.ts` — 20 binary markets resolving within 12 h – 10 days that already
 *   have a favorite priced 80–98.5¢, preferring Sports, Politics and Crypto.
 * Liquidity and volume are not copied into the manifests: the UI reads the live values of the market rows.
 * Standalone on purpose (Node ≥ 24 strips the types): no workspace imports, nothing but `fetch`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const GAMMA = "https://gamma-api.polymarket.com";
const STRATEGIES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../apps/backend/src/strategies");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const SERIES_SLUGS = ["btc-up-or-down-15m", "eth-up-or-down-15m", "sol-up-or-down-15m", "xrp-up-or-down-15m"];
const EVENT_PAGES = 10;
const MM_COUNT = 10;
const FAV_COUNT = 20;
const FAV_CATEGORIES = ["Sports", "Politics", "Crypto"];

/** Tag slug → manifest category, first match wins (Gamma markets carry no category; their events carry tags). */
const CATEGORY_TAGS: [string, string][] = [
  ["sports", "Sports"],
  ["crypto", "Crypto"],
  ["politics", "Politics"],
  ["elections", "Politics"],
  ["geopolitics", "Politics"],
  ["economy", "Economics"],
  ["fed", "Economics"],
  ["finance", "Finance"],
  ["stocks", "Finance"],
  ["tech", "Tech"],
  ["ai", "Tech"],
  ["business", "Business"],
  ["pop-culture", "Culture"],
  ["culture", "Culture"],
];

interface RawTag {
  slug?: string;
  label?: string;
}
interface RawMarket {
  conditionId?: string;
  question?: string;
  slug?: string;
  outcomes?: string;
  outcomePrices?: string;
  endDate?: string;
  active?: boolean;
  closed?: boolean;
  acceptingOrders?: boolean;
  enableOrderBook?: boolean;
  bestBid?: number;
  bestAsk?: number;
  orderPriceMinTickSize?: number;
  liquidityNum?: number;
  volume24hr?: number;
  secondsDelay?: number | null;
}
interface RawEvent {
  slug: string;
  title?: string;
  tags?: RawTag[];
  markets?: RawMarket[];
}
interface RawSeries {
  id: string | number;
  slug: string;
  title: string;
  recurrence?: string;
}

interface Picked {
  id: string;
  slug: string;
  title: string;
  category: string;
  endDate: string;
  outcomes: string[];
  eventSlug: string;
  /** Sort key and report only (never committed). */
  volume24h: number;
  note: string;
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${GAMMA}${path}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`GET ${path} → HTTP ${res.status}`);
  return (await res.json()) as T;
}

const jsonList = (s: string | undefined): string[] => {
  try {
    const v = JSON.parse(s ?? "[]") as unknown;
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};

function categoryOf(ev: RawEvent): string {
  const slugs = (ev.tags ?? []).map((t) => (t.slug ?? "").toLowerCase());
  for (const [tag, category] of CATEGORY_TAGS) if (slugs.includes(tag)) return category;
  return ev.tags?.[0]?.label ?? "Other";
}

/** Open binary CLOB market that accepts orders. */
function tradable(m: RawMarket): boolean {
  return (
    !!m.conditionId &&
    m.active === true &&
    m.closed !== true &&
    m.acceptingOrders === true &&
    m.enableOrderBook === true &&
    jsonList(m.outcomes).length === 2
  );
}

/** Market question; a bare line of a game event ("Spread: Spain (-2.5)") gets the event title in front. */
function titleOf(ev: RawEvent, m: RawMarket): string {
  const question = (m.question ?? "").trim();
  const event = (ev.title ?? "").replace(/\s*-\s*More Markets$/i, "").trim();
  if (!event || question.endsWith("?") || question.includes(event)) return question;
  return `${event} — ${question}`;
}

function toPicked(ev: RawEvent, m: RawMarket, note: string): Picked {
  return {
    id: m.conditionId!,
    slug: m.slug ?? "",
    title: titleOf(ev, m),
    category: categoryOf(ev),
    endDate: new Date(m.endDate!).toISOString(),
    outcomes: jsonList(m.outcomes),
    eventSlug: ev.slug,
    volume24h: m.volume24hr ?? 0,
    note,
  };
}

/** Round-robin over categories (in `order` first, then the rest by volume) so one category cannot fill the list. */
function diversify(cands: Picked[], count: number, order: string[] = []): Picked[] {
  const byCat = new Map<string, Picked[]>();
  for (const c of [...cands].sort((a, b) => b.volume24h - a.volume24h)) {
    const list = byCat.get(c.category) ?? [];
    list.push(c);
    byCat.set(c.category, list);
  }
  const cats = [...order.filter((c) => byCat.has(c)), ...[...byCat.keys()].filter((c) => !order.includes(c))];
  const out: Picked[] = [];
  while (out.length < count && cats.some((c) => (byCat.get(c)?.length ?? 0) > 0)) {
    for (const c of cats) {
      const next = byCat.get(c)?.shift();
      if (next && out.length < count) out.push(next);
    }
  }
  return out;
}

async function pickSeries(): Promise<RawSeries[]> {
  const out: RawSeries[] = [];
  for (const slug of SERIES_SLUGS) {
    const [s] = await get<RawSeries[]>(`/series?slug=${encodeURIComponent(slug)}`);
    if (!s) throw new Error(`Series ${slug} not found`);
    if (s.recurrence !== "15m") throw new Error(`Series ${slug}: recurrence ${s.recurrence}, expected 15m`);
    out.push({ id: String(s.id), slug: s.slug, title: s.title, recurrence: s.recurrence });
  }
  return out;
}

async function loadEvents(): Promise<RawEvent[]> {
  const events: RawEvent[] = [];
  for (let page = 0; page < EVENT_PAGES; page++) {
    const batch = await get<RawEvent[]>(
      `/events?closed=false&active=true&order=volume24hr&ascending=false&limit=100&offset=${page * 100}`,
    );
    events.push(...batch);
    if (batch.length < 100) break;
  }
  return events;
}

/** One market per event: the event's main market (same slug) when it passes `accept`, else the highest-volume one. */
function bestPerEvent(events: RawEvent[], accept: (m: RawMarket) => string | null): Picked[] {
  const out: Picked[] = [];
  for (const ev of events) {
    let best: Picked | null = null;
    for (const m of ev.markets ?? []) {
      if (!tradable(m)) continue;
      const note = accept(m);
      if (note === null) continue;
      const p = toPicked(ev, m, note);
      if (m.slug === ev.slug) {
        best = p;
        break;
      }
      if (!best || p.volume24h > best.volume24h) best = p;
    }
    if (best) out.push(best);
  }
  return out;
}

function pickMarketMaking(events: RawEvent[], now: number): Picked[] {
  const cands = bestPerEvent(events, (m) => {
    const bid = m.bestBid ?? 0;
    const ask = m.bestAsk ?? 0;
    const mid = (bid + ask) / 2;
    const ok =
      m.orderPriceMinTickSize === 0.01 &&
      !m.secondsDelay &&
      Date.parse(m.endDate ?? "") >= now + 7 * DAY &&
      bid > 0 &&
      ask > bid &&
      ask - bid <= 0.02 + 1e-9 &&
      mid >= 0.1 &&
      mid <= 0.9 &&
      (m.liquidityNum ?? 0) >= 20_000 &&
      (m.volume24hr ?? 0) >= 5_000;
    return ok ? `bid ${bid} / ask ${ask}, liq ${Math.trunc(m.liquidityNum ?? 0)}` : null;
  });
  return diversify(cands, MM_COUNT);
}

function pickFavorites(events: RawEvent[], now: number): Picked[] {
  const cands = bestPerEvent(events, (m) => {
    const end = Date.parse(m.endDate ?? "");
    const top = Math.max(...jsonList(m.outcomePrices).map(Number));
    const ok =
      end >= now + 12 * HOUR &&
      end <= now + 10 * DAY &&
      top >= 0.8 &&
      top <= 0.985 &&
      (m.liquidityNum ?? 0) >= 5_000 &&
      (m.volume24hr ?? 0) >= 5_000;
    return ok ? `favorite ${top}, ends ${m.endDate}` : null;
  });
  // Sports / Politics / Crypto are preferred; other categories only fill a short list.
  const preferred = cands.filter((c) => FAV_CATEGORIES.includes(c.category));
  return diversify(preferred.length >= FAV_COUNT ? preferred : cands, FAV_COUNT, FAV_CATEGORIES);
}

/* ---------------------------------------------------------------- output */

const q = (s: string): string => JSON.stringify(s);

function seriesModule(series: RawSeries[], stamp: string): string {
  const rows = series.map(
    (s) =>
      `  { seriesId: ${q(String(s.id))}, slug: ${q(s.slug)}, title: ${q(s.title)}, asset: ${q(s.slug.split("-")[0]!)} },`,
  );
  return `/**
 * Crypto Up/Down 15m series of this version. Generated by \`scripts/pick-demo-markets.ts\`
 * from Gamma on ${stamp}; \`seriesId\` is the Gamma series id (\`series.id\`, the id bots select).
 */
export const SERIES = [
${rows.join("\n")}
] as const;
`;
}

function marketsModule(name: string, what: string, list: Picked[], stamp: string): string {
  const rows = list.map(
    (m) =>
      `  // ${m.slug}\n  { id: ${q(m.id)}, kind: "market", title: ${q(m.title)}, category: ${q(m.category)}, endDate: ${q(
        m.endDate,
      )}, outcomes: [${m.outcomes.map(q).join(", ")}] },`,
  );
  return `import type { StrategyMarket } from "@astra/shared";

/**
 * ${what}
 * Generated by \`scripts/pick-demo-markets.ts\` from Gamma on ${stamp}; \`id\` is the conditionId, the comment is
 * the market slug.
 */
export const ${name}: readonly StrategyMarket[] = [
${rows.join("\n")}
];
`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const wi = args.indexOf("--write");
  const version = wi >= 0 ? args[wi + 1] : undefined;
  if (wi >= 0 && !/^\d+\.\d+\.\d+$/.test(version ?? "")) throw new Error("--write needs a semver version, e.g. 1.0.0");

  const now = Date.now();
  const stamp = new Date(now).toISOString().slice(0, 10);
  const series = await pickSeries();
  const events = await loadEvents();
  const mm = pickMarketMaking(events, now);
  const fav = pickFavorites(events, now);
  if (mm.length < 8) throw new Error(`Only ${mm.length} market-making candidates (need ≥ 8)`);
  if (fav.length < 15) throw new Error(`Only ${fav.length} favorite candidates (need ≥ 15)`);

  const files: [string, string][] = [
    ["crypto-updown-momentum", seriesModule(series, stamp)],
    [
      "spread-market-maker",
      marketsModule("MM_MARKETS", "Liquid long-dated binary markets for market making.", mm, stamp),
    ],
    [
      "favorite-near-resolution",
      marketsModule("FAVORITE_MARKETS", "Binary markets close to resolution with a clear favorite.", fav, stamp),
    ],
  ];
  const report = [
    ...series.map((s) => `series  ${s.id}  ${s.slug}`),
    ...mm.map((m) => `mm      ${m.category.padEnd(10)} ${m.title} | ${m.slug}  (${m.note})`),
    ...fav.map((m) => `fav     ${m.category.padEnd(10)} ${m.title} | ${m.slug}  (${m.note})`),
  ];
  console.error(report.join("\n"));
  if (!version) {
    for (const [, src] of files) console.log(src);
    return;
  }
  for (const [id, src] of files) {
    const file = join(STRATEGIES_DIR, id, version, id === "crypto-updown-momentum" ? "series.ts" : "markets.ts");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, src);
    console.error(`wrote ${file}`);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
