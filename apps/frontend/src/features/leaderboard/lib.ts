import {
  ACTIVE_BOT_STATUSES,
  cmpDec,
  divRound,
  formatParamValue,
  fromDec,
  isNegativeDec,
  negDec,
  ratio,
  sumDec,
  toDec,
  type Bot,
  type Dec,
  type Period,
  type PeriodMetrics,
  type RoiPoint,
  type StrategyManifest,
  type StrategyParam,
} from "@astra/shared";
import { useMemo } from "react";
import { useSearchParams } from "react-router";
import { MAX_SERIES, SERIES_COLORS } from "@/components/charts/palette";

/** Leaderboard and Compare share the default period so a `period` param round-trips cleanly. */
export const DEFAULT_PERIOD: Period = "all";

/* ---------------------------------------------------------------- selection slots
 * `ids` in the URL is a list of colour slots: `a,,c`. A bot's colour is SERIES_COLORS[slot], so
 * removing one bot from a comparison never repaints the others (colour follows the entity).
 * Empty slots are refilled first; trailing empties are trimmed.
 */
export type Slots = (string | null)[];

export function parseSlots(raw: string | null): Slots {
  if (!raw) return [];
  const seen = new Set<string>();
  const slots = raw.split(",").map((s) => {
    const id = s.trim();
    if (!id || seen.has(id)) return null;
    seen.add(id);
    return id;
  });
  return trim(slots);
}

export function serializeSlots(slots: Slots): string {
  return trim(slots)
    .map((s) => s ?? "")
    .join(",");
}

function trim(slots: Slots): Slots {
  const out = [...slots];
  while (out.length > 0 && out[out.length - 1] === null) out.pop();
  return out;
}

export function slotIds(slots: Slots): string[] {
  return slots.filter((s): s is string => s !== null);
}

export function addToSlots(slots: Slots, id: string): Slots {
  if (slots.includes(id)) return slots;
  const next = [...slots];
  const free = next.indexOf(null);
  if (free >= 0) next[free] = id;
  else next.push(id);
  return next;
}

export function removeFromSlots(slots: Slots, id: string): Slots {
  return trim(slots.map((s) => (s === id ? null : s)));
}

export function slotColor(slot: number): string {
  return SERIES_COLORS[slot % MAX_SERIES]!;
}

/** Reads/writes the `ids` slot list. Selection changes use `replace` like other URL-held view state. */
export function useSlotsParam(): [Slots, (next: Slots) => void] {
  const [params, setParams] = useSearchParams();
  const raw = params.get("ids");
  const slots = useMemo(() => parseSlots(raw), [raw]);
  const set = (next: Slots) =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        const v = serializeSlots(next);
        if (v) p.set("ids", v);
        else p.delete("ids");
        return p;
      },
      { replace: true },
    );
  return [slots, set];
}

export function compareHref(slots: Slots, period: Period): string {
  const p = new URLSearchParams();
  p.set("ids", serializeSlots(slots));
  if (period !== DEFAULT_PERIOD) p.set("period", period);
  return `/leaderboard/compare?${p.toString().replace(/%2C/g, ",")}`;
}

/* ---------------------------------------------------------------- period metrics */

export interface PeriodValues {
  pnl: Dec;
  /** Fraction. */
  roi: Dec;
  ddUsd: Dec;
  /** Fraction. */
  ddPct: Dec;
}

/** Period PnL / ROI / drawdown for a bot; for `all` the lifetime metrics are the source of truth. */
export function periodValues(bot: Bot, pm: PeriodMetrics | undefined, period: Period): PeriodValues | undefined {
  if (pm) return { pnl: pm.pnl, roi: pm.roi, ddUsd: pm.maxDrawdownUsd, ddPct: pm.maxDrawdownPct };
  if (period === "all") {
    const m = bot.metrics;
    return { pnl: m.totalPnl, roi: m.roi, ddUsd: m.maxDrawdownUsd, ddPct: m.maxDrawdownPct };
  }
  return undefined;
}

/** Evenly thins a series for word-sized sparklines. */
export function thin(points: RoiPoint[] | undefined, max = 32): Dec[] {
  if (!points || points.length === 0) return [];
  if (points.length <= max) return points.map((p) => p.roi);
  const step = (points.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => points[Math.round(i * step)]!.roi);
}

/** Drawdown is stored as a positive magnitude by convention; tolerate either sign. */
export function ddMagnitude(v: Dec): Dec {
  return isNegativeDec(v) ? negDec(v) : v;
}

/* ---------------------------------------------------------------- by strategy */

export interface StrategyStats {
  id: string;
  bots: number;
  active: number;
  capital: Dec;
  /** Undefined while period metrics are unavailable for every bot of the strategy. */
  pnl: Dec | undefined;
  /** Fraction: Σ PnL / Σ peak capital of the bots with period values. */
  roi: Dec | undefined;
  /** Fraction: the average win rate of the bots with closed positions. */
  winRate: Dec | undefined;
  worstDdPct: Dec | undefined;
  worstDdUsd: Dec | undefined;
  best: { bot: Bot; roi: Dec } | undefined;
  /** Bots ranked by period ROI, best first — used for "Compare top". */
  ranked: Bot[];
}

/** By strategy: bots, Σ capital, Σ PnL, weighted ROI (Σ PnL / Σ peak capital), avg win rate, worst drawdown. */
export function strategyStats(bots: Bot[], metrics: PeriodMetrics[] | undefined, period: Period): StrategyStats[] {
  const byId = new Map((metrics ?? []).map((m) => [m.botId, m]));
  const groups = new Map<string, { bot: Bot; pv: PeriodValues | undefined }[]>();
  for (const bot of bots) {
    const list = groups.get(bot.strategyId) ?? [];
    list.push({ bot, pv: periodValues(bot, byId.get(bot.id), period) });
    groups.set(bot.strategyId, list);
  }
  return [...groups.entries()].map(([id, list]) => {
    const withPv = list.filter((x): x is { bot: Bot; pv: PeriodValues } => x.pv !== undefined);
    const pnl = withPv.reduce((s, x) => s + fromDec(x.pv.pnl), 0n);
    const peak = withPv.reduce((s, x) => s + fromDec(x.bot.metrics.peakCapital), 0n);
    const withClosed = list.filter((x) => x.bot.metrics.closedPositionsCount > 0);
    const ranked = [...withPv].sort((a, b) => cmpDec(b.pv.roi, a.pv.roi));
    const worst = withPv.reduce<PeriodValues | undefined>(
      (w, x) => (!w || cmpDec(ddMagnitude(x.pv.ddPct), ddMagnitude(w.ddPct)) > 0 ? x.pv : w),
      undefined,
    );
    return {
      id,
      bots: list.length,
      active: list.filter((x) => ACTIVE_BOT_STATUSES.includes(x.bot.status)).length,
      capital: sumDec(list.map((x) => x.bot.metrics.capital)),
      pnl: withPv.length ? toDec(pnl) : undefined,
      roi: withPv.length && peak > 0n ? toDec(ratio(pnl, peak)) : undefined,
      winRate: withClosed.length
        ? toDec(
            divRound(
              withClosed.reduce((acc, x) => acc + fromDec(x.bot.metrics.winRate), 0n),
              BigInt(withClosed.length),
              "halfEven",
            ),
          )
        : undefined,
      worstDdPct: worst ? ddMagnitude(worst.ddPct) : undefined,
      worstDdUsd: worst ? ddMagnitude(worst.ddUsd) : undefined,
      best: ranked[0] ? { bot: ranked[0].bot, roi: ranked[0].pv.roi } : undefined,
      ranked: ranked.map((x) => x.bot),
    };
  });
}

/** A bot in the comparison with its fixed colour slot. */
export interface CompareEntry {
  slot: number;
  color: string;
  bot: Bot;
  pv: PeriodValues | undefined;
}

/**
 * A strategy param of one bot for the comparison; null when the bot does not have it. A param the bot never set runs on
 * its default, but only the current version's defaults are known: for a bot on another version that is null as well.
 * `fallback` formats a param its own strategy no longer describes.
 */
export function paramText(
  bot: Pick<Bot, "strategyVersion" | "params">,
  strategy: Pick<StrategyManifest, "version" | "params"> | undefined,
  key: string,
  fallback?: StrategyParam,
): string | null {
  const own = strategy?.params.find((p) => p.key === key);
  if (!(key in bot.params))
    return own && bot.strategyVersion === strategy?.version ? formatParamValue(own, own.default) : null;
  const def = own ?? fallback;
  const value = bot.params[key];
  return def ? formatParamValue(def, value) : String(value);
}
