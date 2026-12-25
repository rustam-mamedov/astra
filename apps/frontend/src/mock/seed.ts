import type {
  Account,
  ActivityItem,
  Bot,
  BotLog,
  BotRisk,
  Market,
  Notification,
  Severity,
  StrategyManifest,
} from "@astra/shared";
import { AccountSchema, BotSchema, fromDec, MarketSchema, ONE, StrategyManifestSchema, toDec } from "@astra/shared";
import { activityFromLedger, activityFromLog } from "./activity";
import { accountPositionsValue, applyAccountCash, computeBotMetrics, deriveAccountStatus } from "./metrics";
import { Rng } from "./rng";
import {
  ACCOUNT_SEEDS,
  buildAccount,
  buildPaperAccount,
  PAPER_SEED,
  RESEARCH_MISMATCH,
  RESEARCH_SPARE,
  unattributedPositions,
} from "./seed/accounts";
import { buildBots, buildPaperBots, type BuiltBot, type SeedEnv } from "./seed/bots";
import { seedGroups } from "./seed/groups";
import { IdGen, type SeedCtx } from "./seed/history";
import {
  catalogMarket,
  FAV_MARKETS,
  ITODE_MS,
  MM_MARKETS,
  newWindowMarket,
  SERIES,
  upProbability,
  windowMarketId,
} from "./seed/markets";
import type { DemoScenario } from "./seed/scenario";
import { buildStrategies } from "./seed/strategies";
import type { AssetState, BotData, LogStore, MockDb, SimState, Snapshot } from "./types";
import { MAX_ACTIVITY_PER_BOT, MAX_LOGS_PER_BOT } from "./types";
import { cents, fmtUsd, iso, micro, MIN, ms, QUARTER, SEC } from "./util";

export const DEFAULT_SEED = 20260925;

/** Default risk limits prefilled into the new-bot wizard. */
export const DEFAULT_RISK: BotRisk = {
  stopLoss: { type: "percent", value: "20", action: "stop_close" },
  maxOrderUsd: "25",
  maxOpenPositions: 5,
  maxExposurePerMarket: { type: "percent", value: "30" },
};

/** The browser's IANA timezone (initial `SystemState.timezone`); UTC when unavailable. */
export function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

const byTs =
  <T>(key: (x: T) => string) =>
  (a: T, b: T) =>
    ms(key(a)) - ms(key(b));

/** Sorts logs, caps them and assigns stable ids `${botId}:${n}`. */
export function finalizeLogs(botId: string, logs: BotLog[]): BotLog[] {
  const sorted = logs.map((l, i) => ({ l, i })).sort((a, b) => ms(a.l.ts) - ms(b.l.ts) || a.i - b.i);
  const kept = sorted.slice(-MAX_LOGS_PER_BOT).map((x) => x.l);
  const offset = sorted.length - kept.length;
  kept.forEach((l, i) => {
    l.id = `${botId}:${offset + i}`;
  });
  return kept;
}

function sortBotData(d: BotData): void {
  d.positions.sort(byTs((p) => p.openedAt));
  d.orders.sort(byTs((o) => o.createdAt));
  d.trades.sort(byTs((t) => t.ts));
  d.ledger.sort(byTs((e) => e.ts));
  d.equity.sort(byTs((e) => e.ts));
}

function lastLogTs(logs: BotLog[], match: (l: BotLog) => boolean): number | undefined {
  for (let i = logs.length - 1; i >= 0; i--) if (match(logs[i]!)) return ms(logs[i]!.ts);
  return undefined;
}

function firstLogTs(logs: BotLog[], match: (l: BotLog) => boolean): number | undefined {
  for (const l of logs) if (match(l)) return ms(l.ts);
  return undefined;
}

/**
 * Generates the whole demo world. Pure: depends only on `seed` and `now`.
 */
export function generateSeed(
  seed: number = DEFAULT_SEED,
  now: number = Date.now(),
  scenario: DemoScenario = "healthy",
): Snapshot {
  const incidents = scenario === "incidents";
  const rng = Rng.seeded(seed);
  const ids = new IdGen(rng);
  const markets = new Map<string, Market>();
  const ctx: SeedCtx = { rng, now, ids, markets };
  const curStart = Math.floor(now / QUARTER) * QUARTER;

  /* ---------------- strategies & catalog markets */
  const strategies: StrategyManifest[] = buildStrategies(now);
  for (const c of [...MM_MARKETS, ...FAV_MARKETS]) markets.set(c.id, catalogMarket(c, now));

  /* ---------------- crypto series: assets, current window, recent windows */
  const sim: SimState = {
    assets: {},
    seriesAsset: {},
    windowOpen: {},
    resolveAt: {},
    runningSince: {},
    runtimeBase: {},
    accountErrors: {},
    lastPersistAt: now,
    scheduleSeeded: true,
  };
  for (const s of SERIES) {
    const asset: AssetState = { symbol: s.symbol, price: s.price * (1 + rng.normal() * 0.002), vol: s.vol };
    sim.assets[s.symbol] = asset;
    sim.seriesAsset[s.id] = s.symbol;
    const elapsed = Math.max(1, (now - curStart) / 1000);
    const open = asset.price * Math.exp(-rng.normal() * asset.vol * Math.sqrt(elapsed));
    const m = newWindowMarket(s, curStart, micro(upProbability(asset, open, (curStart + QUARTER - now) / 1000)));
    markets.set(m.id, m);
    sim.windowOpen[m.id] = open;
    // Previous window: still awaiting resolution if it ended < 2 min ago.
    const prevStart = curStart - QUARTER;
    if (now - curStart < 2 * MIN) {
      const prev = newWindowMarket(s, prevStart, rng.chance(0.5) ? 985_000n : 15_000n);
      prev.status = "closed";
      markets.set(prev.id, prev);
      sim.resolveAt[prev.id] = curStart + rng.int(60, 120) * SEC;
    }
  }

  /* ---------------- accounts */
  const accounts: Account[] = ACCOUNT_SEEDS.map((a) => buildAccount(ids, a, now, incidents));
  const accIds = {
    main: accounts[0]!.id,
    research: accounts[1]!.id,
    old: accounts[2]!.id,
    sandbox: accounts[3]!.id,
  };
  ACCOUNT_SEEDS.forEach((a, i) => {
    if (incidents && a.error) sim.accountErrors[accounts[i]!.id] = a.error;
  });

  /* ---------------- bots */
  const env: SeedEnv = {
    ctx,
    now,
    curStart,
    assets: sim.assets,
    resolveAt: sim.resolveAt,
    strategies: new Map(strategies.map((s) => [s.id, s])),
    incidents,
  };
  const built: BuiltBot[] = buildBots(env, accIds);

  // Recent past windows every series shows even if no bot traded them.
  for (const s of SERIES) {
    for (let k = 1; k <= 3; k++) {
      const start = curStart - k * QUARTER;
      const id = windowMarketId(s.symbol, start);
      if (markets.has(id)) continue;
      const m = newWindowMarket(s, start);
      const winner = rng.chance(0.5) ? "Up" : "Down";
      m.status = "resolved";
      m.winningOutcome = winner;
      m.prices = { Up: winner === "Up" ? "1" : "0", Down: winner === "Down" ? "1" : "0" };
      markets.set(id, m);
    }
  }
  // The Braves game has ended; its resolution is still pending (legacy-favorites shows "awaiting resolution").
  sim.resolveAt["mlb-braves-mets"] = now + 40 * MIN;

  /* ---------------- the paper account and its bots (after the live seed, so the live world is unchanged) */
  const paperCreated = now - PAPER_SEED.createdAgo;
  const paperDepositTs = now - PAPER_SEED.depositAgo;
  const paper = buildPaperAccount(
    ids.id("acc"),
    PAPER_SEED.name,
    toDec(PAPER_SEED.initial + PAPER_SEED.deposit),
    paperCreated,
    now,
  );
  paper.deposited = paper.realCash;
  accounts.push(paper);
  const paperLedger: MockDb["paperLedger"] = {
    [paper.id]: [
      { id: ids.id("pld"), kind: "init", amount: toDec(PAPER_SEED.initial), ts: iso(paperCreated) },
      { id: ids.id("pld"), kind: "deposit", amount: toDec(PAPER_SEED.deposit), ts: iso(paperDepositTs) },
    ],
  };
  const paperBots = buildPaperBots(env, paper.id);
  built.push(...paperBots);
  const modeOf = (accountId: string): Bot["mode"] => (accountId === paper.id ? "paper" : "live");

  const bots: Bot[] = [];
  const botData: Record<string, BotData> = {};
  const logs: LogStore = {};
  for (const b of built) {
    const h = b.history;
    const id = h.meta.id;
    sortBotData(h.data);
    botData[id] = h.data;
    logs[id] = finalizeLogs(id, h.logs);
    const metrics = computeBotMetrics(h.data, markets, now);
    const rt = b.status === "idle" ? { base: 0, since: null } : h.runtime();
    const running = b.status === "running";
    if (running && rt.since !== null) sim.runningSince[id] = rt.since;
    sim.runtimeBase[id] = rt.base;
    const lastLog = logs[id]!.length ? ms(logs[id]![logs[id]!.length - 1]!.ts) : b.createdAt;
    bots.push({
      id,
      name: b.name,
      accountId: b.accountId,
      strategyId: b.strategyId,
      strategyVersion: h.meta.strategyVersion,
      mode: modeOf(b.accountId),
      marketIds: b.marketIds,
      params: b.params,
      risk: b.risk,
      status: b.status,
      ...(b.statusReason ? { statusReason: b.statusReason } : {}),
      ...(b.errorMessage ? { errorMessage: b.errorMessage } : {}),
      archived: b.archived,
      metrics,
      createdAt: iso(b.createdAt),
      ...(b.startedAt !== undefined ? { startedAt: iso(b.startedAt) } : {}),
      ...(b.status !== "idle" ? { lastActiveAt: iso(running ? now : lastLog) } : {}),
      runtimeSec: Math.round(rt.base + (running && rt.since !== null ? (now - rt.since) / 1000 : 0)),
    });
  }

  /* ---------------- account balances & statuses */
  const unattributed = unattributedPositions(ids, accIds.main, now, (mid, out) => {
    const p = markets.get(mid)?.prices[out];
    return p === undefined ? ONE / 2n : fromDec(p);
  });
  const db: MockDb = {
    version: 4,
    seededAt: now,
    strategies,
    markets: [...markets.values()],
    accounts,
    bots,
    botData,
    unattributed,
    paperLedger,
    groups: [],
    groupMembers: {},
    notifications: [],
    activity: [],
    system: {
      killSwitch: null,
      defaultRisk: structuredClone(DEFAULT_RISK),
      timezone: browserTimezone(),
      paperEnabled: true,
      takerDelayMs: ITODE_MS,
      takerDelaySource: "config",
    },
    session: null,
    sim,
  };
  const research = accounts[1]!;
  const researchBot = bots.find((b) => b.accountId === research.id)!;
  research.realCash = toDec(
    cents(fromDec(researchBot.metrics.cash) + (incidents ? -RESEARCH_MISMATCH : RESEARCH_SPARE)),
  );
  // Paper: what the bots were not given stays unallocated; their cash (with the P&L) is on top.
  let paperCash = PAPER_SEED.initial + PAPER_SEED.deposit;
  for (const b of bots) {
    if (b.accountId !== paper.id) continue;
    const initial = botData[b.id]!.ledger.find((e) => e.type === "initial");
    paperCash += fromDec(b.metrics.cash) - (initial ? fromDec(initial.amount) : 0n);
  }
  paper.realCash = toDec(paperCash);
  for (const a of accounts) {
    applyAccountCash(db, a, fromDec(a.realCash));
    a.positionsValue = toDec(accountPositionsValue(db, a.id));
    const st = deriveAccountStatus(db, a);
    a.status = st.status;
    if (st.statusMessage) a.statusMessage = st.statusMessage;
    else delete a.statusMessage;
  }

  /* ---------------- activity */
  const byAge = byTs<ActivityItem>((a) => a.ts);
  db.activity = bots
    .flatMap((b) =>
      [...logs[b.id]!.map(activityFromLog), ...botData[b.id]!.ledger.map(activityFromLedger)]
        .filter((item) => item !== null)
        .map((item) => ({ ...item, mode: b.mode }))
        .sort(byAge)
        .slice(-MAX_ACTIVITY_PER_BOT),
    )
    .sort(byAge);

  seedGroups(db, now);

  /* ---------------- notifications */
  db.notifications = buildNotifications(db, logs, ids, now, incidents);
  if (import.meta.env.DEV) assertSeedShapes(db);
  return { db, logs };
}

/** DEV-only: the seeded entities must satisfy the shared contract schemas. */
function assertSeedShapes(db: MockDb): void {
  const check = (what: string, id: string, r: { success: boolean; error?: unknown }) => {
    if (!r.success) console.error(`[mock] seeded ${what} ${id} violates the contract`, r.error);
  };
  for (const a of db.accounts) check("account", a.id, AccountSchema.safeParse(a));
  for (const b of db.bots) check("bot", b.id, BotSchema.safeParse(b));
  for (const m of db.markets) check("market", m.id, MarketSchema.safeParse(m));
  for (const s of db.strategies) check("strategy", s.id, StrategyManifestSchema.safeParse(s));
}

function buildNotifications(db: MockDb, logs: LogStore, ids: IdGen, now: number, incidents: boolean): Notification[] {
  const out: Notification[] = [];
  const add = (
    ts: number | undefined,
    severity: Severity,
    title: string,
    message: string,
    link: string,
    read: boolean,
  ) => {
    if (ts === undefined) return;
    out.push({ id: ids.id("ntf"), ts: iso(ts), severity, title, message, link, read });
  };
  const bot = (name: string) => db.bots.find((b) => b.name === name)!;
  const acc = (name: string) => db.accounts.find((a) => a.name === name)!;

  const xrp = bot("xrp-momo-v1");
  add(
    lastLogTs(logs[xrp.id]!, (l) => l.message.startsWith("Stop-loss triggered")),
    "warning",
    "xrp-momo-v1 stopped by stop-loss",
    `Total PnL ${fmtUsd(xrp.metrics.totalPnl)} reached the −$25.00 limit. Open orders cancelled and positions closed.`,
    `/bots/${xrp.id}`,
    true,
  );

  if (incidents) {
    const legacy = bot("legacy-favorites");
    const errTs = lastLogTs(logs[legacy.id]!, (l) => l.level === "ERROR");
    const old = acc("Old wallet");
    add(
      errTs !== undefined ? errTs - 20 * SEC : undefined,
      "error",
      "Old wallet: credentials rejected",
      "Polymarket rejected the account credentials (401). Update the credentials to reconnect.",
      `/accounts/${old.id}`,
      false,
    );
    add(
      errTs,
      "error",
      "legacy-favorites moved to error",
      "Account credentials rejected by Polymarket (401). 2 open orders could not be cancelled.",
      `/bots/${legacy.id}`,
      false,
    );

    const research = acc("Research");
    const rb = db.bots.find((b) => b.accountId === research.id)!;
    add(
      firstLogTs(logs[rb.id]!, (l) => l.message.startsWith("Order rejected: insufficient account cash")),
      "warning",
      "Research: balance mismatch",
      `Real cash is ${fmtUsd(RESEARCH_MISMATCH)} below the cash allocated to bots. New buy orders are rejected until the balance is restored.`,
      `/accounts/${research.id}`,
      false,
    );

    const sandbox = acc("Sandbox");
    add(
      ms(sandbox.createdAt) + 2 * MIN,
      "warning",
      "Sandbox: approvals required",
      "Trading approvals are not set up for this wallet. Run the approval setup before starting bots.",
      `/accounts/${sandbox.id}`,
      true,
    );
  }

  const fast = bot("btc-momo-fast");
  add(
    lastLogTs(logs[fast.id]!, (l) => l.message.startsWith("Resumed after platform restart")),
    "info",
    "Platform restarted",
    "Running bots were resumed and reconciled with the exchange.",
    `/bots/${fast.id}`,
    true,
  );

  const fav = bot("favorites-sports");
  const topUp = [...db.botData[fav.id]!.ledger].reverse().find((e) => e.type === "top_up");
  if (topUp) {
    add(
      ms(topUp.ts),
      "info",
      "favorites-sports topped up",
      `Budget topped up +${fmtUsd(topUp.amount)} (capital ${fmtUsd(topUp.capitalAfter)}).`,
      `/bots/${fav.id}`,
      true,
    );
  }

  // Latest winning resolution among bots.
  let best: { ts: number; botId: string; marketId: string; amount: string } | null = null;
  for (const b of db.bots) {
    for (const t of db.botData[b.id]!.trades) {
      if (t.kind !== "redeem") continue;
      const ts = ms(t.ts);
      if (!best || ts > best.ts) best = { ts, botId: b.id, marketId: t.marketId, amount: t.amount };
    }
  }
  if (best) {
    const m = db.markets.find((x) => x.id === best.marketId);
    const b = db.bots.find((x) => x.id === best.botId)!;
    add(
      best.ts,
      "info",
      "Market resolved",
      `${m?.title ?? best.marketId}: ${m?.winningOutcome ?? "outcome"} won. ${b.name} redeemed +${fmtUsd(best.amount)}.`,
      `/bots/${b.id}`,
      best.ts < now - 30 * MIN,
    );
  }
  return out.sort(byTs((n) => n.ts));
}
