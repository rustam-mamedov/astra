import { formatDec, ONE } from "@astra/shared";
import { keccak256, stringToHex } from "viem";
import type { ReplayRecord } from "../src/venues/sim/replay/records.js";
import type { Hex } from "../src/venues/types.js";

/**
 * Market-data load of the engine benchmark: `markets` binary markets (two tokens each),
 * a Gamma event per market, one `book` snapshot per market at the start, then `price_change` frames at `rate`
 * frames/s spread over all markets, for `durationSec` (the replay server loops it).
 *
 * Every book is a fixed ladder of five levels a side on the primary token (bids 0.40–0.44, asks 0.46–0.50; the
 * complement mirrors it); a frame changes the size of one level, so the best prices never move and every frame is a
 * valid delta for `MarketWs`.
 */
export interface BenchMarket {
  conditionId: Hex;
  question: string;
  tokens: [string, string];
}

export interface BenchSession {
  records: ReplayRecord[];
  markets: BenchMarket[];
}

const T0 = 1_790_000_000_000;
const TICK = ONE / 100n;
const BIDS = [40n, 41n, 42n, 43n, 44n].map((c) => c * TICK);
const ASKS = [46n, 47n, 48n, 49n, 50n].map((c) => c * TICK);
const BEST_BID = BIDS.at(-1)!;
const BEST_ASK = ASKS[0]!;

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

const px = (v: bigint) => formatDec(v);
const iso = (ms: number) => new Date(ms).toISOString();

export function generateBenchSession(o: {
  markets: number;
  rate: number;
  durationSec: number;
  seed?: number;
}): BenchSession {
  const rand = mulberry32(o.seed ?? 7);
  const id = (label: string): Hex => keccak256(stringToHex(`astra-bench:${label}`));
  const size = () => BigInt(Math.round((50 + rand() * 850) * 100)) * 10_000n;
  const hash = () => {
    let s = "";
    for (let i = 0; i < 40; i++) s += Math.floor(rand() * 16).toString(16);
    return s;
  };
  const records: ReplayRecord[] = [];
  const markets: BenchMarket[] = [];
  const ladders: Map<bigint, bigint>[][] = [];

  for (let i = 0; i < o.markets; i++) {
    const m: BenchMarket = {
      conditionId: id(`${i}:condition`),
      question: `Bench market ${i}?`,
      tokens: [BigInt(id(`${i}:yes`)).toString(), BigInt(id(`${i}:no`)).toString()],
    };
    markets.push(m);
    const slug = `bench-market-${i}-x`;
    const market = {
      id: String(8_000_000 + 2 * i),
      question: m.question,
      conditionId: m.conditionId,
      slug,
      startDate: iso(T0 - 86_400_000),
      endDate: iso(T0 + 90 * 86_400_000),
      outcomes: JSON.stringify(["Yes", "No"]),
      outcomePrices: JSON.stringify(["0.45", "0.55"]),
      clobTokenIds: JSON.stringify(m.tokens),
      active: true,
      closed: false,
      acceptingOrders: true,
      enableOrderBook: true,
      orderPriceMinTickSize: 0.01,
      orderMinSize: 5,
      negRisk: false,
      feesEnabled: false,
      events: [{ slug }],
    };
    records.push({
      t: T0,
      source: "gamma",
      msg: {
        type: "event",
        data: {
          id: String(8_000_001 + 2 * i),
          ticker: slug,
          slug,
          title: m.question,
          startDate: market.startDate,
          endDate: market.endDate,
          active: true,
          closed: false,
          negRisk: false,
          markets: [market],
        },
      },
    });
    const bids = new Map(BIDS.map((p) => [p, size()]));
    const asks = new Map(ASKS.map((p) => [p, size()]));
    ladders.push([bids, asks]);
    const lv = (l: [bigint, bigint][]) => l.map(([p, s]) => ({ price: px(p), size: px(s) }));
    const book = (assetId: string, b: [bigint, bigint][], a: [bigint, bigint][]) => ({
      market: m.conditionId,
      asset_id: assetId,
      timestamp: String(T0),
      hash: hash(),
      // The venue lists the best level last.
      bids: lv([...b].sort((x, y) => (x[0] < y[0] ? -1 : 1))),
      asks: lv([...a].sort((x, y) => (x[0] > y[0] ? -1 : 1))),
      tick_size: "0.01",
      min_order_size: "5",
      event_type: "book",
    });
    const mirror = (l: Map<bigint, bigint>) => [...l].map(([p, s]) => [ONE - p, s] as [bigint, bigint]);
    records.push({
      t: T0,
      source: "market",
      msg: [book(m.tokens[0], [...bids], [...asks]), book(m.tokens[1], mirror(asks), mirror(bids))],
    });
  }

  const frames = o.rate * o.durationSec;
  for (let k = 0; k < frames; k++) {
    const t = T0 + 1 + Math.floor((k * 1000) / o.rate);
    const i = Math.floor(rand() * o.markets);
    const m = markets[i]!;
    const [bids, asks] = ladders[i]!;
    const buy = rand() < 0.5;
    const levels = buy ? BIDS : ASKS;
    const price = levels[Math.floor(rand() * levels.length)]!;
    const s = size();
    (buy ? bids! : asks!).set(price, s);
    records.push({
      t,
      source: "market",
      msg: {
        market: m.conditionId,
        price_changes: [
          {
            asset_id: m.tokens[0],
            price: px(price),
            size: px(s),
            side: buy ? "BUY" : "SELL",
            hash: hash(),
            best_bid: px(BEST_BID),
            best_ask: px(BEST_ASK),
          },
          {
            asset_id: m.tokens[1],
            price: px(ONE - price),
            size: px(s),
            side: buy ? "SELL" : "BUY",
            hash: hash(),
            best_bid: px(ONE - BEST_ASK),
            best_ask: px(ONE - BEST_BID),
          },
        ],
        timestamp: String(t),
        event_type: "price_change",
      },
    });
  }
  return { records, markets };
}
