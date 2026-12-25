import type { BotRisk, BotStatus, Dec, Market, StatusReason, StrategyManifest, TradingSchedule } from "@astra/shared";
import {
  defaultParams,
  fromDec,
  max as bigMax,
  min as bigMin,
  mulDiv,
  ONE,
  roundSize,
  SCHEDULE_PRESETS,
  toDec,
  tryParseDec,
} from "@astra/shared";
import type { AssetState } from "../types";
import {
  CENT,
  clamp,
  DAY,
  fmtCents,
  fmtDuration,
  fmtPct,
  fmtShares,
  fmtSignedUsd,
  HOUR,
  micro,
  MIN,
  priceMicro,
  QUARTER,
  SEC,
  simFloat,
  snapPrice,
  snapProb,
  units,
  utcHM,
} from "../util";
import {
  BotHistory,
  calibrate,
  tripExit,
  tripPnl,
  tripShares,
  tripUnrealized,
  type SeedCtx,
  type Trip,
} from "./history";
import {
  FAV_MARKETS,
  historicalFavoriteMarket,
  resolvedWindowMarket,
  SERIES,
  setResolved,
  windowMarketId,
  type HistoricalMarketSpec,
  type SeriesDef,
} from "./markets";
import { FAVORITES_ID, MOMENTUM_ID, SPREAD_MM_ID } from "./strategies";

export interface SeedEnv {
  ctx: SeedCtx;
  now: number;
  /** Start of the 15-minute window that contains `now`. */
  curStart: number;
  assets: Record<string, AssetState>;
  resolveAt: Record<string, number>;
  strategies: Map<string, StrategyManifest>;
  /** Seed the account problems and what they did to the bots. */
  incidents: boolean;
}

export interface BuiltBot {
  history: BotHistory;
  name: string;
  accountId: string;
  strategyId: string;
  marketIds: string[];
  params: Record<string, unknown>;
  risk: BotRisk;
  status: BotStatus;
  statusReason?: StatusReason;
  errorMessage?: string;
  archived: boolean;
  createdAt: number;
  startedAt?: number;
}

type AccountIds = Record<"main" | "research" | "old" | "sandbox", string>;

const seriesBy = (symbol: string): SeriesDef => SERIES.find((s) => s.symbol === symbol)!;

/* ---------------------------------------------------------------- bigint helpers (micro-units) */

const bclamp = (v: bigint, lo: bigint, hi: bigint): bigint => bigMin(hi, bigMax(lo, v));
/** Shares bought for `usd` at `price`, on the 0.01-share grid (half-even, like the old cents rounding). */
const sharesFor = (usd: bigint, price: bigint): bigint => roundSize(mulDiv(usd, ONE, price, "halfEven"), 2, "halfEven");
/** Price of an outcome of a seeded market (micro-units). */
const px = (m: Market, outcome: string): bigint => priceMicro(m, outcome) ?? ONE / 2n;
/** The outcome with the highest price. */
const favoriteOf = (m: Market): string => m.outcomes.reduce((x, y) => (px(m, y) > px(m, x) ? y : x));
/** Money amount in micro-units → `Dec` (risk limits, ledger amounts in config logs). */
const usd = (n: bigint): Dec => toDec(n);
/** Dec param value → micro-units (with a fallback for malformed values). */
const decParam = (v: unknown, fallback: bigint): bigint => tryParseDec(v) ?? fallback;
const intParam = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isSafeInteger(v) ? v : fallback;

/* ---------------------------------------------------------------- series windows */

function pastWindow(env: SeedEnv, s: SeriesDef, start: number): Market {
  const id = windowMarketId(s.symbol, start);
  const existing = env.ctx.markets.get(id);
  if (existing) return existing;
  const m = resolvedWindowMarket(s, start, env.ctx.rng.chance(0.5) ? "Up" : "Down");
  env.ctx.markets.set(id, m);
  return m;
}

function currentWindow(env: SeedEnv, s: SeriesDef): Market {
  return env.ctx.markets.get(windowMarketId(s.symbol, env.curStart))!;
}

/* ---------------------------------------------------------------- momentum */

interface MomentumParams {
  entryWindowSec: number;
  lookbackSec: number;
  /** Asset move threshold in percent — a float for the random draws of the simulated asset moves. */
  minMovePct: number;
  /** The same threshold as the param's `Dec` text (for log messages). */
  minMoveText: string;
  maxEntryPrice: bigint;
  orderSizeUsd: bigint;
  takeProfitPrice: bigint;
}

function momentumParams(p: Record<string, unknown>): MomentumParams {
  const minMove = decParam(p.minMovePct, 300_000n);
  return {
    entryWindowSec: intParam(p.entryWindowSec, 180),
    lookbackSec: intParam(p.lookbackSec, 180),
    minMovePct: simFloat(minMove),
    minMoveText: typeof p.minMovePct === "string" ? p.minMovePct : toDec(minMove),
    maxEntryPrice: decParam(p.maxEntryPrice, 850_000n),
    orderSizeUsd: decParam(p.orderSizeUsd, 10n * ONE),
    takeProfitPrice: decParam(p.takeProfitPrice, 970_000n),
  };
}

function momentumTrips(
  env: SeedEnv,
  h: BotHistory,
  series: SeriesDef[],
  p: MomentumParams,
  o: { rate: number; edge: number; fee: bigint; tpShare: number },
): Trip[] {
  const { rng } = env.ctx;
  const trips: Trip[] = [];
  for (const [a, b] of h.runningIntervals()) {
    for (let w = Math.ceil(a / QUARTER) * QUARTER; w + QUARTER <= b && w + QUARTER + 2 * MIN <= env.now; w += QUARTER) {
      for (const s of series) {
        if (!rng.chance(o.rate)) continue;
        const end = w + QUARTER;
        const entry = end - rng.int(15, p.entryWindowSec) * SEC;
        if (entry < a + 30 * SEC || entry > b) continue;
        const m = pastWindow(env, s, w);
        const winner = m.winningOutcome!;
        const loser = winner === "Up" ? "Down" : "Up";
        const price = snapProb(rng.range(0.6, simFloat(p.maxEntryPrice)));
        const shares = sharesFor(p.orderSizeUsd, price);
        const resolveTs = end + rng.int(60, 120) * SEC;
        const tp = rng.chance(o.tpShare) && price < p.takeProfitPrice - 50_000n;
        const tpTs = entry + rng.int(20, Math.max(21, Math.floor((end - entry) / 1000) - 5)) * SEC;
        const move = rng.range(p.minMovePct, p.minMovePct * 2.4);
        trips.push({
          marketId: m.id,
          flavour: "momentum",
          feeRate: o.fee,
          buys: [{ ts: entry, price, shares }],
          outcomeWin: winner,
          outcomeLose: loser,
          win: rng.chance(clamp(simFloat(price) + o.edge, 0.05, 0.98)),
          exitWin: tp
            ? { kind: "sell", ts: tpTs, price: p.takeProfitPrice, orderType: "LIMIT" }
            : { kind: "resolve", ts: resolveTs, payout: ONE, winner },
          exitLose: { kind: "resolve", ts: resolveTs, payout: 0n, winner },
          takeProfit: p.takeProfitPrice,
          marketEnd: end,
          signalFor: (out) =>
            `Signal: ${s.symbol} moved ${fmtPct(out === "Up" ? move : -move)} in last ${p.lookbackSec}s → BUY ${out}`,
        });
      }
    }
  }
  return trips.sort((x, y) => x.buys[0]!.ts - y.buys[0]!.ts);
}

/** Open position in the current window of `s` (bot is running now). */
function openMomentumTrip(
  env: SeedEnv,
  s: SeriesDef,
  p: MomentumParams,
  fee: bigint,
): { trip: Trip; mark: bigint } | null {
  const { rng } = env.ctx;
  if (env.now - env.curStart < 40 * SEC) return null;
  const m = currentWindow(env, s);
  const side = px(m, "Up") >= ONE / 2n ? "Up" : "Down";
  const mark = px(m, side);
  const price = snapPrice(bclamp(mark - BigInt(rng.int(0, 3)) * CENT, ONE / 2n, p.maxEntryPrice));
  const entry = Math.max(env.curStart + 20 * SEC, env.now - rng.int(15, 150) * SEC);
  const shares = sharesFor(p.orderSizeUsd, price);
  const move = rng.range(p.minMovePct, p.minMovePct * 1.8);
  return {
    trip: {
      marketId: m.id,
      flavour: "momentum",
      feeRate: fee,
      buys: [{ ts: entry, price, shares }],
      outcomeWin: side,
      outcomeLose: side,
      win: true,
      takeProfit: p.takeProfitPrice,
      marketEnd: env.curStart + QUARTER,
      signalFor: (out) =>
        `Signal: ${s.symbol} moved ${fmtPct(out === "Up" ? move : -move)} in last ${p.lookbackSec}s → BUY ${out}`,
    },
    mark,
  };
}

function momentumChatter(env: SeedEnv, h: BotHistory, series: SeriesDef[], p: MomentumParams, trips: Trip[]): void {
  const { rng } = env.ctx;
  const traded = new Set(trips.map((t) => t.marketId));
  for (const [a, b] of h.runningIntervals()) {
    for (let w = Math.floor(a / QUARTER) * QUARTER; w < b; w += QUARTER) {
      for (const s of series) {
        const id = windowMarketId(s.symbol, w);
        const end = w + QUARTER;
        if (w >= a) {
          h.log(
            w + rng.int(0, 2) * SEC,
            "INFO",
            "MARKET",
            `${s.symbol} Up/Down 15m rolled over to market ending ${utcHM(end)} UTC`,
            {
              seriesId: s.id,
              marketId: id,
            },
          );
        }
        if (rng.chance(0.18)) {
          const t = w + rng.int(120, 600) * SEC;
          if (t >= a && t < b) {
            const up = snapProb(rng.range(0.3, 0.7));
            h.log(
              t,
              "DEBUG",
              "MARKET",
              `Book ${s.symbol} Up/Down 15m: Up ${fmtCents(up)} / Down ${fmtCents(ONE - up)}, ${fmtDuration((end - t) / 1000)} left`,
              {
                marketId: id,
              },
            );
          }
        }
        if (traded.has(id) || !rng.chance(0.55)) continue;
        const t = end - rng.int(5, p.entryWindowSec) * SEC;
        if (t < a || t >= b || t > env.now) continue;
        const dir = rng.chance(0.5) ? 1 : -1;
        if (rng.chance(0.1)) {
          const move = rng.range(p.minMovePct, p.minMovePct * 2) * dir;
          const out = dir > 0 ? "Up" : "Down";
          const skipPx = snapProb(rng.range(simFloat(p.maxEntryPrice) + 0.02, 0.97));
          h.log(
            t,
            "INFO",
            "STRATEGY",
            `Skipped: ${s.symbol} moved ${fmtPct(move)} but ${out} @ ${fmtCents(skipPx)} is above max entry ${fmtCents(p.maxEntryPrice)}`,
            {
              marketId: id,
            },
          );
        } else {
          const move = rng.range(0, p.minMovePct * 0.9) * dir;
          h.log(
            t,
            "DEBUG",
            "STRATEGY",
            `No signal: ${s.symbol} moved ${fmtPct(move)} in last ${p.lookbackSec}s (threshold ${p.minMoveText}%)`,
            {
              marketId: id,
            },
          );
        }
      }
    }
  }
}

/* ---------------------------------------------------------------- spread market maker */

/** Simulated fair mid of an MM market over time (a float probability path ending at `cur`). */
function mmMid(cur: number, now: number, phase: number): (t: number) => number {
  const f = (t: number) =>
    0.05 * Math.sin((t / (3.3 * DAY)) * 2 * Math.PI + phase) +
    0.02 * Math.sin((t / (0.61 * DAY)) * 2 * Math.PI + phase * 2);
  return (t) => clamp(cur + f(t) - f(now), 0.05, 0.95);
}

function mmTrips(
  env: SeedEnv,
  h: BotHistory,
  marketId: string,
  mid: (t: number) => number,
  o: { spread: bigint; size: bigint; winP: number; until: number },
): Trip[] {
  const { rng } = env.ctx;
  const trips: Trip[] = [];
  for (const [a, b0] of h.runningIntervals()) {
    const b = Math.min(b0, o.until);
    let t = a + rng.int(5, 40) * MIN;
    for (;;) {
      const buyTs = t + rng.int(15, 110) * MIN;
      const sellTs = buyTs + rng.int(8, 150) * MIN;
      if (sellTs > b) break;
      const bid = snapProb(mid(buyTs) - simFloat(o.spread) / 2);
      const ask = snapPrice(bid + o.spread);
      const lose = snapPrice(bid - BigInt(rng.int(1, 4)) * CENT);
      trips.push({
        marketId,
        flavour: "mm",
        feeRate: 0n,
        buys: [{ ts: buyTs, price: bid, shares: o.size }],
        outcomeWin: "Yes",
        outcomeLose: "Yes",
        win: rng.chance(o.winP),
        exitWin: { kind: "sell", ts: sellTs, price: ask, orderType: "LIMIT" },
        exitLose: { kind: "sell", ts: sellTs, price: lose, orderType: "LIMIT" },
      });
      t = sellTs;
    }
  }
  return trips;
}

function mmChatter(env: SeedEnv, h: BotHistory, marketId: string, mid: (t: number) => number, spread: bigint): void {
  const { rng } = env.ctx;
  for (const [a, b] of h.runningIntervals()) {
    for (let t = a + rng.int(1, 20) * MIN; t < b; t += rng.int(22, 45) * MIN) {
      const m = mid(t);
      const bid = snapProb(m - simFloat(spread) / 2);
      h.log(
        t,
        "DEBUG",
        "STRATEGY",
        `Quotes refreshed: bid ${fmtCents(bid)} / ask ${fmtCents(snapPrice(bid + spread))} (mid ${fmtCents(snapProb(m))})`,
        {
          marketId,
        },
      );
    }
  }
}

/* ---------------------------------------------------------------- favorite near resolution */

interface FavParams {
  minProbability: bigint;
  maxHoursToResolution: number;
  maxPositionUsd: bigint;
  exitBelowPrice: bigint;
}

function favTrips(
  env: SeedEnv,
  h: BotHistory,
  cats: ("Sports" | "Politics" | "Crypto")[],
  p: FavParams,
  o: { gapHours: [number, number]; winP: number; fee: bigint },
): { trips: Trip[]; specs: Map<Trip, HistoricalMarketSpec> } {
  const { rng } = env.ctx;
  const trips: Trip[] = [];
  const specs = new Map<Trip, HistoricalMarketSpec>();
  let n = 0;
  for (const [a, b] of h.runningIntervals()) {
    let entry = a + rng.range(1, 6) * HOUR;
    while (entry < b) {
      const end = entry + rng.range(1, p.maxHoursToResolution) * HOUR;
      if (end > env.now - 20 * MIN) break;
      const spec = historicalFavoriteMarket(rng, n++, end, rng.pick(cats));
      env.ctx.markets.set(spec.market.id, spec.market);
      const price = snapProb(rng.range(simFloat(p.minProbability), 0.975));
      const shares = sharesFor(mulDiv(micro(rng.range(0.75, 1)), p.maxPositionUsd, ONE, "halfEven"), price);
      const resolveTs = end + rng.int(60, 120) * SEC;
      const exitTs = entry + (end - entry) * rng.range(0.3, 0.9);
      const exitPx = snapPrice(p.exitBelowPrice - BigInt(rng.int(1, 3)) * CENT);
      const hours = (end - entry) / HOUR;
      const trip: Trip = {
        marketId: spec.market.id,
        flavour: "favorite",
        feeRate: o.fee,
        buys: [{ ts: entry, price, shares }],
        outcomeWin: spec.favorite,
        outcomeLose: spec.favorite,
        win: rng.chance(o.winP),
        exitWin: { kind: "resolve", ts: resolveTs, payout: ONE, winner: spec.favorite },
        exitLose: rng.chance(0.5)
          ? {
              kind: "sell",
              ts: exitTs,
              price: exitPx,
              orderType: "MARKET",
              note: `Exit: ${spec.favorite} fell to ${fmtCents(exitPx)} (< ${fmtCents(p.exitBelowPrice)}) → SELL at market`,
            }
          : { kind: "resolve", ts: resolveTs, payout: 0n, winner: spec.underdog },
        signalFor: (out) =>
          `Entry: ${spec.market.title} — ${out} @ ${fmtCents(price)} (≥ ${fmtCents(p.minProbability)}, resolves in ${hours.toFixed(1)}h)`,
      };
      trips.push(trip);
      specs.set(trip, spec);
      entry += rng.range(o.gapHours[0], o.gapHours[1]) * HOUR;
    }
  }
  return { trips: trips.sort((x, y) => x.buys[0]!.ts - y.buys[0]!.ts), specs };
}

function settleFavMarkets(specs: Map<Trip, HistoricalMarketSpec>): void {
  for (const [trip, spec] of specs) setResolved(spec.market, trip.win ? spec.favorite : spec.underdog);
}

function openFavTrip(
  env: SeedEnv,
  marketId: string,
  entryAgo: number,
  p: FavParams,
  fee: bigint,
): { trip: Trip; mark: bigint } {
  const { rng } = env.ctx;
  const m = env.ctx.markets.get(marketId)!;
  const fav = favoriteOf(m);
  const mark = px(m, fav);
  const price = snapPrice(bclamp(mark + BigInt(rng.int(-2, 1)) * CENT, p.minProbability, 980_000n));
  const entry = env.now - entryAgo;
  const hours = (Date.parse(m.endDate) - entry) / HOUR;
  return {
    trip: {
      marketId,
      flavour: "favorite",
      feeRate: fee,
      buys: [
        {
          ts: entry,
          price,
          shares: sharesFor(mulDiv(micro(rng.range(0.85, 0.98)), p.maxPositionUsd, ONE, "halfEven"), price),
        },
      ],
      outcomeWin: fav,
      outcomeLose: fav,
      win: true,
      signalFor: (out) =>
        `Entry: ${m.title} — ${out} @ ${fmtCents(price)} (≥ ${fmtCents(p.minProbability)}, resolves in ${hours.toFixed(1)}h)`,
    },
    mark,
  };
}

function favChatter(env: SeedEnv, h: BotHistory, marketCount: number, p: FavParams): void {
  const { rng } = env.ctx;
  for (const [a, b] of h.runningIntervals()) {
    for (let t = a + rng.int(5, 50) * MIN; t < b; t += rng.int(50, 75) * MIN) {
      const within = rng.int(1, Math.min(6, marketCount));
      const above = rng.int(0, within);
      h.log(
        t,
        "DEBUG",
        "STRATEGY",
        `Scanned ${marketCount} markets: ${within} resolve within ${p.maxHoursToResolution}h, ${above} priced ≥ ${fmtCents(p.minProbability)}`,
        {},
      );
    }
  }
}

/* ---------------------------------------------------------------- helpers */

function realizedTarget(targetEquity: bigint, capital: bigint, open: { trip: Trip; mark: bigint }[]): bigint {
  return targetEquity - capital - open.reduce((s, o) => s + tripUnrealized(o.trip, o.mark), 0n);
}

function capitalOfHistory(h: BotHistory): bigint {
  const l = h.data.ledger;
  return l.length ? fromDec(l[l.length - 1]!.capitalAfter) : 0n;
}

const risk = (
  sl: BotRisk["stopLoss"],
  maxOrderUsd: Dec,
  maxOpenPositions: number,
  exposure: BotRisk["maxExposurePerMarket"],
): BotRisk => ({ stopLoss: sl, maxOrderUsd, maxOpenPositions, maxExposurePerMarket: exposure });

/* ---------------------------------------------------------------- the bots */

export function buildBots(env: SeedEnv, acc: AccountIds): BuiltBot[] {
  const { ctx, now } = env;
  const { rng, ids } = ctx;
  const momentum = env.strategies.get(MOMENTUM_ID)!;
  const mm = env.strategies.get(SPREAD_MM_ID)!;
  const fav = env.strategies.get(FAVORITES_ID)!;
  const meta = (name: string, accountId: string, s: StrategyManifest) => ({
    id: ids.id("bot"),
    name,
    accountId,
    strategyId: s.id,
    strategyVersion: s.version,
  });
  const out: BuiltBot[] = [];
  const MOMO_FEE = 6_000n; // 0.6%
  const FAV_FEE = 2_000n; // 0.2%

  /* -------- btc-momo-fast */
  {
    const params = { ...defaultParams(momentum.params), minMovePct: "0.25" };
    const p = momentumParams(params);
    const created = now - 13 * DAY - 2 * HOUR - 17 * MIN;
    const h = new BotHistory(ctx, meta("btc-momo-fast", acc.main, momentum));
    h.ledger(created, "initial", units(350));
    h.start(created + 4 * MIN);
    const p1 = now - 9 * DAY - 3 * HOUR;
    h.pause(p1);
    h.ledger(p1 + 2 * MIN, "withdraw", units(50));
    h.resume(p1 + 6 * MIN);
    const p2 = now - 8 * DAY - 1 * HOUR - 12 * MIN;
    h.pause(p2);
    h.ledger(p2 + 2 * MIN, "top_up", units(50));
    h.resume(p2 + 4 * MIN);
    h.platformRestart(now - 7 * DAY - 11 * HOUR, 0, 1);
    const p3 = now - 6 * DAY - 2 * HOUR - 40 * MIN;
    h.pause(p3);
    h.config(p3 + 3 * MIN, "Params changed: minMovePct 0.3 → 0.25", { minMovePct: { from: "0.3", to: "0.25" } });
    h.resume(p3 + 5 * MIN);
    const series = [seriesBy("BTC"), seriesBy("ETH")];
    const trips = momentumTrips(env, h, series, p, { rate: 0.07, edge: 0.07, fee: MOMO_FEE, tpShare: 0.35 });
    const open = [
      openMomentumTrip(env, series[0]!, p, MOMO_FEE),
      openMomentumTrip(env, series[1]!, p, MOMO_FEE),
    ].filter((x): x is { trip: Trip; mark: bigint } => x !== null);
    calibrate(trips, realizedTarget(412_800_000n, capitalOfHistory(h), open), rng);
    // A couple of unfilled entries that timed out.
    for (let i = 0; i < 4; i++) {
      const t = trips[Math.floor((trips.length * (i + 1)) / 5)];
      if (!t) continue;
      const ts = t.buys[0]!.ts - rng.int(25, 60) * SEC;
      if (!h.isRunningAt(ts)) continue;
      h.cancelledOrder(
        ts,
        t,
        "BUY",
        snapPrice(t.buys[0]!.price - CENT),
        t.buys[0]!.shares,
        "not filled within 10s",
        10 * SEC,
      );
    }
    trips.forEach((t) => h.materialize(t));
    open.forEach((o) => h.materialize(o.trip, o.mark));
    h.log(now - 3 * DAY - 7 * HOUR, "WARN", "RISK", "Order rejected: exceeds max open positions (4)", {});
    momentumChatter(env, h, series, p, [...trips, ...open.map((o) => o.trip)]);
    h.buildEquity(created);
    out.push({
      history: h,
      name: "btc-momo-fast",
      accountId: acc.main,
      strategyId: MOMENTUM_ID,
      marketIds: series.map((s) => s.id),
      params,
      risk: risk({ type: "percent", value: "20", action: "pause" }, "25", 4, { type: "usd", value: "50" }),
      status: "running",
      archived: false,
      createdAt: created,
      startedAt: p3 + 5 * MIN,
    });
  }

  /* -------- btc-momo-patient */
  {
    const params = {
      ...defaultParams(momentum.params),
      entryWindowSec: 300,
      lookbackSec: 240,
      minMovePct: "0.5",
      maxEntryPrice: "0.8",
      orderSizeUsd: "12",
    };
    const p = momentumParams(params);
    const created = now - 20 * DAY - 5 * HOUR - 3 * MIN;
    const h = new BotHistory(ctx, meta("btc-momo-patient", acc.main, momentum));
    h.ledger(created, "initial", units(300));
    h.start(created + 10 * MIN);
    const p1 = now - 11 * DAY - 4 * HOUR;
    h.pause(p1);
    h.config(p1 + 4 * MIN, "Params changed: entryWindowSec 180 → 300, maxEntryPrice 0.85 → 0.8", {
      entryWindowSec: { from: 180, to: 300 },
      maxEntryPrice: { from: "0.85", to: "0.8" },
    });
    h.config(p1 + 5 * MIN, "Risk limits changed: stop-loss $40.00 → $60.00", {
      stopLoss: { from: usd(units(40)), to: usd(units(60)) },
    });
    h.resume(p1 + 7 * MIN);
    const btc = seriesBy("BTC");
    const trips = momentumTrips(env, h, [btc], p, { rate: 0.06, edge: 0.09, fee: MOMO_FEE, tpShare: 0.25 });
    calibrate(trips, realizedTarget(356_120_000n, capitalOfHistory(h), []), rng);
    trips.forEach((t) => h.materialize(t));
    // Resting entry order in the current window (not filled yet).
    const cur = currentWindow(env, btc);
    if (env.now - env.curStart > 60 * SEC) {
      const side = px(cur, "Up") >= ONE / 2n ? "Up" : "Down";
      const price = snapPrice(bigMin(p.maxEntryPrice, px(cur, side) - 2n * CENT));
      const shares = sharesFor(p.orderSizeUsd, price);
      const trip: Trip = {
        marketId: cur.id,
        flavour: "momentum",
        feeRate: MOMO_FEE,
        buys: [],
        outcomeWin: side,
        outcomeLose: side,
        win: true,
      };
      const ts = now - rng.int(20, 50) * SEC;
      h.log(
        ts - 2 * SEC,
        "INFO",
        "STRATEGY",
        `Signal: BTC moved ${fmtPct(side === "Up" ? 0.56 : -0.56)} in last ${p.lookbackSec}s → BUY ${side}`,
        {
          marketId: cur.id,
        },
      );
      h.restingOrder(ts, trip, "BUY", price, shares);
    }
    momentumChatter(env, h, [btc], p, trips);
    h.buildEquity(created);
    out.push({
      history: h,
      name: "btc-momo-patient",
      accountId: acc.main,
      strategyId: MOMENTUM_ID,
      marketIds: [btc.id],
      params,
      risk: risk({ type: "usd", value: "60", action: "pause" }, "20", 2, { type: "usd", value: "30" }),
      status: "running",
      archived: false,
      createdAt: created,
      startedAt: p1 + 7 * MIN,
    });
  }

  /* -------- mm-fed-rates */
  {
    const params = { ...defaultParams(mm.params), maxInventoryShares: 600 };
    const marketId = "fed-cuts-rates";
    const created = now - 16 * DAY - 7 * HOUR - 41 * MIN;
    const h = new BotHistory(ctx, meta("mm-fed-rates", acc.main, mm));
    h.ledger(created, "initial", units(300));
    h.start(created + 5 * MIN);
    const p1 = now - 8 * DAY - 4 * HOUR;
    h.pause(p1);
    h.config(p1 + 2 * MIN, "Params changed: spreadCents 1.5 → 2", { spreadCents: { from: "1.5", to: "2" } });
    h.resume(p1 + 3 * MIN);
    const market = ctx.markets.get(marketId)!;
    const cur = px(market, "Yes");
    const mid = mmMid(simFloat(cur), now, 0.7);
    const invFrom = now - 31 * HOUR;
    const trips = mmTrips(env, h, marketId, mid, { spread: 2n * CENT, size: units(50), winP: 0.7, until: invFrom });
    // Inventory accumulated over the last day while the market drifted down.
    const buys = Array.from({ length: 10 }, (_, i) => {
      const ts = invFrom + (i + 1) * 2.8 * HOUR + rng.int(0, 40) * MIN;
      return {
        ts: Math.min(ts, now - 25 * MIN),
        price: snapProb(mid(ts) - 0.01 + (i < 4 ? 0.02 : 0)),
        shares: units(50),
      };
    });
    const inv: Trip = { marketId, flavour: "mm", feeRate: 0n, buys, outcomeWin: "Yes", outcomeLose: "Yes", win: true };
    const open = [{ trip: inv, mark: cur }];
    calibrate(trips, realizedTarget(298_400_000n, capitalOfHistory(h), open), rng);
    trips.forEach((t) => h.materialize(t));
    h.materialize(inv, cur);
    h.log(
      now - 7 * HOUR,
      "INFO",
      "STRATEGY",
      `Inventory ${fmtShares(tripShares(inv))} / 600 shares — skewing quotes down 1¢`,
      { marketId },
    );
    const q = now - rng.int(4, 12) * SEC;
    h.restingOrder(q, inv, "BUY", snapPrice(cur - 2n * CENT), units(50));
    h.restingOrder(q + SEC, inv, "SELL", snapPrice(cur + CENT), units(50));
    mmChatter(env, h, marketId, mid, 2n * CENT);
    h.buildEquity(created);
    out.push({
      history: h,
      name: "mm-fed-rates",
      accountId: acc.main,
      strategyId: SPREAD_MM_ID,
      marketIds: [marketId],
      params,
      risk: risk({ type: "percent", value: "15", action: "stop_close" }, "50", 1, { type: "usd", value: "250" }),
      status: "running",
      archived: false,
      createdAt: created,
      startedAt: p1 + 3 * MIN,
    });
  }

  /* -------- favorites-sports */
  const sportsIds = FAV_MARKETS.filter((m) => m.category === "Sports").map((m) => m.id);
  {
    const params = { ...defaultParams(fav.params), maxHoursToResolution: 36 };
    const p: FavParams = {
      minProbability: 920_000n,
      maxHoursToResolution: 36,
      maxPositionUsd: units(25),
      exitBelowPrice: 800_000n,
    };
    const created = now - 10 * DAY - 3 * HOUR - 26 * MIN;
    const h = new BotHistory(ctx, meta("favorites-sports", acc.main, fav));
    h.ledger(created, "initial", units(100));
    h.start(created + 3 * MIN);
    h.ledger(now - 7 * DAY - 3 * HOUR - 10 * MIN, "top_up", units(100));
    h.pause(now - 5 * HOUR - 4 * MIN);
    const { trips, specs } = favTrips(env, h, ["Sports"], p, { gapHours: [8, 20], winP: 0.93, fee: FAV_FEE });
    const open = [
      openFavTrip(env, "mlb-dodgers-padres", 10 * HOUR + 12 * MIN, p, FAV_FEE),
      openFavTrip(env, "mlb-yankees-orioles", 8 * HOUR + 3 * MIN, p, FAV_FEE),
      openFavTrip(env, "cfb-ohio-state-purdue", 5 * HOUR + 50 * MIN, p, FAV_FEE),
      openFavTrip(env, "atp-sinner-rune-china-open", 5 * HOUR + 20 * MIN, p, FAV_FEE),
    ];
    calibrate(trips, realizedTarget(units(210), units(200), open), rng);
    settleFavMarkets(specs);
    trips.forEach((t) => h.materialize(t));
    open.forEach((o) => h.materialize(o.trip, o.mark));
    favChatter(env, h, sportsIds.length, p);
    h.buildEquity(created);
    out.push({
      history: h,
      name: "favorites-sports",
      accountId: acc.main,
      strategyId: FAVORITES_ID,
      marketIds: sportsIds,
      params,
      risk: risk({ type: "percent", value: "25", action: "pause" }, "25", 6, { type: "usd", value: "25" }),
      status: "paused",
      statusReason: "manual",
      archived: false,
      createdAt: created,
      startedAt: created + 3 * MIN,
    });
  }

  /* -------- eth-sol-momo (idle, never started) */
  {
    const params = { ...defaultParams(momentum.params) };
    const created = now - 7 * DAY - 2 * HOUR - 8 * MIN;
    const h = new BotHistory(ctx, meta("eth-sol-momo", acc.main, momentum));
    h.log(created, "INFO", "SYSTEM", "Bot created", {});
    h.ledger(created, "initial", units(150));
    h.buildEquity(created);
    out.push({
      history: h,
      name: "eth-sol-momo",
      accountId: acc.main,
      strategyId: MOMENTUM_ID,
      marketIds: [seriesBy("ETH").id, seriesBy("SOL").id],
      params,
      risk: risk({ type: "percent", value: "20", action: "stop_close" }, "25", 5, { type: "percent", value: "30" }),
      status: "idle",
      archived: false,
      createdAt: created,
    });
  }

  /* -------- xrp-momo-v1 (stopped by stop-loss) */
  {
    const params = { ...defaultParams(momentum.params), orderSizeUsd: "12" };
    const p = momentumParams(params);
    const created = now - 18 * DAY - 2 * HOUR - 50 * MIN;
    const h = new BotHistory(ctx, meta("xrp-momo-v1", acc.main, momentum));
    h.ledger(created, "initial", units(100));
    h.start(created + 6 * MIN);
    const lastWindow = now - 2 * DAY - 5 * HOUR;
    h.halt(lastWindow);
    const xrp = seriesBy("XRP");
    const trips = momentumTrips(env, h, [xrp], p, { rate: 0.06, edge: 0.03, fee: MOMO_FEE, tpShare: 0.3 });
    const LIMIT = -25n * ONE;
    const FINAL = -28_700_000n;
    const SOFT_FLOOR = -20n * ONE;
    // Keep the curve above the limit until the very end…
    let pnl = 0n;
    for (const t of trips) {
      if (pnl + tripPnl(t) <= SOFT_FLOOR) t.win = true;
      pnl += tripPnl(t);
    }
    // …and hover around break-even rather than drifting far up.
    const minRunning = () => {
      let run = 0n;
      let lo = 0n;
      for (const t of trips) {
        run += tripPnl(t);
        lo = bigMin(lo, run);
      }
      return { lo, total: run };
    };
    for (const t of rng.shuffle([...trips])) {
      if (minRunning().total <= 6n * ONE) break;
      if (!t.win) continue;
      t.win = false;
      if (minRunning().lo <= SOFT_FLOOR) t.win = true;
    }
    // …then a losing streak crosses it.
    let cut = -1;
    let before = 0n;
    for (let j = trips.length - 1; j >= 0 && cut < 0; j--) {
      trips[j]!.win = false;
      let run = 0n;
      for (let i = 0; i < trips.length; i++) {
        const p2 = tripPnl(trips[i]!);
        if (run + p2 <= LIMIT) {
          cut = i;
          before = run;
          break;
        }
        run += p2;
      }
    }
    const kept = cut >= 0 ? trips.slice(0, cut + 1) : trips;
    const last = kept[kept.length - 1]!;
    // Size the crossing loss so total PnL lands on FINAL.
    const want = FINAL - before;
    let best = last.buys[0]!.shares;
    let bestErr: bigint | null = null;
    const buyPx = last.buys[0]!.price;
    const guess = mulDiv(-want, ONE, buyPx + mulDiv(buyPx, last.feeRate, ONE, "ceil"), "trunc");
    for (let sh = roundSize(guess - 300_000n, 2, "floor"); sh <= guess + 300_000n; sh += CENT) {
      last.buys[0]!.shares = sh;
      const d = tripPnl(last) - want;
      const err = d < 0n ? -d : d;
      if (bestErr === null || err < bestErr) {
        bestErr = err;
        best = sh;
      }
    }
    last.buys[0]!.shares = best;
    const exit = tripExit(last)!;
    const stopAt = exit.ts + 2 * SEC;
    // Replace the provisional halt with the real stop-loss sequence.
    const hx = new BotHistory(ctx, h.meta);
    hx.ledger(created, "initial", units(100));
    hx.start(created + 6 * MIN);
    hx.log(
      stopAt,
      "ERROR",
      "RISK",
      `Stop-loss triggered: total PnL ${fmtSignedUsd(FINAL)} ≤ ${fmtSignedUsd(LIMIT)} limit → Stop & close`,
      { totalPnl: toDec(FINAL), threshold: toDec(LIMIT), action: "stop_close", reason: "stop_loss" },
      "stop_loss",
    );
    hx.log(stopAt + SEC, "INFO", "SYSTEM", "Stopping: cancelling open orders and closing positions", {});
    hx.stop(stopAt + 3 * SEC, "stop_loss");
    kept.forEach((t) => hx.materialize(t));
    momentumChatter(env, hx, [xrp], p, kept);
    hx.buildEquity(created);
    out.push({
      history: hx,
      name: "xrp-momo-v1",
      accountId: acc.main,
      strategyId: MOMENTUM_ID,
      marketIds: [xrp.id],
      params,
      risk: risk({ type: "usd", value: "25", action: "stop_close" }, "15", 2, { type: "usd", value: "20" }),
      status: "stopped",
      statusReason: "stop_loss",
      archived: false,
      createdAt: created,
      startedAt: created + 6 * MIN,
    });
  }

  /* -------- eth-momo-v0 (archived) */
  {
    const params = { ...defaultParams(momentum.params), minMovePct: "0.2", maxEntryPrice: "0.9" };
    const p = momentumParams(params);
    const created = now - 28 * DAY - 6 * HOUR - 12 * MIN;
    const stoppedAt = now - 17 * DAY - 2 * HOUR - 30 * MIN;
    const archivedAt = now - 16 * DAY - 20 * HOUR;
    const h = new BotHistory(ctx, meta("eth-momo-v0", acc.main, momentum));
    h.ledger(created, "initial", units(200));
    h.start(created + 2 * MIN);
    h.stop(stoppedAt, "manual");
    const eth = seriesBy("ETH");
    const trips = momentumTrips(env, h, [eth], p, { rate: 0.08, edge: 0.0, fee: MOMO_FEE, tpShare: 0.3 });
    calibrate(trips, -38_400_000n, rng);
    trips.forEach((t) => h.materialize(t));
    momentumChatter(env, h, [eth], p, trips);
    const cash = h.cashAt(archivedAt);
    h.ledger(archivedAt, "withdraw", cash);
    h.log(archivedAt + SEC, "INFO", "SYSTEM", "Bot archived", {});
    h.buildEquity(created, archivedAt + 2 * SEC, archivedAt);
    out.push({
      history: h,
      name: "eth-momo-v0",
      accountId: acc.main,
      strategyId: MOMENTUM_ID,
      marketIds: [eth.id],
      params,
      risk: risk({ type: "percent", value: "40", action: "stop_close" }, "25", 3, { type: "usd", value: "40" }),
      status: "stopped",
      statusReason: "manual",
      archived: true,
      createdAt: created,
      startedAt: created + 2 * MIN,
    });
  }

  /* -------- mm-research (Research; with incidents its orders are rejected for lack of cash) */
  {
    const params = { ...defaultParams(mm.params), spreadCents: "1.5", orderSizeShares: 40, refreshIntervalSec: 10 };
    const marketId = "bitcoin-150k";
    const created = now - 12 * DAY - 4 * HOUR - 9 * MIN;
    const inventoryFrom = env.incidents ? now - 2 * DAY - 5 * HOUR : now - 3 * HOUR;
    const h = new BotHistory(ctx, meta("mm-research", acc.research, mm));
    h.ledger(created, "initial", units(450));
    h.start(created + 4 * MIN);
    const market = ctx.markets.get(marketId)!;
    const cur = px(market, "Yes");
    const mid = mmMid(simFloat(cur), now, 2.1);
    const trips = mmTrips(env, h, marketId, mid, {
      spread: 15_000n,
      size: units(40),
      winP: 0.74,
      until: inventoryFrom - HOUR,
    });
    const inv: Trip = {
      marketId,
      flavour: "mm",
      feeRate: 0n,
      buys: [{ ts: inventoryFrom, price: snapPrice(cur), shares: units(10) }],
      outcomeWin: "Yes",
      outcomeLose: "Yes",
      win: true,
    };
    const open = [{ trip: inv, mark: cur }];
    calibrate(trips, realizedTarget(483_550_000n, units(450), open), rng);
    trips.forEach((t) => h.materialize(t));
    h.materialize(inv, cur);
    const rejectedFrom = env.incidents ? inventoryFrom + 2 * HOUR + rng.int(2, 10) * MIN : now;
    for (let t = rejectedFrom; t < now - 30 * SEC; t += rng.int(18, 34) * MIN) {
      h.rejectedOrder(
        t,
        marketId,
        "Yes",
        "BUY",
        snapProb(mid(t) - 0.01),
        units(40),
        "Insufficient account cash (balance mismatch)",
      );
    }
    h.restingOrder(now - rng.int(20, 90) * SEC, inv, "SELL", snapPrice(cur + CENT), units(10));
    mmChatter(env, h, marketId, mid, 15_000n);
    h.buildEquity(created);
    out.push({
      history: h,
      name: "mm-research",
      accountId: acc.research,
      strategyId: SPREAD_MM_ID,
      marketIds: [marketId],
      params,
      risk: risk({ type: "percent", value: "20", action: "pause" }, "40", 1, { type: "percent", value: "60" }),
      status: "running",
      archived: false,
      createdAt: created,
      startedAt: created + 4 * MIN,
    });
  }

  /* -------- legacy-favorites (Old wallet; with incidents its credentials are rejected) */
  {
    const marketIds = [...FAV_MARKETS.filter((m) => m.category !== "Sports").map((m) => m.id), "mlb-braves-mets"];
    const params = { ...defaultParams(fav.params), maxHoursToResolution: 48, sideSelection: "any_above_threshold" };
    const p: FavParams = {
      minProbability: 920_000n,
      maxHoursToResolution: 48,
      maxPositionUsd: units(25),
      exitBelowPrice: 800_000n,
    };
    const created = now - 25 * DAY - 1 * HOUR - 33 * MIN;
    const errorAt = now - 6 * HOUR - 21 * MIN;
    const h = new BotHistory(ctx, meta("legacy-favorites", acc.old, fav));
    h.ledger(created, "initial", units(150));
    h.start(created + 8 * MIN);
    if (env.incidents) h.halt(errorAt);
    const { trips, specs } = favTrips(env, h, ["Politics", "Crypto", "Sports"], p, {
      gapHours: [5, 14],
      winP: 0.95,
      fee: FAV_FEE,
    });
    const open = [
      // The game is over and waits for its resolution.
      ...(env.incidents ? [openFavTrip(env, "mlb-braves-mets", 9 * HOUR + 14 * MIN, p, FAV_FEE)] : []),
      openFavTrip(env, "senate-confirms-fed-vice-chair", 7 * HOUR + 2 * MIN, p, FAV_FEE),
      openFavTrip(env, "btc-above-110k", 7 * HOUR + 40 * MIN, p, FAV_FEE),
    ];
    calibrate(trips, realizedTarget(188_200_000n, units(150), open), rng);
    settleFavMarkets(specs);
    trips.forEach((t) => h.materialize(t));
    open.forEach((o) => h.materialize(o.trip, o.mark));
    const pending = (id: string, ago: number, price: bigint) => {
      const m = ctx.markets.get(id)!;
      const outcome = favoriteOf(m);
      const trip: Trip = {
        marketId: id,
        flavour: "favorite",
        feeRate: FAV_FEE,
        buys: [],
        outcomeWin: outcome,
        outcomeLose: outcome,
        win: true,
      };
      h.log(
        now - ago - 3 * SEC,
        "INFO",
        "STRATEGY",
        `Entry: ${m.title} — ${outcome} @ ${fmtCents(price)} (≥ ${fmtCents(p.minProbability)})`,
        { marketId: id },
      );
      h.restingOrder(now - ago, trip, "BUY", price, sharesFor(units(24), price));
    };
    pending("eth-above-4000", 6 * HOUR + 40 * MIN, 920_000n);
    pending("germany-budget-vote", 6 * HOUR + 31 * MIN, 950_000n);
    if (env.incidents) {
      h.log(errorAt - 20 * SEC, "WARN", "SYSTEM", "Polymarket API returned 401 Unauthorized (attempt 3/3)", {
        status: 401,
      });
      h.log(
        errorAt,
        "ERROR",
        "SYSTEM",
        "Account credentials rejected by Polymarket (401). Bot moved to error state",
        { status: 401 },
        "error",
      );
      h.log(errorAt + 4 * SEC, "WARN", "ORDER", "Could not cancel 2 open orders: credentials rejected (401)", {
        openOrders: 2,
      });
    }
    favChatter(env, h, marketIds.length, p);
    h.buildEquity(created);
    out.push({
      history: h,
      name: "legacy-favorites",
      accountId: acc.old,
      strategyId: FAVORITES_ID,
      marketIds,
      params,
      risk: risk({ type: "percent", value: "30", action: "pause" }, "25", 8, { type: "usd", value: "25" }),
      status: env.incidents ? "error" : "running",
      ...(env.incidents ? { errorMessage: "Account credentials rejected by Polymarket (401)" } : {}),
      archived: false,
      createdAt: created,
      startedAt: created + 8 * MIN,
    });
  }

  return out;
}

/* ---------------------------------------------------------------- paper bots */

/** `btc-momo-paper` sits out the US open ("Skip US open" preset). */
export function seedSchedule(): TradingSchedule {
  return SCHEDULE_PRESETS.find((p) => p.id === "skip-us-open")!.build("UTC");
}

/**
 * Two bots on the seeded paper account: `btc-momo-paper` (running, bigger virtual stakes) and `sol-momo-paper`
 * (idle). Built after the live bots so the live seed (ids, trips) stays unchanged.
 */
export function buildPaperBots(env: SeedEnv, paperAccountId: string): BuiltBot[] {
  const { ctx, now } = env;
  const { rng, ids } = ctx;
  const momentum = env.strategies.get(MOMENTUM_ID)!;
  const meta = (name: string) => ({
    id: ids.id("bot"),
    name,
    accountId: paperAccountId,
    strategyId: momentum.id,
    strategyVersion: momentum.version,
  });
  const MOMO_FEE = 6_000n;
  const out: BuiltBot[] = [];

  {
    const params = { ...defaultParams(momentum.params), minMovePct: "0.35", orderSizeUsd: "60" };
    const p = momentumParams(params);
    const created = now - 7 * DAY - 5 * HOUR - 12 * MIN;
    const h = new BotHistory(ctx, meta("btc-momo-paper"));
    h.ledger(created, "initial", units(2500));
    h.start(created + 3 * MIN);
    const btc = seriesBy("BTC");
    const trips = momentumTrips(env, h, [btc], p, { rate: 0.06, edge: 0.08, fee: MOMO_FEE, tpShare: 0.3 });
    const open = [openMomentumTrip(env, btc, p, MOMO_FEE)].filter((x): x is { trip: Trip; mark: bigint } => x !== null);
    calibrate(trips, realizedTarget(2_731_400_000n, capitalOfHistory(h), open), rng);
    trips.forEach((t) => h.materialize(t));
    open.forEach((o) => h.materialize(o.trip, o.mark));
    momentumChatter(env, h, [btc], p, [...trips, ...open.map((o) => o.trip)]);
    h.buildEquity(created);
    out.push({
      history: h,
      name: "btc-momo-paper",
      accountId: paperAccountId,
      strategyId: MOMENTUM_ID,
      marketIds: [btc.id],
      params,
      risk: {
        ...risk({ type: "percent", value: "20", action: "pause" }, "100", 3, { type: "usd", value: "300" }),
        schedule: seedSchedule(),
      },
      status: "running",
      archived: false,
      createdAt: created,
      startedAt: created + 3 * MIN,
    });
  }

  {
    const params = { ...defaultParams(momentum.params), orderSizeUsd: "40" };
    const created = now - 20 * HOUR - 31 * MIN;
    const h = new BotHistory(ctx, meta("sol-momo-paper"));
    h.log(created, "INFO", "SYSTEM", "Bot created", {});
    h.ledger(created, "initial", units(1000));
    h.buildEquity(created);
    out.push({
      history: h,
      name: "sol-momo-paper",
      accountId: paperAccountId,
      strategyId: MOMENTUM_ID,
      marketIds: [seriesBy("SOL").id],
      params,
      risk: risk({ type: "percent", value: "20", action: "stop_close" }, "50", 3, { type: "percent", value: "30" }),
      status: "idle",
      archived: false,
      createdAt: created,
    });
  }
  return out;
}
