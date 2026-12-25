import { formatDec, ONE, parseDec } from "@astra/shared";
import { keccak256, stringToHex } from "viem";
import type { Hex, Side } from "../../types.js";
import { nearest, type ReplayRecord, type ReplaySource } from "./records.js";

/**
 * Synthetic replay session (the E2E tests and the demo run on it): a deterministic, seeded few-minute session around a
 * 15-minute boundary `B` of the BTC series, in the replay NDJSON format. Contents:
 *
 * - `btcPrev` — BTC 15m window ending at `B`: Up is the favourite (0.9 → 0.98) while BTC stays above the window's
 *   opening price; stops accepting orders at `B`, resolves Up at `B + 20 s` (`market_resolved`, Gamma `closed`);
 * - `btcNext` — the next window `[B, B + 900)`: ~0.50 before `B`, then follows BTC against its opening price; a
 *   session long enough resolves it by that rule at its end + 20 s;
 * - `btcLater` — the window after, listed mid-session (`new_market` + Gamma) at `B + 60 s`;
 * - `mm` — a liquid two-sided market around 0.46 (depth 6, frequent level changes, trades on both tokens);
 * - `fav` — a favourite near resolution: tick 0.01 → 0.001 (`tick_size_change`), 0.95 → 0.98, closes and
 *   resolves Yes inside the session;
 * - PolyBolt `price.crypto` / `price.crypto.twap` (60 s) for btcusd every second, with subscribe snapshots;
 * - Binance `btcusdt@bookTicker` every 500 ms.
 *
 * Books of the two tokens mirror each other (`bid(Down) = 1 − ask(Up)`); every `price_change` item carries the
 * best prices after that item, as `MarketWs` checks them. Trades take liquidity level by level, and some sweep
 * two or three levels, so resting orders at typical prices (best level, one or two ticks behind) get crossed.
 */

export const SIM_SERIES = {
  id: "10192",
  slug: "btc-up-or-down-15m",
  eventSlugPrefix: "btc-updown-15m",
  intervalSec: 900,
} as const;

export interface SimSessionOptions {
  seed?: number;
  /** The series boundary inside the session, unix s (multiple of 900; default 1790376300). */
  boundarySec?: number;
  /** Session start before the boundary, s (default 120). */
  leadSec?: number;
  /** Session end after the boundary, s (default 120). */
  tailSec?: number;
  /**
   * Identity of the `mm` / `fav` markets (default: synthetic ids). The committed fixture uses markets of the demo
   * strategies' lists, so bots can select them in sim.
   */
  identities?: Partial<Record<"mm" | "fav", { conditionId: Hex; question: string }>>;
}

export interface SimSessionMarket {
  name: string;
  question: string;
  slug: string;
  eventSlug: string;
  eventId: string;
  marketId: string;
  conditionId: Hex;
  /** Primary (Up / Yes) first. */
  tokens: [string, string];
  outcomes: [string, string];
  /** Tick size at the session start. */
  tickSize: string;
  /** Window start (series markets). */
  startMs: number | null;
  endMs: number;
  feesEnabled: boolean;
  /** First appearance (Gamma and market WS). */
  listedAtMs: number;
  winner: string | null;
  resolvedAtMs: number | null;
}

export interface SimSession {
  records: ReplayRecord[];
  startMs: number;
  endMs: number;
  boundaryMs: number;
  markets: Record<"btcPrev" | "btcNext" | "btcLater" | "mm" | "fav", SimSessionMarket>;
}

/* ---------------------------------------------------------------- helpers */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
const px = (v: bigint) => formatDec(v);
const tickMicros = (tick: string) => parseDec(tick);
const hms = (ms: number) => iso(ms).slice(11, 16);

const FEE_SCHEDULE_CRYPTO = { exponent: 1, rate: 0.07, takerOnly: true, rebateRate: 0.2 };

/* ---------------------------------------------------------------- binary book */

interface LevelChange {
  side: Side;
  price: bigint;
  size: bigint;
}

class BinaryBook {
  /** Levels of the primary token; the complement is their mirror. */
  readonly bids = new Map<bigint, bigint>();
  readonly asks = new Map<bigint, bigint>();

  constructor(
    readonly m: SimSessionMarket,
    public tick: bigint,
    private readonly g: Gen,
  ) {}

  bestBid(): bigint | null {
    let b: bigint | null = null;
    for (const p of this.bids.keys()) if (b === null || p > b) b = p;
    return b;
  }

  bestAsk(): bigint | null {
    let a: bigint | null = null;
    for (const p of this.asks.keys()) if (a === null || p < a) a = p;
    return a;
  }

  private bookEvent(t: number, assetId: string, bids: [bigint, bigint][], asks: [bigint, bigint][]) {
    const lv = (l: [bigint, bigint][]) => l.map(([p, s]) => ({ price: px(p), size: px(s) }));
    return {
      market: this.m.conditionId,
      asset_id: assetId,
      timestamp: String(t),
      hash: this.g.hex(40),
      // The venue lists the best level last.
      bids: lv([...bids].sort((a, b) => (a[0] < b[0] ? -1 : 1))),
      asks: lv([...asks].sort((a, b) => (a[0] > b[0] ? -1 : 1))),
      tick_size: formatDec(this.tick),
      min_order_size: "5",
      event_type: "book",
    };
  }

  /** `book` events of both tokens. */
  snapshot(t: number): void {
    const bids = [...this.bids];
    const asks = [...this.asks];
    const mirror = (l: [bigint, bigint][]) => l.map(([p, s]) => [ONE - p, s] as [bigint, bigint]);
    this.g.push(t, "market", [
      this.bookEvent(t, this.m.tokens[0], bids, asks),
      this.bookEvent(t, this.m.tokens[1], mirror(asks), mirror(bids)),
    ]);
  }

  /** Applies the changes in order and emits one `price_change` with a primary and a mirrored item for each. */
  apply(t: number, changes: LevelChange[]): void {
    if (changes.length === 0) return;
    const items: Record<string, string>[] = [];
    for (const c of changes) {
      const book = c.side === "BUY" ? this.bids : this.asks;
      if (c.size === 0n) book.delete(c.price);
      else book.set(c.price, c.size);
      const bb = this.bestBid();
      const ba = this.bestAsk();
      items.push({
        asset_id: this.m.tokens[0],
        price: px(c.price),
        size: px(c.size),
        side: c.side,
        hash: this.g.hex(40),
        best_bid: px(bb ?? 0n),
        best_ask: px(ba ?? 0n),
      });
      items.push({
        asset_id: this.m.tokens[1],
        price: px(ONE - c.price),
        size: px(c.size),
        side: c.side === "BUY" ? "SELL" : "BUY",
        hash: this.g.hex(40),
        best_bid: px(ba === null ? 0n : ONE - ba),
        best_ask: px(bb === null ? 0n : ONE - bb),
      });
    }
    this.g.push(t, "market", {
      market: this.m.conditionId,
      price_changes: items,
      timestamp: String(t),
      event_type: "price_change",
    });
  }

  /** Moves the ladder to `bestBid` / `bestBid + spread·tick` with `depth` levels a side; keeps sizes of kept levels. */
  recenter(t: number, bestBid: bigint, spreadTicks: number, depth: number): void {
    const tb = new Map<bigint, bigint>();
    const ta = new Map<bigint, bigint>();
    const keep = (cur: bigint | undefined) => (cur !== undefined && cur >= 20n * ONE ? cur : this.g.size(40, 900));
    for (let k = 0; k < depth; k++) {
      const pb = bestBid - BigInt(k) * this.tick;
      if (pb >= this.tick) tb.set(pb, keep(this.bids.get(pb)));
      const pa = bestBid + BigInt(spreadTicks + k) * this.tick;
      if (pa <= ONE - this.tick) ta.set(pa, keep(this.asks.get(pa)));
    }
    // One level a step changes size (orders come and go).
    const all: [Side, bigint][] = [
      ...[...tb.keys()].map((p): [Side, bigint] => ["BUY", p]),
      ...[...ta.keys()].map((p): [Side, bigint] => ["SELL", p]),
    ];
    const [js, jp] = all[Math.floor(this.g.rand() * all.length)]!;
    (js === "BUY" ? tb : ta).set(jp, this.g.size(40, 900));
    const changes: LevelChange[] = [];
    for (const p of this.bids.keys()) if (!tb.has(p)) changes.push({ side: "BUY", price: p, size: 0n });
    for (const p of this.asks.keys()) if (!ta.has(p)) changes.push({ side: "SELL", price: p, size: 0n });
    for (const [p, s] of tb) if (this.bids.get(p) !== s) changes.push({ side: "BUY", price: p, size: s });
    for (const [p, s] of ta) if (this.asks.get(p) !== s) changes.push({ side: "SELL", price: p, size: s });
    this.apply(t, changes);
  }

  /**
   * A taker order of `size` shares on the primary token, filled level by level (one `last_trade_price` per level).
   * `onComplement` reports it on the other token (price `1 − p`, opposite side), as the venue does for trades there.
   */
  trade(t: number, side: Side, size: bigint, onComplement: boolean): void {
    const levels =
      side === "BUY"
        ? [...this.asks].sort((a, b) => (a[0] < b[0] ? -1 : 1))
        : [...this.bids].sort((a, b) => (a[0] > b[0] ? -1 : 1));
    let rem = size;
    const changes: LevelChange[] = [];
    for (const [p, s] of levels) {
      if (rem <= 0n) break;
      const f = rem < s ? rem : s;
      rem -= f;
      this.g.push(t, "market", {
        market: this.m.conditionId,
        asset_id: onComplement ? this.m.tokens[1] : this.m.tokens[0],
        price: px(onComplement ? ONE - p : p),
        size: px(f),
        side: onComplement ? (side === "BUY" ? "SELL" : "BUY") : side,
        fee_rate_bps: "0",
        timestamp: String(t),
        transaction_hash: this.g.hex(64, true),
        event_type: "last_trade_price",
      });
      changes.push({ side: side === "BUY" ? "SELL" : "BUY", price: p, size: s - f });
    }
    this.apply(t, changes);
  }
}

/* ---------------------------------------------------------------- generator */

class Gen {
  readonly records: ReplayRecord[] = [];
  readonly rand: () => number;

  constructor(
    seed: number,
    private readonly idSeed: string,
  ) {
    this.rand = mulberry32(seed);
  }

  push(t: number, source: ReplaySource, msg: unknown): void {
    this.records.push({ t, source, msg });
  }

  hex(n: number, prefixed = false): string {
    let s = "";
    for (let i = 0; i < n; i++) s += Math.floor(this.rand() * 16).toString(16);
    return prefixed ? `0x${s}` : s;
  }

  /** Shares, 2 dp, uniform in [lo, hi]. */
  size(lo: number, hi: number): bigint {
    return BigInt(nearest((lo + this.rand() * (hi - lo)) * 100)) * 10_000n;
  }

  between(lo: number, hi: number): number {
    return lo + this.rand() * (hi - lo);
  }

  id(label: string): Hex {
    return keccak256(stringToHex(`astra-sim:${this.idSeed}:${label}`));
  }

  tokenId(label: string): string {
    return BigInt(this.id(label)).toString();
  }
}

export function generateSimSession(opts: SimSessionOptions = {}): SimSession {
  const seed = opts.seed ?? 1;
  const B = (opts.boundarySec ?? 1_790_376_300) * 1000;
  if (B % (SIM_SERIES.intervalSec * 1000) !== 0) throw new Error("boundarySec must be a multiple of 900");
  const S = B - (opts.leadSec ?? 120) * 1000;
  const E = B + (opts.tailSec ?? 120) * 1000;
  const g = new Gen(seed, String(seed));
  const W = SIM_SERIES.intervalSec * 1000;

  /* ------------------------------------------------------------ markets */

  let nextId = 9_100_001;
  const market = (
    name: string,
    o: Omit<SimSessionMarket, "name" | "eventId" | "marketId" | "conditionId" | "tokens" | "winner" | "resolvedAtMs">,
  ): SimSessionMarket => ({
    name,
    ...o,
    eventId: String(nextId++),
    marketId: String(nextId++),
    conditionId: opts.identities?.[name as "mm" | "fav"]?.conditionId ?? g.id(`${name}:condition`),
    tokens: [g.tokenId(`${name}:${o.outcomes[0]}`), g.tokenId(`${name}:${o.outcomes[1]}`)],
    winner: null,
    resolvedAtMs: null,
  });
  const btc = (name: string, startMs: number, listedAtMs: number) => {
    const slug = `${SIM_SERIES.eventSlugPrefix}-${startMs / 1000}`;
    return market(name, {
      question: `Bitcoin Up or Down - ${hms(startMs)}-${hms(startMs + W)} UTC (sim)`,
      slug,
      eventSlug: slug,
      outcomes: ["Up", "Down"],
      tickSize: "0.01",
      startMs,
      endMs: startMs + W,
      feesEnabled: true,
      listedAtMs,
    });
  };
  const markets = {
    btcPrev: btc("btcPrev", B - W, S),
    btcNext: btc("btcNext", B, S),
    btcLater: btc("btcLater", B + W, B + 60_000),
    mm: market("mm", {
      question: opts.identities?.mm?.question ?? "Sim: Will it rain in Helsinki on October 1?",
      slug: "sim-helsinki-rain-oct-1",
      eventSlug: "sim-helsinki-rain-oct-1",
      outcomes: ["Yes", "No"],
      tickSize: "0.01",
      startMs: null,
      endMs: S + 30 * 86_400_000,
      feesEnabled: false,
      listedAtMs: S,
    }),
    fav: market("fav", {
      question: opts.identities?.fav?.question ?? "Sim: Will Team A win the final?",
      slug: "sim-team-a-wins-final",
      eventSlug: "sim-team-a-wins-final",
      outcomes: ["Yes", "No"],
      tickSize: "0.01",
      startMs: null,
      endMs: S + 200_000,
      feesEnabled: false,
      listedAtMs: S,
    }),
  };

  /* ------------------------------------------------------------ Gamma */

  const series = [markets.btcPrev, markets.btcNext, markets.btcLater];
  const isSeries = (m: SimSessionMarket) => series.includes(m);
  const gammaMarket = (m: SimSessionMarket, over: Record<string, unknown> = {}) => ({
    id: m.marketId,
    question: m.question,
    conditionId: m.conditionId,
    slug: m.slug,
    startDate: iso(m.listedAtMs - 86_400_000),
    ...(m.startMs !== null ? { eventStartTime: iso(m.startMs) } : {}),
    endDate: iso(m.endMs),
    outcomes: JSON.stringify(m.outcomes),
    outcomePrices: JSON.stringify(["0.5", "0.5"]),
    clobTokenIds: JSON.stringify(m.tokens),
    active: true,
    closed: false,
    acceptingOrders: true,
    enableOrderBook: true,
    orderPriceMinTickSize: Number(m.tickSize),
    orderMinSize: 5,
    negRisk: false,
    feesEnabled: m.feesEnabled,
    ...(m.feesEnabled ? { feeSchedule: FEE_SCHEDULE_CRYPTO } : {}),
    events: [{ slug: m.eventSlug, ...(isSeries(m) ? { seriesSlug: SIM_SERIES.slug } : {}) }],
    ...over,
  });
  const seriesRef = {
    id: SIM_SERIES.id,
    ticker: SIM_SERIES.slug,
    slug: SIM_SERIES.slug,
    title: "BTC Up or Down 15m",
    recurrence: "15m",
  };
  const gammaEvent = (m: SimSessionMarket, over: Record<string, unknown> = {}) => ({
    id: m.eventId,
    ticker: m.eventSlug,
    slug: m.eventSlug,
    title: m.question,
    startDate: iso(m.listedAtMs - 86_400_000),
    ...(m.startMs !== null ? { startTime: iso(m.startMs) } : {}),
    endDate: iso(m.endMs),
    active: true,
    closed: false,
    negRisk: false,
    ...(isSeries(m) ? { series: [seriesRef] } : {}),
    markets: [gammaMarket(m)],
    ...over,
  });
  g.push(S, "gamma", {
    type: "series",
    data: { ...seriesRef, seriesType: "single", active: true, closed: false, events: [] },
  });
  for (const m of Object.values(markets))
    if (m.listedAtMs === S) g.push(S, "gamma", { type: "event", data: gammaEvent(m) });

  /* ------------------------------------------------------------ BTC reference price */

  // Unix-ms second → price in 1e-8 USD; history starts 2 minutes early for the subscribe snapshots and the TWAP.
  const btcAt = new Map<number, number>();
  let units = 97_250 * 1e8 + Math.floor(g.rand() * 1e8);
  const beatPrev = units - 140 * 1e8;
  for (let t = S - 120_000; t <= E; t += 1000) {
    units += nearest((g.rand() - 0.5) * 12 * 1e8);
    // Up stays ahead in the closing window (the session resolves it Up).
    if (t <= B && units < beatPrev + 25 * 1e8) units = beatPrev + 25 * 1e8 + nearest(g.rand() * 5e8);
    btcAt.set(t, units);
  }
  const beatNext = btcAt.get(B)!;
  const usd = (u: number) => formatDec(BigInt(u), 8);
  const twapAt = (t: number) => {
    let sum = 0;
    for (let k = 0; k < 60; k++) sum += btcAt.get(t - k * 1000) ?? btcAt.get(S - 120_000)!;
    return nearest(sum / 60);
  };
  const point = (t: number, u: number) => ({
    value: nearest(u / 1e6) / 100,
    full_accuracy_value: usd(u),
    timestamp: t,
  });

  // PolyBolt: snapshots of the last minute, then one update per second on each channel.
  const hist = (f: (t: number) => number) =>
    Array.from({ length: 60 }, (_, k) => S - (60 - k) * 1000).map((t) => point(t, f(t)));
  g.push(S, "polybolt", {
    v: 1,
    channel: "price.crypto",
    seq: 1,
    ts: S,
    snapshot: true,
    payload: { symbol: "btcusd", data: hist((t) => btcAt.get(t)!) },
  });
  g.push(S, "polybolt", {
    v: 1,
    channel: "price.crypto.twap",
    seq: 1,
    ts: S,
    snapshot: true,
    payload: { symbol: "btcusd", window_seconds: 60, data: hist(twapAt) },
  });
  let pbSeq = 1;
  let binanceU = 62_000_000_000;

  /* ------------------------------------------------------------ books */

  const books = new Map<SimSessionMarket, BinaryBook>();
  for (const m of Object.values(markets)) books.set(m, new BinaryBook(m, tickMicros(m.tickSize), g));
  const clampP = (p: number) => Math.min(0.99, Math.max(0.01, p));
  /** Up probability of a BTC window from BTC vs its opening price and the time left. */
  const pUp = (u: number, beat: number, leftMs: number) =>
    1 / (1 + Math.exp((-1.7 * ((u - beat) / 1e8)) / (8 * Math.sqrt(Math.max(leftMs / 1000, 1)))));
  const bidFor = (book: BinaryBook, p: number, spreadTicks: number) => {
    const mid = BigInt(nearest(clampP(p) * 1e6));
    let bb = ((mid - (BigInt(spreadTicks) * book.tick) / 2n) / book.tick) * book.tick;
    if (bb < book.tick) bb = book.tick;
    while (bb + BigInt(spreadTicks) * book.tick > ONE - book.tick) bb -= book.tick;
    return bb;
  };

  interface Activity {
    m: SimSessionMarket;
    from: number;
    until: number;
    stepMs: [number, number];
    tradeMs: [number, number];
    depth: number;
    spread: () => number;
    target: (t: number) => number;
    trade: (t: number, book: BinaryBook) => void;
    nextStep: number;
    nextTrade: number;
  }

  let mmMid = 0.46;
  let favMid = 0.955;
  const act = (a: Omit<Activity, "nextStep" | "nextTrade">): Activity => ({
    ...a,
    nextStep: a.from,
    nextTrade: a.from + a.tradeMs[0],
  });
  const activities: Activity[] = [
    act({
      m: markets.btcPrev,
      from: S,
      until: B,
      stepMs: [900, 1100],
      tradeMs: [1500, 3500],
      depth: 5,
      spread: () => 1,
      target: (t) => pUp(btcAt.get(Math.floor(t / 1000) * 1000)!, beatPrev, B - t),
      trade: (t, b) =>
        g.rand() < 0.25
          ? b.trade(t, "SELL", g.size(250, 900), false)
          : b.trade(t, "BUY", g.size(10, 150), g.rand() < 0.3),
    }),
    act({
      m: markets.btcNext,
      from: S,
      until: E,
      stepMs: [900, 1100],
      tradeMs: [1500, 3500],
      depth: 5,
      spread: () => (g.rand() < 0.7 ? 1 : 2),
      target: (t) =>
        t < B ? 0.5 + (g.rand() - 0.5) * 0.02 : pUp(btcAt.get(Math.floor(t / 1000) * 1000)!, beatNext, B + W - t),
      trade: (t, b) =>
        b.trade(t, g.rand() < 0.5 ? "BUY" : "SELL", g.size(10, g.rand() < 0.2 ? 1200 : 200), g.rand() < 0.4),
    }),
    act({
      m: markets.btcLater,
      from: B + 61_000,
      until: E,
      stepMs: [1800, 2200],
      tradeMs: [4000, 8000],
      depth: 4,
      spread: () => 2,
      target: () => 0.5 + (g.rand() - 0.5) * 0.02,
      trade: (t, b) => b.trade(t, g.rand() < 0.5 ? "BUY" : "SELL", g.size(10, 100), false),
    }),
    act({
      m: markets.mm,
      from: S,
      until: E,
      stepMs: [600, 1000],
      tradeMs: [1500, 3000],
      depth: 6,
      spread: () => 2,
      target: () => {
        if (g.rand() < 0.08) mmMid = Math.min(0.52, Math.max(0.4, mmMid + (g.rand() < 0.5 ? -0.01 : 0.01)));
        return mmMid;
      },
      // A quarter of the trades sweep past the best level (resting orders a tick behind get crossed).
      trade: (t, b) =>
        b.trade(
          t,
          g.rand() < 0.5 ? "BUY" : "SELL",
          g.rand() < 0.25 ? g.size(900, 1500) : g.size(20, 300),
          g.rand() < 0.3,
        ),
    }),
    act({
      m: markets.fav,
      from: S,
      until: markets.fav.endMs,
      stepMs: [1000, 1600],
      tradeMs: [2000, 4000],
      depth: 5,
      spread: () => 1,
      target: (t) => {
        if (t >= S + 60_000 && g.rand() < 0.12) favMid = Math.min(0.9835, favMid + 0.001);
        return favMid;
      },
      // Mostly buyers at the ask; now and then a seller dumps through two or three bid levels.
      trade: (t, b) =>
        g.rand() < 0.3
          ? b.trade(t, "SELL", g.size(900, 2200), g.rand() < 0.5)
          : b.trade(t, "BUY", g.size(10, 200), false),
    }),
  ];

  /* ------------------------------------------------------------ timeline */

  for (const a of activities) {
    if (a.from === S) {
      const spread = a.spread();
      books.get(a.m)!.recenter(S, bidFor(books.get(a.m)!, a.target(S), spread), spread, a.depth);
      // The recenter above is folded into the first snapshot.
      g.records.pop();
      books.get(a.m)!.snapshot(S);
    }
  }

  for (let t = S; t <= E; t += 100) {
    if (t % 1000 === 0 && t > S) {
      pbSeq++;
      const recv = t + 25;
      g.push(t + 40, "polybolt", {
        v: 1,
        channel: "price.crypto",
        seq: pbSeq,
        ts: t + 40,
        payload: { symbol: "btcusd", ...point(t, btcAt.get(t)!), received_at: recv, is_carried_forward: false },
      });
      g.push(t + 40, "polybolt", {
        v: 1,
        channel: "price.crypto.twap",
        seq: pbSeq,
        ts: t + 40,
        payload: { symbol: "btcusd", window_seconds: 60, ...point(t, twapAt(t)) },
      });
    }
    if ((t - S) % 500 === 0) {
      const sec = Math.floor(t / 1000) * 1000;
      const u = (btcAt.get(sec) ?? units) + 3 * 1e8 + nearest((g.rand() - 0.5) * 2e8);
      const bidCents = Math.floor(u / 1e6);
      binanceU += 1 + Math.floor(g.rand() * 40);
      const qty = () => formatDec(BigInt(nearest(g.rand() * 500_000 + 1_000)) * 1000n, 8, { fixed: 8 });
      g.push(t, "binance", {
        stream: "btcusdt@bookTicker",
        data: {
          u: binanceU,
          s: "BTCUSDT",
          b: formatDec(BigInt(bidCents) * 1_000_000n, 8, { fixed: 8 }),
          B: qty(),
          a: formatDec(BigInt(bidCents + 1) * 1_000_000n, 8, { fixed: 8 }),
          A: qty(),
        },
      });
    }
    if (t === markets.fav.listedAtMs + 60_000) {
      // The favourite passes 0.96: the venue moves it to the 0.001 tick.
      const fav = markets.fav;
      books.get(fav)!.tick = tickMicros("0.001");
      g.push(
        t,
        "market",
        fav.tokens.map((id) => ({
          event_type: "tick_size_change",
          market: fav.conditionId,
          asset_id: id,
          old_tick_size: "0.01",
          new_tick_size: "0.001",
          timestamp: String(t),
        })),
      );
      g.push(t, "gamma", { type: "market", data: gammaMarket(fav, { orderPriceMinTickSize: 0.001 }) });
    }
    if (t === markets.btcLater.listedAtMs) {
      const m = markets.btcLater;
      g.push(t, "gamma", { type: "event", data: gammaEvent(m) });
      g.push(t, "market", {
        id: m.marketId,
        question: m.question,
        market: m.conditionId,
        slug: m.slug,
        description: "Synthetic BTC 15m window (sim fixture).",
        assets_ids: m.tokens,
        outcomes: m.outcomes,
        event_message: { id: m.eventId, ticker: m.eventSlug, slug: m.eventSlug, title: m.question },
        timestamp: String(t),
        active: true,
        clob_token_ids: m.tokens,
        order_price_min_tick_size: "0.01",
        fees_enabled: true,
        event_type: "new_market",
      });
    }
    for (const a of activities) {
      const book = books.get(a.m)!;
      if (t < a.from || t >= a.until) continue;
      if (t === a.from && a.from !== S) {
        const spread = a.spread();
        book.recenter(t, bidFor(book, a.target(t), spread), spread, a.depth);
        g.records.pop();
        book.snapshot(t);
        a.nextStep = t + a.stepMs[0];
        continue;
      }
      if (t >= a.nextTrade) {
        a.trade(t, book);
        a.nextTrade = t + nearest(g.between(...a.tradeMs) / 100) * 100;
      }
      if (t >= a.nextStep) {
        const spread = a.spread();
        book.recenter(t, bidFor(book, a.target(t), spread), spread, a.depth);
        a.nextStep = t + nearest(g.between(...a.stepMs) / 100) * 100;
      }
    }
    // Closing and resolution.
    for (const [m, resolveAfter] of [
      [markets.btcPrev, 20_000],
      [markets.btcNext, 20_000],
      [markets.fav, 15_000],
    ] as const) {
      if (t === m.endMs)
        g.push(t, "gamma", {
          type: "market",
          data: gammaMarket(m, {
            acceptingOrders: false,
            ...(m === markets.fav ? { orderPriceMinTickSize: 0.001 } : {}),
          }),
        });
      if (t === m.endMs + resolveAfter) {
        const w = m === markets.btcNext && twapAt(m.endMs) < beatNext ? 1 : 0;
        m.winner = m.tokens[w];
        m.resolvedAtMs = t;
        g.push(t, "market", {
          id: m.marketId,
          market: m.conditionId,
          assets_ids: m.tokens,
          winning_asset_id: m.tokens[w],
          winning_outcome: m.outcomes[w],
          timestamp: String(t),
          event_type: "market_resolved",
        });
        const over = {
          closed: true,
          acceptingOrders: false,
          outcomePrices: JSON.stringify(w === 0 ? ["1", "0"] : ["0", "1"]),
          ...(m === markets.fav ? { orderPriceMinTickSize: 0.001 } : {}),
        };
        g.push(t, "gamma", { type: "event", data: gammaEvent(m, { closed: true, markets: [gammaMarket(m, over)] }) });
      }
    }
  }

  const records = g.records
    .map((r, i) => [r, i] as const)
    .sort((a, b) => a[0].t - b[0].t || a[1] - b[1])
    .map(([r]) => r);
  return { records, startMs: S, endMs: records[records.length - 1]!.t, boundaryMs: B, markets };
}
