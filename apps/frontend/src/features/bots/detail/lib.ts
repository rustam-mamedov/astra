import {
  describeSchedule,
  formatDec,
  logMatchesSearch,
  fromDec,
  notional,
  ONE,
  PERIOD_MS,
  ratio,
  roundSize,
  toDec,
  tryParseDec,
  type Bot,
  type BotLog,
  type BotLogsQuery,
  type BotMarker,
  type BotRisk,
  type BudgetLedgerEntry,
  type Dec,
  type EquityPoint,
  type LogCategory,
  type LogLevel,
  type Market,
  type Period,
  type Position,
  type StrategyManifest,
  type StrategyParam,
} from "@astra/shared";
import { endOfDay, format, isToday, startOfDay, subDays } from "date-fns";
import type { ChartMarker } from "@/components/charts/equity-chart";
import { formatMoney } from "@/lib/format";
import { eventMarker } from "@/lib/markers";

/* ---------------------------------------------------------------- balances */

/** Money floored to cents so "Max" never exceeds the limit through rounding. */
export function floorCents(v: Dec): Dec {
  return toDec(roundSize(fromDec(v), 2, "floor"));
}

/** Market value of an open position (`shares × current price`); closed / resolved → 0. */
export function positionValue(p: Position): Dec {
  return p.status === "open" ? toDec(notional(fromDec(p.shares), fromDec(p.currentPrice), "floor")) : "0";
}

/* ---------------------------------------------------------------- equity */

export interface PeriodPnl {
  pnl: Dec;
  /** Fraction. */
  roi: Dec;
}

const pnlOf = (p: EquityPoint) => fromDec(p.equity) - fromDec(p.capital);

/** PnL over a period = pnl_end − pnl_start; ROI over peak capital at the end. */
export function periodPnl(points: EquityPoint[] | undefined, peakCapital: Dec): PeriodPnl | undefined {
  if (!points || points.length < 2) return undefined;
  const pnl = pnlOf(points[points.length - 1]!) - pnlOf(points[0]!);
  return { pnl: toDec(pnl), roi: toDec(ratio(pnl, fromDec(peakCapital))) };
}

export interface DailyPnl {
  day: number;
  pnl: Dec;
  today: boolean;
}

/** Per-day PnL for the last `days` calendar days, from the equity series (pnl_t = equity_t − capital_t). */
export function dailyPnl(points: EquityPoint[] | undefined, pnlToday: Dec, days = 14): DailyPnl[] {
  if (!points || points.length === 0) return [];
  const sorted = points.map((p) => ({ ts: Date.parse(p.ts), pnl: pnlOf(p) })).sort((a, b) => a.ts - b.ts);
  const firstTs = sorted[0]!.ts;
  const now = new Date();
  const out: DailyPnl[] = [];
  let i = 0;
  let prevClose: bigint | undefined;
  // Seed the baseline with the last point before the window.
  const windowStart = startOfDay(subDays(now, days - 1)).getTime();
  while (i < sorted.length && sorted[i]!.ts < windowStart) {
    prevClose = sorted[i]!.pnl;
    i++;
  }
  for (let d = days - 1; d >= 0; d--) {
    const dayStart = startOfDay(subDays(now, d)).getTime();
    const dayEnd = endOfDay(dayStart).getTime();
    if (dayEnd < firstTs) continue;
    let close = prevClose;
    let open = prevClose;
    while (i < sorted.length && sorted[i]!.ts <= dayEnd) {
      if (open === undefined) open = sorted[i]!.pnl;
      close = sorted[i]!.pnl;
      i++;
    }
    const today = isToday(dayStart);
    const pnl = today ? pnlToday : close !== undefined && open !== undefined ? toDec(close - open) : "0";
    out.push({ day: dayStart, pnl, today });
    prevClose = close;
  }
  return out;
}

/* ---------------------------------------------------------------- chart markers */

/**
 * Event markers for the bot equity chart: lifecycle events from the structured markers endpoint
 * plus budget changes from the ledger (with the resulting capital).
 */
export function buildMarkers(
  events: BotMarker[] | undefined,
  ledger: BudgetLedgerEntry[] | undefined,
  period: Period,
): ChartMarker[] {
  const since = period === "all" ? 0 : Date.now() - PERIOD_MS[period];
  const out: ChartMarker[] = [];
  for (const m of events ?? []) {
    if (m.kind === "top_up" || m.kind === "withdraw") continue; // from the ledger below
    const marker = eventMarker(m, "Bot");
    if (marker && marker.ts >= since) out.push(marker);
  }
  for (const e of ledger ?? []) {
    if (e.type === "initial") continue;
    const ts = Date.parse(e.ts);
    if (ts < since) continue;
    out.push({
      id: e.id,
      ts,
      kind: e.type,
      label: e.type === "top_up" ? `Top up ${formatMoney(e.amount)}` : `Withdraw ${formatMoney(e.amount)}`,
      detail: `Capital ${formatMoney(e.capitalAfter)}`,
    });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/* ---------------------------------------------------------------- logs */

export interface LogFilters {
  levels: LogLevel[];
  categories: LogCategory[];
  q: string;
  period: Period;
}

/** Server-side filters of the logs query for the tab's URL filters (unset = no filter). */
export function toLogsQuery(f: LogFilters, all: { levels: readonly LogLevel[]; categories: readonly LogCategory[] }) {
  const q: Omit<BotLogsQuery, "cursor" | "limit"> = {};
  if (f.levels.length < all.levels.length) q.levels = [...f.levels];
  if (f.categories.length < all.categories.length) q.categories = [...f.categories];
  if (f.q.trim()) q.search = f.q.trim();
  if (f.period !== "all") q.period = f.period;
  return q;
}

/**
 * Client-side mirror of the server's logs filter, for live logs pushed into a filtered query
 * (search: message or context, case-insensitive).
 */
export function logMatches(l: BotLog, f: Omit<BotLogsQuery, "cursor" | "limit">): boolean {
  if (f.levels && !f.levels.includes(l.level)) return false;
  if (f.categories && !f.categories.includes(l.category)) return false;
  if (f.period && f.period !== "all" && Date.parse(l.ts) < Date.now() - PERIOD_MS[f.period]) return false;
  return logMatchesSearch(l, f.search);
}

export function sortLogs(logs: BotLog[] | undefined): BotLog[] {
  if (!logs) return [];
  // Most sources are already ordered; only sort when needed.
  let asc = true;
  for (let i = 1; i < logs.length; i++) {
    if (logs[i].ts < logs[i - 1].ts) {
      asc = false;
      break;
    }
  }
  if (asc) return logs;
  return logs.slice().sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
}

export function dayKey(ts: string): string {
  return format(new Date(ts), "yyyy-MM-dd");
}

export function logsToCsvRows(logs: BotLog[]) {
  return logs.map((l) => ({
    ts: l.ts,
    level: l.level,
    category: l.category,
    message: l.message,
    context: l.context ? JSON.stringify(l.context) : "",
  }));
}

/* ---------------------------------------------------------------- misc */

export function fileStamp(): string {
  return format(new Date(), "yyyyMMdd-HHmm");
}

/* ---------------------------------------------------------------- stop-loss bar */

/** Narrowest width of the stop-loss bar, and the width of one character of its labels, in px. */
const BAR_WIDTH = 240n;
const CHAR_WIDTH = 7n;

/** The "$0" label is drawn only where it keeps clear of the labels at both ends of the bar. */
export function zeroLabelFits(zero: bigint, [left, right]: [left: string, right: string]): boolean {
  const room = (label: string) => (BigInt(label.length + 2) * CHAR_WIDTH * ONE) / BAR_WIDTH;
  return zero > room(left) && ONE - zero > room(right);
}

/* ---------------------------------------------------------------- config display */

export const STOP_ACTION_LABELS = { pause: "Pause", stop_close: "Stop & close" } as const;

/** Money of a (possibly still-edited) risk value: raw text when it isn't a valid `Dec` yet. */
function riskMoney(v: string): string {
  const x = tryParseDec(v.trim());
  return x === null ? v.trim() || "—" : formatMoney(x);
}

/** Percent of a risk value, normalized (`"20.0"` → `20`) so that equal limits read the same. */
function riskPercent(v: string): string {
  const x = tryParseDec(v.trim(), 4);
  return x === null ? v.trim() || "—" : formatDec(x, 4);
}

export function formatStopLoss(risk: BotRisk): string {
  const sl = risk.stopLoss;
  if (sl === null) return "Off";
  const base = sl.type === "percent" ? `${riskPercent(sl.value)}% of peak capital` : `${riskMoney(sl.value)} loss`;
  return `${base} → ${STOP_ACTION_LABELS[sl.action]}`;
}

export function formatExposure(risk: BotRisk): string {
  const e = risk.maxExposurePerMarket;
  return e.type === "percent" ? `${riskPercent(e.value)}% of peak capital` : riskMoney(e.value);
}

/** `wrap`: a long value (the schedule) that wraps under its label instead of sharing the line. */
export function riskRows(risk: BotRisk): { key: string; label: string; value: string; wrap?: boolean }[] {
  return [
    { key: "stopLoss", label: "Stop-loss", value: formatStopLoss(risk) },
    { key: "maxOrderUsd", label: "Max order size", value: riskMoney(risk.maxOrderUsd) },
    { key: "maxOpenPositions", label: "Max open positions", value: String(risk.maxOpenPositions) },
    { key: "maxExposurePerMarket", label: "Max exposure / market", value: formatExposure(risk) },
    {
      key: "schedule",
      label: "Trading schedule",
      value: risk.schedule ? describeSchedule(risk.schedule) : "Off",
      wrap: Boolean(risk.schedule),
    },
  ];
}

/**
 * The strategy params this bot has. The API describes only the current version of a strategy, while a bot keeps the
 * version it was created with: a param added later does not exist for it, and the engine would drop its value silently.
 */
export function botParams(strategy: StrategyManifest, bot: Pick<Bot, "strategyVersion" | "params">): StrategyParam[] {
  if (bot.strategyVersion === strategy.version) return strategy.params;
  return strategy.params.filter((p) => p.key in bot.params);
}

/** Title + secondary line for a bot market id: strategy manifest entry first, then live market. */
export function describeMarket(
  id: string,
  strategy: StrategyManifest | undefined,
  markets: Map<string, Market>,
): { title: string; sub?: string } {
  const sm = strategy?.markets.find((m) => m.id === id);
  if (sm) {
    const sub = sm.kind === "series" ? [sm.recurrence, "rolling"].filter(Boolean).join(" · ") : sm.category;
    return { title: sm.title, sub };
  }
  const m = markets.get(id);
  if (m) return { title: m.title, sub: m.category };
  return { title: id };
}
