import type { BotLog, EquityPoint, Market } from "@astra/shared";
import { fromDec } from "@astra/shared";
import { delMany, get, getMany, keys, setMany } from "idb-keyval";
import { config } from "@/app/config";
import { useDevToolsStore } from "@/stores/devtools";
import { browserTimezone, DEFAULT_RISK, generateSeed } from "./seed";
import { seedSchedule } from "./seed/bots";
import { seedGroups } from "./seed/groups";
import type { MockDb, Snapshot } from "./types";
import { HOUR, ms, QUARTER } from "./util";

/*
 * In-memory mock database + IndexedDB persistence.
 *
 * Keys: `${prefix}:db` holds everything except logs; `${prefix}:logs:${botId}` holds one bot's logs.
 * Writes are throttled (~5 s) and only dirty keys are written.
 */

const PREFIX = config.mock.storagePrefix;
const DB_KEY = `${PREFIX}:db`;
const logsKey = (botId: string) => `${PREFIX}:logs:${botId}`;
const WRITE_DELAY_MS = 5000;

interface State {
  snap: Snapshot;
  markets: Map<string, Market>;
  logSeq: Map<string, number>;
}

let state: State | null = null;
let dbDirty = false;
const dirtyLogs = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;
let storageOk = true;
let writing: Promise<void> = Promise.resolve();

function s(): State {
  if (!state) throw new Error("Mock DB is not loaded yet");
  return state;
}

export function isLoaded(): boolean {
  return state !== null;
}

export function db(): MockDb {
  return s().snap.db;
}

/** Logs of a bot (ascending); creates the list on first use. */
export function logsOf(botId: string): BotLog[] {
  const logs = s().snap.logs;
  let list = logs[botId];
  if (!list) {
    list = [];
    logs[botId] = list;
  }
  return list;
}

export function marketsMap(): ReadonlyMap<string, Market> {
  return s().markets;
}

export function market(id: string): Market | undefined {
  return s().markets.get(id);
}

export function addMarket(m: Market): void {
  const st = s();
  if (st.markets.has(m.id)) return;
  st.snap.db.markets.push(m);
  st.markets.set(m.id, m);
  markDirty();
}

/** Next stable log id `${botId}:${n}`. */
export function nextLogId(botId: string): string {
  const st = s();
  let n = st.logSeq.get(botId);
  if (n === undefined) {
    const list = st.snap.logs[botId] ?? [];
    const last = list[list.length - 1];
    const parsed = last ? Number(last.id.slice(last.id.lastIndexOf(":") + 1)) : -1;
    n = Number.isFinite(parsed) ? parsed + 1 : list.length;
  }
  st.logSeq.set(botId, n + 1);
  return `${botId}:${n}`;
}

/* ---------------------------------------------------------------- persistence */

function schedule(): void {
  if (timer !== null || !storageOk) return;
  timer = setTimeout(() => {
    timer = null;
    void flushNow();
  }, WRITE_DELAY_MS);
}

export function markDirty(): void {
  dbDirty = true;
  schedule();
}

export function markLogsDirty(botId: string): void {
  dirtyLogs.add(botId);
  schedule();
}

/** Thins equity points older than 1 h to 15-minute buckets (first, min-pnl and max-pnl point of each bucket). */
export function thinEquity(points: EquityPoint[], now: number): EquityPoint[] {
  const cutoff = Math.floor((now - HOUR) / QUARTER) * QUARTER;
  if (!points.length || ms(points[0]!.ts) >= cutoff) return points;
  const out: EquityPoint[] = [];
  let bucket = Number.NaN;
  let group: EquityPoint[] = [];
  const emit = () => {
    if (!group.length) return;
    if (group.length <= 3) {
      out.push(...group);
    } else {
      const pnl = (p: EquityPoint) => fromDec(p.equity) - fromDec(p.capital);
      let lo = group[0]!;
      let hi = group[0]!;
      for (const p of group) {
        if (pnl(p) < pnl(lo)) lo = p;
        if (pnl(p) > pnl(hi)) hi = p;
      }
      const keep = new Set([group[0]!, lo, hi]);
      for (const p of group) if (keep.has(p)) out.push(p);
    }
    group = [];
  };
  let i = 0;
  for (; i < points.length; i++) {
    const p = points[i]!;
    const t = ms(p.ts);
    if (t >= cutoff) break;
    const b = Math.floor(t / QUARTER);
    if (b !== bucket) {
      emit();
      bucket = b;
    }
    group.push(p);
  }
  emit();
  for (; i < points.length; i++) out.push(points[i]!);
  return out;
}

/** Writes dirty keys now (also used on page hide). */
export function flushNow(): Promise<void> {
  if (!state || !storageOk) return Promise.resolve();
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  if (!dbDirty && dirtyLogs.size === 0) return writing;
  const { snap } = state;
  const now = Date.now();
  const entries: [IDBValidKey, unknown][] = [];
  if (dbDirty) {
    snap.db.sim.lastPersistAt = now;
    for (const data of Object.values(snap.db.botData)) {
      const thinned = thinEquity(data.equity, now);
      if (thinned !== data.equity) data.equity = thinned;
    }
    entries.push([DB_KEY, snap.db]);
  }
  for (const botId of dirtyLogs) entries.push([logsKey(botId), snap.logs[botId] ?? []]);
  dbDirty = false;
  dirtyLogs.clear();
  writing = writing
    .then(() => setMany(entries))
    .catch((err: unknown) => {
      console.warn("[mock] could not persist the demo snapshot; continuing in memory", err);
      storageOk = false;
    });
  return writing;
}

let lifecycleHooked = false;
function hookPageLifecycle(): void {
  if (lifecycleHooked || typeof window === "undefined") return;
  lifecycleHooked = true;
  window.addEventListener("pagehide", () => void flushNow());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flushNow();
  });
}

/* ---------------------------------------------------------------- load / reset */

function install(snap: Snapshot): void {
  state = { snap, markets: new Map(snap.db.markets.map((m) => [m.id, m])), logSeq: new Map() };
  hookPageLifecycle();
}

/** Drops old resolved series windows nobody references (keeps the snapshot from growing forever). */
function pruneMarkets(dbv: MockDb, now: number): void {
  const referenced = new Set<string>();
  for (const d of Object.values(dbv.botData)) {
    for (const p of d.positions) referenced.add(p.marketId);
    for (const o of d.orders) referenced.add(o.marketId);
    for (const t of d.trades) referenced.add(t.marketId);
  }
  for (const p of dbv.unattributed) referenced.add(p.marketId);
  const cutoff = now - 6 * HOUR;
  dbv.markets = dbv.markets.filter(
    (m) =>
      !m.seriesId || m.status === "open" || m.status === "closed" || referenced.has(m.id) || ms(m.endDate) >= cutoff,
  );
  const alive = new Set(dbv.markets.map((m) => m.id));
  for (const id of Object.keys(dbv.sim.windowOpen)) if (!alive.has(id)) delete dbv.sim.windowOpen[id];
}

function migrate(dbv: MockDb): void {
  if (!dbv.system.defaultRisk) dbv.system.defaultRisk = structuredClone(DEFAULT_RISK);
  if (!dbv.sim.accountErrors) dbv.sim.accountErrors = {};
  if (!dbv.sim.resolveAt) dbv.sim.resolveAt = {};
  if (!dbv.system.timezone) dbv.system.timezone = browserTimezone();
  if (dbv.session === undefined) dbv.session = null;
  if (!dbv.sim.scheduleSeeded) {
    const demo = dbv.bots.find((b) => b.name === "btc-momo-paper");
    if (demo && !demo.risk.schedule) demo.risk = { ...demo.risk, schedule: seedSchedule() };
    dbv.sim.scheduleSeeded = true;
  }
  seedGroups(dbv, Date.now());
}

async function readStored(): Promise<Snapshot | null> {
  try {
    const stored = await get<MockDb>(DB_KEY);
    if (!stored || stored.version !== 4 || !Array.isArray(stored.bots)) return null;
    const ids = stored.bots.map((b) => b.id);
    const lists = ids.length ? await getMany<BotLog[] | undefined>(ids.map(logsKey)) : [];
    const logs: Snapshot["logs"] = {};
    ids.forEach((id, i) => {
      logs[id] = lists[i] ?? [];
    });
    return { db: stored, logs };
  } catch (err) {
    console.warn("[mock] IndexedDB unavailable; the demo runs in memory only", err);
    storageOk = false;
    return null;
  }
}

function writeAll(): void {
  dbDirty = true;
  for (const id of Object.keys(s().snap.logs)) dirtyLogs.add(id);
  void flushNow();
}

/** The demo world as it starts, in the scenario picked in the developer tools. */
function freshSeed(): Snapshot {
  return generateSeed(config.mock.seed, Date.now(), useDevToolsStore.getState().scenario);
}

/**
 * Restores the snapshot from IndexedDB, or generates the seed. Returns whether a stored snapshot was used
 * (the engine then reconciles the time the tab was closed).
 */
export async function loadDb(): Promise<{ restored: boolean }> {
  const stored = await readStored();
  if (stored) {
    migrate(stored.db);
    pruneMarkets(stored.db, Date.now());
    install(stored);
    return { restored: true };
  }
  install(freshSeed());
  writeAll();
  return { restored: false };
}

/** Deletes every stored key under the prefix and installs a fresh seed. */
export async function resetDb(): Promise<void> {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  dbDirty = false;
  dirtyLogs.clear();
  await writing;
  storageOk = true;
  try {
    const all = await keys();
    const mine = all.filter((k) => typeof k === "string" && k.startsWith(`${PREFIX}:`));
    if (mine.length) await delMany(mine);
  } catch (err) {
    console.warn("[mock] could not clear stored demo data", err);
    storageOk = false;
  }
  install(freshSeed());
  writeAll();
}
