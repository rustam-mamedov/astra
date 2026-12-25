import type { Market } from "@astra/shared";
import { fromDec, ONE, plural } from "@astra/shared";
import { mockRealtime } from "@/realtime/mock";
import { useDevToolsStore } from "@/stores/devtools";
import { db, market } from "./db";
import {
  addLog,
  closeMarket,
  dataOf,
  ensureSeriesWindow,
  findAccount,
  flushTouched,
  isAccountTradable,
  isOpenOrder,
  markAll,
  marketChanged,
  now,
  openPositionsOf,
  pushEquity,
  checkStopLoss,
  resolveMarket,
  rng,
  settlePendingStops,
  touchAccount,
  touchBot,
  triggerStopLossOn,
} from "./ops";
import { MM_MARKETS, SERIES, tickSizeOf, upProbability, windowMarketId } from "./seed/markets";
import { recordAssetPrice, resetStrategyMemory, stepBot } from "./sim-strategies";
import { binaryPrices, clamp, HOUR, iso, micro, ms, priceMicro, QUARTER, SEC, simFloat, snapProb } from "./util";

/*
 * The live simulator: price ticks, strategy steps, equity points, market lifecycle and rare events.
 * Every loop is skipped while Developer tools → "Pause simulator" is on.
 */

const MM_IDS = new Set(MM_MARKETS.map((m) => m.id));
const MAX_RANDOM_STOP_LOSSES = 2;

interface Timers {
  tick: ReturnType<typeof setTimeout> | null;
  equity: ReturnType<typeof setInterval> | null;
  clock: ReturnType<typeof setInterval> | null;
  rare: ReturnType<typeof setTimeout> | null;
}

const timers: Timers = { tick: null, equity: null, clock: null, rare: null };
let running = false;
let lastTick = 0;
let randomStopLosses = 0;

/** Per-window drift of each asset and whether the final-minutes momentum burst happens. */
const windowDrift = new Map<string, { windowStart: number; drift: number; burst: boolean }>();
/** In-memory "fair value" the catalog markets mean-revert to. */
const targets = new Map<string, number>();
/** Near-resolution favorites that will be upset (decided once per market). */
const upsets = new Map<string, boolean>();

const paused = (): boolean => useDevToolsStore.getState().simulatorPaused;

/* ---------------------------------------------------------------- prices */

function driftFor(symbol: string, vol: number, t: number): { drift: number; burst: boolean } {
  const start = Math.floor(t / QUARTER) * QUARTER;
  let d = windowDrift.get(symbol);
  if (!d || d.windowStart !== start) {
    d = { windowStart: start, drift: rng.normal() * vol * 0.02, burst: rng.chance(0.45) };
    windowDrift.set(symbol, d);
  }
  return d;
}

function tickAssets(t: number, dt: number): void {
  const sim = db().sim;
  for (const s of SERIES) {
    const asset = sim.assets[s.symbol];
    if (!asset) continue;
    const { drift, burst } = driftFor(s.symbol, asset.vol, t);
    const windowStart = Math.floor(t / QUARTER) * QUARTER;
    let mu = drift;
    if (burst && windowStart + QUARTER - t < 180 * SEC) {
      const open = sim.windowOpen[windowMarketId(s.symbol, windowStart)] ?? asset.price;
      mu += Math.sign(asset.price - open || 1) * asset.vol * 0.08;
    }
    asset.price = asset.price * Math.exp(mu * dt + asset.vol * Math.sqrt(dt) * rng.normal());
    recordAssetPrice(s.symbol, t, asset.price);
  }
}

/** Sets both prices of a binary market from the first outcome's price (micro-units). */
function setBinary(m: Market, first: bigint): void {
  const next = binaryPrices(m.outcomes, first);
  const a = m.outcomes[0]!;
  if (next[a] === m.prices[a]) return;
  m.prices = next;
  m.tickSize = tickSizeOf(fromDec(next[a]!));
  marketChanged(m);
}

function tickSeriesMarkets(t: number): void {
  const sim = db().sim;
  for (const s of SERIES) {
    const asset = sim.assets[s.symbol];
    if (!asset) continue;
    const m = ensureSeriesWindow(s.id, t, true);
    if (!m || m.status !== "open") continue;
    const open = sim.windowOpen[m.id] ?? asset.price;
    const left = Math.max(0, (ms(m.endDate) - t) / 1000);
    setBinary(m, micro(upProbability(asset, open, left)));
  }
}

function tickCatalogMarkets(t: number): void {
  for (const m of db().markets) {
    if (m.seriesId || m.status !== "open" || m.outcomes.length !== 2) continue;
    if (!rng.chance(0.5)) continue;
    // Fair-value random walk in probability space (float simulation state, snapped to the tick grid below).
    const first = simFloat(priceMicro(m, m.outcomes[0]!) ?? ONE / 2n);
    const hoursLeft = (ms(m.endDate) - t) / HOUR;
    let target = targets.get(m.id) ?? first;
    let speed = 0.08;
    let noise = MM_IDS.has(m.id) ? 0.004 : 0.002;
    if (!MM_IDS.has(m.id) && hoursLeft < 3 && (first >= 0.8 || first <= 0.2)) {
      // Near resolution: the favorite converges to ~98.5¢ (occasionally the underdog comes back).
      let upset = upsets.get(m.id);
      if (upset === undefined) {
        upset = rng.chance(0.1);
        upsets.set(m.id, upset);
      }
      const leaderIsFirst = first >= 0.5;
      const leaderTarget = upset ? 0.3 : 0.97 + 0.015 * clamp(1 - hoursLeft / 3, 0, 1);
      target = leaderIsFirst ? leaderTarget : 1 - leaderTarget;
      speed = upset ? 0.01 : 0.05;
      noise = 0.0015;
    } else {
      target = clamp(target + rng.normal() * 0.0015, 0.03, 0.97);
    }
    targets.set(m.id, target);
    const next = clamp(first + (target - first) * speed + rng.normal() * noise, 0.005, 0.995);
    setBinary(m, snapProb(next));
  }
}

function priceTick(): void {
  const t = now();
  const dt = lastTick ? clamp((t - lastTick) / 1000, 0.2, 5) : 1.5;
  lastTick = t;
  tickAssets(t, dt);
  tickSeriesMarkets(t);
  tickCatalogMarkets(t);
  markAll();
  for (const b of db().bots) {
    if (b.archived) continue;
    if (b.status !== "running") continue;
    const acc = findAccount(b.accountId);
    if (!isAccountTradable(acc)) continue;
    stepBot(b, t);
  }
}

/* ---------------------------------------------------------------- equity, clock, rare events */

function equityTick(): void {
  const t = now();
  const d = db();
  for (const b of d.bots) {
    if (b.archived) continue;
    pushEquity(b, t);
    touchBot(b.id);
    checkStopLoss(b);
  }
  for (const a of d.accounts) {
    if (a.deleted || d.sim.accountErrors[a.id]) continue;
    a.lastSyncedAt = iso(t);
    touchAccount(a.id);
  }
}

/** Winner = the outcome with the highest price; a tie cancels the market. */
export function winnerByPrice(m: Market): string | null {
  const pr = (o: string) => priceMicro(m, o) ?? 0n;
  const sorted = [...m.outcomes].sort((a, b) => (pr(b) > pr(a) ? 1 : pr(b) < pr(a) ? -1 : 0));
  const top = sorted[0];
  if (top === undefined) return null;
  const second = sorted[1];
  if (second !== undefined && pr(top) === pr(second)) return null;
  return top;
}

function clockTick(): void {
  const t = now();
  const d = db();
  for (const m of [...d.markets]) {
    if (m.status === "open" && ms(m.endDate) <= t) closeMarket(m, t);
  }
  for (const [id, at] of Object.entries(d.sim.resolveAt)) {
    if (at > t) continue;
    const m = market(id);
    if (!m || m.status === "resolved" || m.status === "canceled") {
      delete d.sim.resolveAt[id];
      continue;
    }
    if (m.status === "open") closeMarket(m, t);
    resolveMarket(m, winnerByPrice(m), { notify: false });
  }
  for (const s of SERIES) ensureSeriesWindow(s.id, t, true);
}

function rareEvent(): void {
  const d = db();
  const roll = rng.next();
  if (roll < 0.3 && randomStopLosses < MAX_RANDOM_STOP_LOSSES) {
    const candidates = d.bots.filter(
      (b) =>
        !b.archived &&
        b.status === "running" &&
        isAccountTradable(findAccount(b.accountId)) &&
        fromDec(b.metrics.capital) > 0n,
    );
    if (candidates.length) {
      const bot = rng.pick(candidates);
      try {
        triggerStopLossOn(bot);
        randomStopLosses++;
        return;
      } catch {
        // not enough capital at risk — fall through to an early resolution
      }
    }
  }
  if (roll < 0.75) {
    const held = new Set<string>();
    for (const b of d.bots) for (const p of dataOf(b.id).positions) if (p.status === "open") held.add(p.marketId);
    const candidates = d.markets.filter((m) => !m.seriesId && m.status === "open" && held.has(m.id));
    if (!candidates.length) return;
    const m = rng.pick(candidates);
    const leader = winnerByPrice(m);
    const winner = leader && rng.chance(0.9) ? leader : (m.outcomes.find((o) => o !== leader) ?? leader);
    resolveMarket(m, winner, { notify: true, early: true });
  }
}

/* ---------------------------------------------------------------- scheduling */

function guarded(fn: () => void): () => void {
  return () => {
    if (!running || paused()) return;
    try {
      fn();
    } catch (err) {
      console.error("[mock] simulator step failed", err);
    }
    flushTouched();
  };
}

function scheduleTick(): void {
  timers.tick = setTimeout(
    () => {
      guarded(priceTick)();
      if (running) scheduleTick();
    },
    rng.int(1000, 2000),
  );
}

function scheduleRare(): void {
  timers.rare = setTimeout(
    () => {
      if (useDevToolsStore.getState().rareEvents) guarded(rareEvent)();
      if (running) scheduleRare();
    },
    rng.int(120, 180) * SEC,
  );
}

export function startEngine(): void {
  if (running) return;
  running = true;
  lastTick = 0;
  scheduleTick();
  timers.equity = setInterval(guarded(equityTick), 5 * SEC);
  timers.clock = setInterval(guarded(clockTick), SEC);
  scheduleRare();
}

export function stopEngine(): void {
  running = false;
  if (timers.tick) clearTimeout(timers.tick);
  if (timers.rare) clearTimeout(timers.rare);
  if (timers.equity) clearInterval(timers.equity);
  if (timers.clock) clearInterval(timers.clock);
  timers.tick = timers.rare = timers.equity = timers.clock = null;
}

/** Clears in-memory simulator state (Reset demo data). */
export function resetEngineMemory(): void {
  windowDrift.clear();
  targets.clear();
  upsets.clear();
  randomStopLosses = 0;
  resetStrategyMemory();
}

/* ---------------------------------------------------------------- restore after reload */

/**
 * Reconciles a restored snapshot with the time the tab was closed: running time is not counted,
 * ended markets are closed / resolved, each series jumps straight to its current window, pending
 * stops complete, and running bots log a restart line.
 */
export function reconcileOnLoad(restored: boolean): void {
  const d = db();
  const t = now();
  const sim = d.sim;

  if (restored) {
    const last = sim.lastPersistAt || t;
    for (const b of d.bots) {
      if (b.status !== "running") continue;
      const since = sim.runningSince[b.id];
      if (since !== undefined) sim.runtimeBase[b.id] = (sim.runtimeBase[b.id] ?? 0) + Math.max(0, last - since) / 1000;
      sim.runningSince[b.id] = t;
    }
    for (const m of [...d.markets]) {
      if (m.status !== "open" || ms(m.endDate) > t) continue;
      if (sim.resolveAt[m.id] === undefined) sim.resolveAt[m.id] = ms(m.endDate) + rng.int(60, 120) * SEC;
      closeMarket(m, t);
    }
    for (const [id, at] of Object.entries(sim.resolveAt)) {
      const m = market(id);
      if (!m || m.status === "resolved" || m.status === "canceled") {
        delete sim.resolveAt[id];
        continue;
      }
      if (at <= t) resolveMarket(m, winnerByPrice(m), { notify: false });
    }
  }
  for (const s of SERIES) ensureSeriesWindow(s.id, t, false);
  settlePendingStops(true);

  if (restored) {
    for (const b of d.bots) {
      if (b.archived || b.status !== "running") continue;
      const orders = dataOf(b.id).orders.filter(isOpenOrder).length;
      const positions = openPositionsOf(b.id).length;
      addLog(
        b.id,
        "INFO",
        "SYSTEM",
        `Resumed after platform restart (reconciled ${plural(orders, "open order")}, ${plural(positions, "position")})`,
        { openOrders: orders, positions },
        t,
        "restart_resumed",
      );
      touchBot(b.id, { positions: true, orders: true });
    }
  }
  for (const a of d.accounts) touchAccount(a.id, true);

  mockRealtime.setConnection("live");
  flushTouched();
}
