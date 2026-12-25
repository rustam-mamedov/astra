import type { Dec, Market, StrategyMarket } from "@astra/shared";
import { ONE, roundSize, toDec } from "@astra/shared";
import type { Rng } from "../rng";
import type { AssetState } from "../types";
import {
  binaryPrices,
  clamp,
  HOUR,
  iso,
  micro,
  MIN,
  normCdf,
  priceMicro,
  QUARTER,
  snapPrice,
  tickFor,
  units,
  utcHM,
  utcMonthDay,
} from "../util";

/** Minimum order size (shares) of every mock market. */
export const MIN_ORDER_SIZE: Dec = "5";

/** Taker delay of the mock's `itode` markets (the 15-minute crypto windows), as `/system/state` reports it. */
export const ITODE_MS = 150;
/** Taker delay of the mock's sports markets (`seconds_delay` 3). */
export const SPORTS_DELAY_MS = 3_000;

/** Tick size of a binary market given the price of its first outcome (0.001 near the edges, else 0.01). */
export function tickSizeOf(first: bigint): Dec {
  return toDec(tickFor(first));
}

/** Whole-dollar amount as a `Dec`. */
const usd = (n: number): Dec => toDec(units(n));

/* ---------------------------------------------------------------- crypto Up/Down series */

export interface SeriesDef {
  id: string;
  symbol: string;
  name: string;
  price: number;
  /** Log-return volatility per √second. */
  vol: number;
  liquidity: number;
  volume24h: number;
}

export const SERIES: SeriesDef[] = [
  {
    id: "series-btc-updown-15m",
    symbol: "BTC",
    name: "Bitcoin",
    price: 118_420,
    vol: 1.4e-4,
    liquidity: 184_000,
    volume24h: 2_310_000,
  },
  {
    id: "series-eth-updown-15m",
    symbol: "ETH",
    name: "Ethereum",
    price: 4_412.6,
    vol: 1.8e-4,
    liquidity: 96_500,
    volume24h: 1_140_000,
  },
  {
    id: "series-sol-updown-15m",
    symbol: "SOL",
    name: "Solana",
    price: 212.37,
    vol: 2.2e-4,
    liquidity: 41_200,
    volume24h: 486_000,
  },
  {
    id: "series-xrp-updown-15m",
    symbol: "XRP",
    name: "XRP",
    price: 2.9418,
    vol: 2.4e-4,
    liquidity: 33_800,
    volume24h: 352_000,
  },
];

export const UP_DOWN = ["Up", "Down"] as const;

export function seriesMarket(s: SeriesDef): StrategyMarket {
  return {
    id: s.id,
    kind: "series",
    title: `${s.symbol} Up or Down 15m`,
    category: "Crypto",
    outcomes: [...UP_DOWN],
    recurrence: "15m",
    liquidity: usd(s.liquidity),
    volume24h: usd(s.volume24h),
  };
}

function stamp(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
}

export function windowMarketId(symbol: string, windowStart: number): string {
  return `${symbol.toLowerCase()}-updown-15m-${stamp(windowStart)}`;
}

export function windowTitle(symbol: string, windowStart: number): string {
  return `${symbol} Up or Down — ${utcMonthDay(windowStart)}, ${utcHM(windowStart)}–${utcHM(windowStart + QUARTER)} UTC`;
}

/** The book prices more uncertainty than the realized volatility (keeps late-window prices tradable). */
const IMPLIED_VOL_MULT = 2;
/** Time-to-close floor (s) used by the pricing model. */
const MIN_PRICING_TAU = 240;

/**
 * Up price of a window given the move so far and time left. At `secondsLeft = 0` the sign of the move
 * decides which side is above 50¢ (and therefore wins at resolution).
 */
export function upProbability(asset: AssetState, openPrice: number, secondsLeft: number): number {
  const tau = Math.max(secondsLeft, MIN_PRICING_TAU);
  const z = Math.log(asset.price / openPrice) / (IMPLIED_VOL_MULT * asset.vol * Math.sqrt(tau));
  return clamp(normCdf(z), 0.005, 0.995);
}

export function newWindowMarket(
  s: Pick<SeriesDef, "id" | "symbol" | "liquidity" | "volume24h">,
  windowStart: number,
  upPrice: bigint = ONE / 2n,
): Market {
  const first = snapPrice(upPrice);
  return {
    id: windowMarketId(s.symbol, windowStart),
    seriesId: s.id,
    eventSlug: `${s.symbol.toLowerCase()}-updown-15m-${Math.floor(windowStart / 1000)}`,
    title: windowTitle(s.symbol, windowStart),
    category: "Crypto",
    outcomes: [...UP_DOWN],
    prices: binaryPrices(UP_DOWN, first),
    endDate: iso(windowStart + QUARTER),
    status: "open",
    // Whole dollars: liquidity × (12 + k) / 15, k = window index mod 7, rounded half-up (integer arithmetic).
    liquidity: usd(Math.floor((s.liquidity * (12 + ((windowStart / QUARTER) % 7)) + 7) / 15)),
    volume24h: usd(s.volume24h),
    tickSize: tickSizeOf(first),
    minOrderSize: MIN_ORDER_SIZE,
    takerDelayMs: ITODE_MS,
  };
}

/** A resolved past window (winner gets $1). */
export function resolvedWindowMarket(s: SeriesDef, windowStart: number, winner: string): Market {
  const m = newWindowMarket(s, windowStart);
  m.status = "resolved";
  m.winningOutcome = winner;
  m.prices = { Up: winner === "Up" ? "1" : "0", Down: winner === "Down" ? "1" : "0" };
  return m;
}

/* ---------------------------------------------------------------- catalog markets */

export interface CatalogMarket {
  id: string;
  /** Fixed, or built from the end date: the seed is generated at the visitor's "now", so a date in a title must follow it. */
  title: string | ((end: number) => string);
  category: string;
  outcomes: [string, string];
  /** Hours until endDate (negative = already ended). */
  endsInHours: number;
  /** Price of outcomes[0]. */
  price: number;
  liquidity: number;
  volume24h: number;
}

const yn: [string, string] = ["Yes", "No"];

const titleOf = (c: CatalogMarket, end: number): string => (typeof c.title === "string" ? c.title : c.title(end));

/** Liquid markets for Spread Market Maker (10). */
export const MM_MARKETS: CatalogMarket[] = [
  {
    id: "fed-cuts-rates",
    title: (end) => `Fed cuts rates by ${utcMonthDay(end)}?`,
    category: "Economics",
    outcomes: yn,
    endsInHours: 29 * 24 + 5,
    price: 0.38,
    liquidity: 1_240_000,
    volume24h: 318_000,
  },
  {
    id: "bitcoin-150k",
    title: (end) => `Will Bitcoin reach $150k by ${utcMonthDay(end)}?`,
    category: "Crypto",
    outcomes: yn,
    endsInHours: 29.8 * 24,
    price: 0.4,
    liquidity: 2_150_000,
    volume24h: 544_000,
  },
  {
    id: "us-government-shutdown",
    title: (end) => `US government shutdown by ${utcMonthDay(end)}?`,
    category: "Politics",
    outcomes: yn,
    endsInHours: 5 * 24 + 16,
    price: 0.57,
    liquidity: 865_000,
    volume24h: 402_000,
  },
  {
    id: "ethereum-5k",
    title: (end) => `Will Ethereum hit $5,000 by ${utcMonthDay(end)}?`,
    category: "Crypto",
    outcomes: yn,
    endsInHours: 20 * 24 + 4,
    price: 0.27,
    liquidity: 612_000,
    volume24h: 188_000,
  },
  {
    id: "sp500-above-7000",
    title: (end) => `S&P 500 closes above 7,000 on ${utcMonthDay(end)}?`,
    category: "Economics",
    outcomes: yn,
    endsInHours: 14 * 24 + 1,
    price: 0.44,
    liquidity: 420_000,
    volume24h: 96_400,
  },
  {
    id: "us-cpi-above-3",
    title: "Next US CPI print above 3.0% YoY?",
    category: "Economics",
    outcomes: yn,
    endsInHours: 19 * 24 + 13,
    price: 0.47,
    liquidity: 380_000,
    volume24h: 71_200,
  },
  {
    id: "tesla-deliveries-500k",
    title: "Tesla quarterly deliveries above 500k?",
    category: "Business",
    outcomes: yn,
    endsInHours: 7 * 24 + 3,
    price: 0.34,
    liquidity: 295_000,
    volume24h: 64_800,
  },
  {
    id: "lunar-lander-launch",
    title: (end) => `Commercial lunar lander launches by ${utcMonthDay(end)}?`,
    category: "Tech",
    outcomes: yn,
    endsInHours: 28 * 24 + 7,
    price: 0.21,
    liquidity: 530_000,
    volume24h: 122_000,
  },
  {
    id: "apple-above-260",
    title: (end) => `Apple closes above $260 on ${utcMonthDay(end)}?`,
    category: "Business",
    outcomes: yn,
    endsInHours: 7 * 24 + 1,
    price: 0.55,
    liquidity: 214_000,
    volume24h: 48_900,
  },
  {
    id: "gold-above-4000",
    title: (end) => `Gold above $4,000/oz on ${utcMonthDay(end)}?`,
    category: "Economics",
    outcomes: yn,
    endsInHours: 5 * 24 + 2,
    price: 0.63,
    liquidity: 256_000,
    volume24h: 83_300,
  },
];

/** Short-dated markets for Favorite Near Resolution (20): Sports, Politics, Crypto. */
export const FAV_MARKETS: CatalogMarket[] = [
  // Sports
  {
    id: "mlb-dodgers-padres",
    title: (end) => `Dodgers vs. Padres — ${utcMonthDay(end)}`,
    category: "Sports",
    outcomes: ["Dodgers", "Padres"],
    endsInHours: 5.2,
    price: 0.94,
    liquidity: 188_000,
    volume24h: 402_000,
  },
  {
    id: "mlb-yankees-orioles",
    title: (end) => `Yankees vs. Orioles — ${utcMonthDay(end)}`,
    category: "Sports",
    outcomes: ["Yankees", "Orioles"],
    endsInHours: 3.4,
    price: 0.91,
    liquidity: 164_000,
    volume24h: 356_000,
  },
  {
    id: "mlb-braves-mets",
    title: (end) => `Braves vs. Mets — ${utcMonthDay(end)}`,
    category: "Sports",
    outcomes: ["Braves", "Mets"],
    endsInHours: -0.2,
    price: 0.965,
    liquidity: 142_000,
    volume24h: 318_000,
  },
  {
    id: "cfb-ohio-state-purdue",
    title: (end) => `Ohio State vs. Purdue — ${utcMonthDay(end)}`,
    category: "Sports",
    outcomes: ["Ohio State", "Purdue"],
    endsInHours: 22.5,
    price: 0.972,
    liquidity: 96_000,
    volume24h: 141_000,
  },
  {
    id: "atp-sinner-rune-china-open",
    title: "Sinner vs. Rune — China Open QF",
    category: "Sports",
    outcomes: ["Sinner", "Rune"],
    endsInHours: 18.6,
    price: 0.93,
    liquidity: 72_000,
    volume24h: 88_500,
  },
  {
    id: "epl-man-city-brentford",
    title: (end) => `Will Man City beat Brentford on ${utcMonthDay(end)}?`,
    category: "Sports",
    outcomes: yn,
    endsInHours: 2 * 24 + 1,
    price: 0.82,
    liquidity: 238_000,
    volume24h: 196_000,
  },
  {
    id: "laliga-real-madrid-alaves",
    title: (end) => `Will Real Madrid beat Alavés on ${utcMonthDay(end)}?`,
    category: "Sports",
    outcomes: yn,
    endsInHours: 2 * 24 + 4,
    price: 0.84,
    liquidity: 176_000,
    volume24h: 132_000,
  },
  {
    id: "f1-singapore-gp-verstappen",
    title: "Verstappen wins the Singapore Grand Prix?",
    category: "Sports",
    outcomes: yn,
    endsInHours: 9 * 24 + 2,
    price: 0.31,
    liquidity: 410_000,
    volume24h: 205_000,
  },
  // Politics
  {
    id: "congress-stopgap-bill",
    title: (end) => `Congress passes a stopgap funding bill by ${utcMonthDay(end)}?`,
    category: "Politics",
    outcomes: yn,
    endsInHours: 5 * 24 + 4,
    price: 0.88,
    liquidity: 520_000,
    volume24h: 244_000,
  },
  {
    id: "senate-confirms-fed-vice-chair",
    title: (end) => `Senate confirms the Fed Vice Chair nominee by ${utcMonthDay(end)}?`,
    category: "Politics",
    outcomes: yn,
    endsInHours: 20.4,
    price: 0.95,
    liquidity: 118_000,
    volume24h: 64_000,
  },
  {
    id: "uk-snap-election",
    title: (end) => `UK announces a snap general election by ${utcMonthDay(end)}?`,
    category: "Politics",
    outcomes: yn,
    endsInHours: 5 * 24 + 6,
    price: 0.024,
    liquidity: 84_000,
    volume24h: 12_400,
  },
  {
    id: "eu-trade-agreement",
    title: (end) => `EU signs a new trade agreement by ${utcMonthDay(end)}?`,
    category: "Politics",
    outcomes: yn,
    endsInHours: 5 * 24 + 5,
    price: 0.045,
    liquidity: 1_360_000,
    volume24h: 288_000,
  },
  {
    id: "approval-rating-45",
    title: (end) => `Presidential approval at or above 45% on ${utcMonthDay(end)}?`,
    category: "Politics",
    outcomes: yn,
    endsInHours: 23.1,
    price: 0.07,
    liquidity: 66_000,
    volume24h: 31_800,
  },
  {
    id: "germany-budget-vote",
    title: (end) => `Bundestag passes the budget on ${utcMonthDay(end)}?`,
    category: "Politics",
    outcomes: yn,
    endsInHours: 1.3,
    price: 0.96,
    liquidity: 58_000,
    volume24h: 42_600,
  },
  // Crypto
  {
    id: "btc-above-110k",
    title: (end) => `Bitcoin above $110,000 on ${utcMonthDay(end)}?`,
    category: "Crypto",
    outcomes: yn,
    endsInHours: 21.9,
    price: 0.955,
    liquidity: 312_000,
    volume24h: 486_000,
  },
  {
    id: "eth-above-4000",
    title: (end) => `Ethereum above $4,000 on ${utcMonthDay(end)}?`,
    category: "Crypto",
    outcomes: yn,
    endsInHours: 21.9,
    price: 0.93,
    liquidity: 204_000,
    volume24h: 262_000,
  },
  {
    id: "sol-above-250",
    title: (end) => `Solana above $250 on ${utcMonthDay(end)}?`,
    category: "Crypto",
    outcomes: yn,
    endsInHours: 21.9,
    price: 0.035,
    liquidity: 88_000,
    volume24h: 71_000,
  },
  {
    id: "btc-dominance-58",
    title: (end) => `Bitcoin dominance above 58% on ${utcMonthDay(end)}?`,
    category: "Crypto",
    outcomes: yn,
    endsInHours: 21.9,
    price: 0.9,
    liquidity: 47_000,
    volume24h: 22_300,
  },
  {
    id: "xrp-above-3",
    title: (end) => `XRP above $3.00 on ${utcMonthDay(end)}?`,
    category: "Crypto",
    outcomes: yn,
    endsInHours: 5 * 24 + 16,
    price: 0.45,
    liquidity: 132_000,
    volume24h: 58_200,
  },
  {
    id: "exchange-lists-token",
    title: (end) => `Large US exchange lists a new L1 token by ${utcMonthDay(end)}?`,
    category: "Crypto",
    outcomes: yn,
    endsInHours: 5 * 24 + 8,
    price: 0.12,
    liquidity: 74_000,
    volume24h: 36_900,
  },
];

export function catalogMarket(c: CatalogMarket, now: number): Market {
  const end = now + c.endsInHours * HOUR;
  const first = snapPrice(micro(c.price));
  const m: Market = {
    id: c.id,
    // No `eventSlug`: these markets are invented, so their titles must not link to polymarket.com.
    title: titleOf(c, end),
    category: c.category,
    outcomes: [...c.outcomes],
    prices: binaryPrices(c.outcomes, first),
    endDate: iso(end),
    status: end <= now ? "closed" : "open",
    liquidity: usd(c.liquidity),
    volume24h: usd(c.volume24h),
    tickSize: tickSizeOf(first),
    minOrderSize: MIN_ORDER_SIZE,
  };
  // Sports markets hold marketable orders (`seconds_delay`); the rest have no taker delay.
  if (c.category === "Sports") m.takerDelayMs = SPORTS_DELAY_MS;
  return m;
}

export function catalogStrategyMarket(c: CatalogMarket, now: number): StrategyMarket {
  const end = now + c.endsInHours * HOUR;
  return {
    id: c.id,
    kind: "market",
    title: titleOf(c, end),
    category: c.category,
    endDate: iso(end),
    outcomes: [...c.outcomes],
    liquidity: usd(c.liquidity),
    volume24h: usd(c.volume24h),
  };
}

/* ---------------------------------------------------------------- historical (already resolved) markets */

const TEAMS: [string, string][] = [
  ["Dodgers", "Rockies"],
  ["Phillies", "Marlins"],
  ["Astros", "Athletics"],
  ["Mariners", "Angels"],
  ["Brewers", "Pirates"],
  ["Cubs", "Reds"],
  ["Guardians", "White Sox"],
  ["Yankees", "Nationals"],
  ["Georgia", "Kentucky"],
  ["Texas", "UTEP"],
  ["Alabama", "Wisconsin"],
  ["Oregon", "Northwestern"],
  ["Arsenal", "Leeds"],
  ["Liverpool", "Burnley"],
  ["Barcelona", "Getafe"],
  ["Bayern", "Hamburg"],
  ["Alcaraz", "Paul"],
  ["Sabalenka", "Kasatkina"],
  ["Chiefs", "Giants"],
  ["Eagles", "Rams"],
];

const POLITICS: [string, string][] = [
  ["Senate passes the NDAA procedural vote on", "Politics"],
  ["White House announces tariff delay by", "Politics"],
  ["Supreme Court grants the stay by", "Politics"],
  ["EU approves the new sanctions package by", "Politics"],
];

const CRYPTO_LEVELS: [string, number][] = [
  ["Bitcoin above $105,000", 0.95],
  ["Ethereum above $3,800", 0.93],
  ["Bitcoin above $112,000", 0.92],
  ["Solana above $190", 0.94],
];

export interface HistoricalMarketSpec {
  market: Market;
  /** Outcome a favorite-buyer would pick (the favorite). */
  favorite: string;
  underdog: string;
}

/** A market that already ended at `endTs`; the winner is set later by the trade generator. */
export function historicalFavoriteMarket(
  rng: Rng,
  n: number,
  endTs: number,
  category: "Sports" | "Politics" | "Crypto",
): HistoricalMarketSpec {
  const day = utcMonthDay(endTs);
  let title: string;
  let outcomes: [string, string];
  let favorite: string;
  if (category === "Sports") {
    const [a, b] = rng.pick(TEAMS);
    title = `${a} vs. ${b} — ${day}`;
    outcomes = [a, b];
    favorite = a;
  } else if (category === "Politics") {
    const [t] = rng.pick(POLITICS);
    title = `${t} ${day}?`;
    outcomes = ["Yes", "No"];
    favorite = rng.chance(0.6) ? "Yes" : "No";
  } else {
    const [t] = rng.pick(CRYPTO_LEVELS);
    title = `${t} on ${day}?`;
    outcomes = ["Yes", "No"];
    favorite = "Yes";
  }
  const market: Market = {
    id: `hist-${category.toLowerCase()}-${n}-${Math.floor(endTs / MIN)}`,
    title,
    category,
    outcomes,
    prices: binaryPrices(outcomes, ONE / 2n),
    endDate: iso(endTs),
    status: "resolved",
    liquidity: toDec(roundSize(micro(rng.range(40_000, 220_000)), 0, "halfEven")),
    volume24h: "0",
    tickSize: tickSizeOf(ONE / 2n),
    minOrderSize: MIN_ORDER_SIZE,
  };
  return { market, favorite, underdog: outcomes.find((o) => o !== favorite)! };
}

export function setResolved(m: Market, winner: string): void {
  m.status = "resolved";
  m.winningOutcome = winner;
  m.prices = Object.fromEntries(m.outcomes.map((o) => [o, o === winner ? "1" : "0"]));
}

/** Price of `outcome` (micro-units); 50¢ when unknown. */
export function priceOf(m: Market, outcome: string): bigint {
  return priceMicro(m, outcome) ?? ONE / 2n;
}
