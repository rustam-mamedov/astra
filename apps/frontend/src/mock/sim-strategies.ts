import type { Bot, Market } from "@astra/shared";
import { abs, formatDec, fromDec, max, min, mulDiv, ONE, roundSize, SCALE, tryParseDec } from "@astra/shared";
import { db, market } from "./db";
import {
  addLog,
  cancelOrder,
  closePositionAtMarket,
  dataOf,
  ensureSeriesWindow,
  fillOrder,
  isOpenOrder,
  placeOrder,
  riskCheck,
  rng,
} from "./ops";
import { FAVORITES_ID, MOMENTUM_ID, SPREAD_MM_ID } from "./seed/strategies";
import { CENT, fmtCents, fmtDuration, fmtPct, fmtShares, HOUR, micro, ms, priceMicro, SEC, snapPrice } from "./util";

/*
 * Live behaviour of the three demo strategies. Runs on every price tick for running bots.
 * Strategy memory (entries per window, throttles) is in-memory only — after a reload it starts fresh,
 * like a real bot process after a restart.
 */

/* ---------------------------------------------------------------- underlying price history */

const HISTORY_MS = 12 * 60 * SEC;
const history = new Map<string, { t: number; price: number }[]>();

export function recordAssetPrice(symbol: string, t: number, price: number): void {
  let list = history.get(symbol);
  if (!list) {
    list = [];
    history.set(symbol, list);
  }
  list.push({ t, price });
  while (list.length > 2 && list[0]!.t < t - HISTORY_MS) list.shift();
}

/** Price at (or just before) t; falls back to the oldest known price. */
function assetPriceAt(symbol: string, t: number): number | undefined {
  const list = history.get(symbol);
  if (!list?.length) return undefined;
  let ans = list[0]!.price;
  for (const p of list) {
    if (p.t > t) break;
    ans = p.price;
  }
  return ans;
}

/* ---------------------------------------------------------------- per-bot memory */

interface WindowMemo {
  entries: number;
  skipped: boolean;
  lastNoSignal: number;
}

const windowMemo = new Map<string, WindowMemo>();
const lastQuote = new Map<string, number>();
const lastScan = new Map<string, number>();

export function resetStrategyMemory(): void {
  windowMemo.clear();
  lastQuote.clear();
  lastScan.clear();
  history.clear();
}

/** `integer` / `duration` param (a number), or the fallback. */
const int = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
/** `number` / `percent` / `price` / `usd` param (a `Dec` string) in micro-units, or the fallback. */
const dec = (v: unknown, fallback: bigint): bigint => tryParseDec(v) ?? fallback;

/** Shares a stake buys at `price`, rounded down to 0.01 so the order never exceeds the stake. */
const sharesFor = (usd: bigint, price: bigint): bigint => roundSize(mulDiv(usd, ONE, price, "floor"), 2, "floor");

/** A float percent move (asset random walk, not money) as a short decimal string for log context. */
const moveDec = (move: number, digits: number): string => formatDec(micro(move), SCALE, { maxFrac: digits });

/* ---------------------------------------------------------------- order matching */

/**
 * Simulated matching of resting LIMIT orders against the market price: marketable orders fill
 * (BUY at price ≤ limit, SELL at price ≥ limit), market-maker quotes also get occasional passive fills.
 */
export function matchOrders(bot: Bot): void {
  const passive = bot.strategyId === SPREAD_MM_ID;
  for (const o of [...dataOf(bot.id).orders]) {
    if (!isOpenOrder(o) || o.type !== "LIMIT") continue;
    const m = market(o.marketId);
    if (!m || m.status !== "open") continue;
    const px = priceMicro(m, o.outcome);
    if (px === undefined) continue;
    const limit = fromDec(o.price);
    const remaining = fromDec(o.size) - fromDec(o.filled);
    if (o.side === "BUY" ? px <= limit : px >= limit) {
      if (o.side === "SELL" || rng.chance(0.7)) fillOrder(bot, o, remaining, limit);
    } else if (passive && rng.chance(0.012)) {
      const part =
        remaining < 10n * ONE
          ? remaining
          : roundSize(mulDiv(remaining, micro(rng.range(0.4, 1)), ONE, "halfEven"), 2, "halfEven");
      fillOrder(bot, o, part, limit);
    }
  }
}

function cancelStale(bot: Bot, maxAgeMs: number, why: string, t: number): void {
  for (const o of dataOf(bot.id).orders) {
    if (isOpenOrder(o) && o.side === "BUY" && fromDec(o.filled) === 0n && t - ms(o.createdAt) > maxAgeMs)
      cancelOrder(bot, o, why);
  }
}

/* ---------------------------------------------------------------- Crypto Up/Down Momentum */

function currentWindow(seriesId: string, t: number): Market | undefined {
  const m = ensureSeriesWindow(seriesId, t, true);
  return m && m.status === "open" ? m : undefined;
}

function stepMomentum(bot: Bot, t: number): void {
  const p = bot.params;
  const entryWindowSec = int(p.entryWindowSec, 180);
  const lookbackSec = int(p.lookbackSec, 180);
  /** Percent, micro-units ("0.3" = 0.3%). */
  const minMovePct = dec(p.minMovePct, 300_000n);
  const maxEntryPrice = dec(p.maxEntryPrice, 850_000n);
  const orderSizeUsd = dec(p.orderSizeUsd, 10n * ONE);
  const takeProfit = dec(p.takeProfitPrice, 970_000n);
  const maxEntries = int(p.maxEntriesPerMarket, 1);
  const data = dataOf(bot.id);
  const sim = db().sim;

  cancelStale(bot, 20 * SEC, "not filled within 20s", t);

  for (const seriesId of bot.marketIds) {
    const symbol = sim.seriesAsset[seriesId];
    const asset = symbol ? sim.assets[symbol] : undefined;
    if (!symbol || !asset) continue;
    const m = currentWindow(seriesId, t);
    if (!m) continue;
    const left = (ms(m.endDate) - t) / 1000;

    // Take-profit for filled entries.
    for (const pos of data.positions) {
      if (pos.status !== "open" || pos.marketId !== m.id) continue;
      const hasSell = data.orders.some(
        (o) => isOpenOrder(o) && o.side === "SELL" && o.marketId === m.id && o.outcome === pos.outcome,
      );
      if (!hasSell && takeProfit > (priceMicro(m, pos.outcome) ?? ONE)) {
        placeOrder(
          bot,
          {
            marketId: m.id,
            outcome: pos.outcome,
            side: "SELL",
            type: "LIMIT",
            price: takeProfit,
            size: fromDec(pos.shares),
          },
          { skipRisk: true },
        );
      }
    }

    if (rng.chance(0.012)) {
      addLog(
        bot.id,
        "DEBUG",
        "MARKET",
        `Book ${symbol} Up/Down 15m: Up ${fmtCents(m.prices.Up ?? "0.5")} / Down ${fmtCents(m.prices.Down ?? "0.5")}, ${fmtDuration(left)} left`,
        { marketId: m.id },
      );
    }

    if (left > entryWindowSec || left < 5) continue;
    const key = `${bot.id}|${m.id}`;
    const memo = windowMemo.get(key) ?? { entries: 0, skipped: false, lastNoSignal: 0 };
    windowMemo.set(key, memo);
    if (memo.entries >= maxEntries) continue;
    if (data.orders.some((o) => isOpenOrder(o) && o.side === "BUY" && o.marketId === m.id)) continue;

    const ref = assetPriceAt(symbol, t - lookbackSec * SEC) ?? sim.windowOpen[m.id] ?? asset.price;
    const move = (asset.price / ref - 1) * 100;
    if (micro(Math.abs(move)) < minMovePct) {
      if (t - memo.lastNoSignal > 60 * SEC) {
        memo.lastNoSignal = t;
        addLog(
          bot.id,
          "DEBUG",
          "STRATEGY",
          `No signal: ${symbol} moved ${fmtPct(move)} in last ${lookbackSec}s (threshold ${formatDec(minMovePct)}%)`,
          { marketId: m.id, move: moveDec(move, 4) },
        );
      }
      continue;
    }
    const outcome = move > 0 ? "Up" : "Down";
    const px = priceMicro(m, outcome) ?? ONE / 2n;
    if (px > maxEntryPrice) {
      if (!memo.skipped) {
        memo.skipped = true;
        addLog(
          bot.id,
          "INFO",
          "STRATEGY",
          `Skipped: ${symbol} moved ${fmtPct(move)} but ${outcome} @ ${fmtCents(px)} is above max entry ${fmtCents(maxEntryPrice)}`,
          { marketId: m.id, outcome, price: formatDec(px) },
        );
      }
      continue;
    }
    memo.entries++;
    addLog(
      bot.id,
      "INFO",
      "STRATEGY",
      `Signal: ${symbol} moved ${fmtPct(move)} in last ${lookbackSec}s → BUY ${outcome}`,
      {
        marketId: m.id,
        outcome,
        move: moveDec(move, 3),
      },
    );
    const price = snapPrice(px);
    const size = sharesFor(min(orderSizeUsd, fromDec(bot.risk.maxOrderUsd)), price);
    placeOrder(bot, { marketId: m.id, outcome, side: "BUY", type: "LIMIT", price, size });
  }
}

/* ---------------------------------------------------------------- Spread Market Maker */

/** Re-quote once the price moved by half a cent or more. */
const REQUOTE = 5_000n;

function stepMarketMaker(bot: Bot, t: number): void {
  const p = bot.params;
  const refreshMs = int(p.refreshIntervalSec, 15) * SEC;
  const last = lastQuote.get(bot.id) ?? 0;
  if (t - last < refreshMs) return;
  lastQuote.set(bot.id, t);

  const m = market(bot.marketIds[0] ?? "");
  if (!m || m.status !== "open") return;
  const outcome = m.outcomes[0]!;
  const data = dataOf(bot.id);
  const spread = dec(p.spreadCents, 2n * ONE) / 100n; // cents → price
  const quoteSize = BigInt(int(p.orderSizeShares, 50)) * ONE;
  const maxInvShares = int(p.maxInventoryShares, 500);
  const maxInv = BigInt(maxInvShares) * ONE;
  const held = data.positions.find((x) => x.status === "open" && x.marketId === m.id && x.outcome === outcome);
  const inv = held ? fromDec(held.shares) : 0n;
  const mid = priceMicro(m, outcome) ?? ONE / 2n;
  // Lean up to 1¢ against inventory (fraction of max inventory, clamped to [0, 1]).
  const skew = p.inventorySkew === false ? 0n : -min(CENT, max(0n, mulDiv(inv, CENT, max(ONE, maxInv), "halfEven")));
  const bid = snapPrice(mid - spread / 2n + skew);
  const ask = snapPrice(max(bid + CENT, mid + spread / 2n + skew));

  const open = data.orders.filter((o) => isOpenOrder(o) && o.marketId === m.id);
  const curBid = open.find((o) => o.side === "BUY");
  const curAsk = open.find((o) => o.side === "SELL");

  // Bid
  if (curBid && abs(fromDec(curBid.price) - bid) >= REQUOTE) cancelOrder(bot, curBid, "requote");
  if (!curBid || !isOpenOrder(curBid)) {
    if (inv >= maxInv) {
      addLog(bot.id, "DEBUG", "STRATEGY", `Bid paused: inventory ${fmtShares(inv)} / ${maxInvShares} shares`, {
        marketId: m.id,
      });
    } else {
      const cap = (fromDec(bot.risk.maxOrderUsd) / bid) * ONE; // whole shares
      const size = max(0n, min(quoteSize, min(maxInv - inv, cap)));
      if (size >= ONE) {
        const req = { marketId: m.id, outcome, side: "BUY" as const, type: "LIMIT" as const, price: bid, size };
        const reason = riskCheck(bot, req);
        if (reason && !reason.includes("balance mismatch")) {
          addLog(bot.id, "DEBUG", "STRATEGY", `Bid skipped: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`, {
            marketId: m.id,
          });
        } else {
          placeOrder(bot, req, { checked: reason });
        }
      }
    }
  }

  // Ask (only from inventory — never short)
  if (curAsk && abs(fromDec(curAsk.price) - ask) >= REQUOTE) cancelOrder(bot, curAsk, "requote");
  if ((!curAsk || !isOpenOrder(curAsk)) && inv >= ONE) {
    const size = min(quoteSize, (inv / ONE) * ONE);
    placeOrder(bot, { marketId: m.id, outcome, side: "SELL", type: "LIMIT", price: ask, size }, { skipRisk: true });
  }

  addLog(
    bot.id,
    "DEBUG",
    "STRATEGY",
    `Quotes refreshed: bid ${fmtCents(bid)} / ask ${fmtCents(ask)} (mid ${fmtCents(snapPrice(mid))})`,
    {
      marketId: m.id,
      bid: formatDec(bid),
      ask: formatDec(ask),
      inventory: fmtShares(inv),
    },
  );
}

/* ---------------------------------------------------------------- Favorite Near Resolution */

function stepFavorites(bot: Bot, t: number): void {
  const p = bot.params;
  const minProb = dec(p.minProbability, 920_000n);
  const maxHours = int(p.maxHoursToResolution, 24);
  const maxPos = dec(p.maxPositionUsd, 25n * ONE);
  const exitBelow = dec(p.exitBelowPrice, 800_000n);
  const anySide = p.sideSelection === "any_above_threshold";
  const data = dataOf(bot.id);

  cancelStale(bot, 120 * SEC, "not filled within 2m", t);

  // Exits run every tick.
  for (const pos of data.positions) {
    if (pos.status !== "open") continue;
    const m = market(pos.marketId);
    if (!m || m.status !== "open") continue;
    const px = priceMicro(m, pos.outcome) ?? fromDec(pos.currentPrice);
    if (px < exitBelow) {
      addLog(
        bot.id,
        "WARN",
        "STRATEGY",
        `${pos.outcome} fell to ${fmtCents(px)} (below exit ${fmtCents(exitBelow)}) — selling at market`,
        {
          marketId: m.id,
          price: formatDec(px),
        },
      );
      closePositionAtMarket(bot, pos);
    }
  }

  const last = lastScan.get(bot.id) ?? 0;
  if (t - last < 30 * SEC) return;
  lastScan.set(bot.id, t);

  let within = 0;
  let above = 0;
  const candidates: { m: Market; outcome: string; price: bigint }[] = [];
  for (const id of bot.marketIds) {
    const m = market(id);
    if (!m || m.status !== "open") continue;
    const hours = (ms(m.endDate) - t) / HOUR;
    if (hours > maxHours) continue;
    within++;
    const pr = (o: string) => priceMicro(m, o) ?? 0n;
    const sorted = [...m.outcomes].sort((a, b) => (pr(b) > pr(a) ? 1 : pr(b) < pr(a) ? -1 : 0));
    const qualifying = (anySide ? sorted : sorted.slice(0, 1)).filter((o) => pr(o) >= minProb);
    if (!qualifying.length) continue;
    above++;
    const busy =
      data.positions.some((x) => x.status === "open" && x.marketId === m.id) ||
      data.orders.some((o) => isOpenOrder(o) && o.marketId === m.id);
    if (!busy) candidates.push({ m, outcome: qualifying[0]!, price: pr(qualifying[0]!) });
  }
  addLog(
    bot.id,
    "DEBUG",
    "STRATEGY",
    `Scanned ${bot.marketIds.length} markets: ${within} resolve within ${maxHours}h, ${above} priced ≥ ${fmtCents(minProb)}`,
    {},
  );
  if (!candidates.length || !rng.chance(0.3)) return;
  const c = rng.pick(candidates);
  const price = snapPrice(c.price);
  addLog(
    bot.id,
    "INFO",
    "STRATEGY",
    `Entry: ${c.m.title} — ${c.outcome} @ ${fmtCents(price)} (≥ ${fmtCents(minProb)})`,
    { marketId: c.m.id },
  );
  const size = sharesFor(min(maxPos, fromDec(bot.risk.maxOrderUsd)), price);
  placeOrder(bot, { marketId: c.m.id, outcome: c.outcome, side: "BUY", type: "LIMIT", price, size });
}

/* ---------------------------------------------------------------- dispatcher */

export function stepBot(bot: Bot, t: number): void {
  matchOrders(bot);
  if (bot.status !== "running") return;
  switch (bot.strategyId) {
    case MOMENTUM_ID:
      stepMomentum(bot, t);
      break;
    case SPREAD_MM_ID:
      stepMarketMaker(bot, t);
      break;
    case FAVORITES_ID:
      stepFavorites(bot, t);
      break;
    default:
      break;
  }
}
