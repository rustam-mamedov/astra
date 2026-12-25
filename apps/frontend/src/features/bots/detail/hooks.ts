import {
  LOG_CATEGORIES,
  LOG_LEVELS,
  PERIOD_LABELS,
  type ActionAvailability,
  type Bot,
  type LogCategory,
  type LogLevel,
  type Market,
  type Period,
} from "@astra/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import { useSearchParams } from "react-router";
import { startBotSync } from "@/app/realtime-sync";
import { useAccounts, useKillSwitchActive } from "@/hooks/queries";
import { botActionAvailability } from "@/lib/bot-availability";
import type { LogFilters } from "./lib";

/* ---------------------------------------------------------------- tabs */

export const BOT_TABS = ["overview", "positions", "orders", "trades", "budget", "logs", "settings"] as const;
export type BotTab = (typeof BOT_TABS)[number];

export const BOT_TAB_LABELS: Record<BotTab, string> = {
  overview: "Overview",
  positions: "Positions",
  orders: "Orders",
  trades: "Trades",
  budget: "Budget",
  logs: "Logs",
  settings: "Settings",
};

/** `?tab=` — overview by default. Tab switches push history; other params survive. */
export function useBotTab(): [BotTab, (tab: BotTab) => void] {
  const [params, setParams] = useSearchParams();
  const raw = params.get("tab");
  const tab = (BOT_TABS as readonly string[]).includes(raw ?? "") ? (raw as BotTab) : "overview";
  const set = useCallback(
    (t: BotTab) =>
      setParams((prev) => {
        const next = new URLSearchParams(prev);
        if (t === "overview") next.delete("tab");
        else next.set("tab", t);
        return next;
      }),
    [setParams],
  );
  return [tab, set];
}

/** Single URL-backed string param with `{ replace: true }` writes (filters). */
export function useUrlParam(key: string, fallback: string): [string, (v: string) => void] {
  const [params, setParams] = useSearchParams();
  const value = params.get(key) ?? fallback;
  const set = useCallback(
    (v: string) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (v === fallback || v === "") next.delete(key);
          else next.set(key, v);
          return next;
        },
        { replace: true },
      ),
    [setParams, key, fallback],
  );
  return [value, set];
}

/* ---------------------------------------------------------------- actions */

/** Close-position availability depends on the position's market. */
export function useClosePositionAvailability(bot: Bot): (market: Market | undefined) => ActionAvailability {
  const { data: accounts } = useAccounts();
  const killSwitch = useKillSwitchActive();
  return useCallback(
    (market) => botActionAvailability("closePosition", bot, accounts, killSwitch, market),
    [bot, accounts, killSwitch],
  );
}

/* ---------------------------------------------------------------- realtime */

/** Keeps the bot's positions, orders, trades, ledger, equity and logs live while its page is mounted. */
export function useBotRealtime(botId: string) {
  const client = useQueryClient();
  useEffect(() => startBotSync(client, botId), [client, botId]);
}

/* ---------------------------------------------------------------- log filters (URL) */

const DEFAULT_LEVELS: LogLevel[] = ["INFO", "WARN", "ERROR"];

function parseList<T extends string>(raw: string | null, all: readonly T[], fallback: readonly T[]): T[] {
  if (raw === null) return [...fallback];
  if (raw === "") return [];
  const set = new Set(raw.split(","));
  return all.filter((v) => set.has(v));
}

/** Level / category / search / period of the Logs tab, all in the URL. */
export function useLogFilters() {
  const [params, setParams] = useSearchParams();
  const levels = useMemo(() => parseList(params.get("level"), LOG_LEVELS, DEFAULT_LEVELS), [params]);
  const categories = useMemo(() => parseList(params.get("cat"), LOG_CATEGORIES, LOG_CATEGORIES), [params]);
  const q = params.get("q") ?? "";
  const rawPeriod = params.get("lperiod");
  const period: Period = rawPeriod && rawPeriod in PERIOD_LABELS ? (rawPeriod as Period) : "all";

  const patch = useCallback(
    (key: string, value: string | null) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value === null) next.delete(key);
          else next.set(key, value);
          return next;
        },
        { replace: true },
      ),
    [setParams],
  );

  const filters: LogFilters = useMemo(() => ({ levels, categories, q, period }), [levels, categories, q, period]);
  const isDefault =
    sameSet(levels, DEFAULT_LEVELS) && categories.length === LOG_CATEGORIES.length && q === "" && period === "all";

  return {
    filters,
    /** No filter narrower than the default view (DEBUG hidden) is set. */
    isDefault,
    setLevels: (v: LogLevel[]) =>
      patch("level", sameSet(v, DEFAULT_LEVELS) ? null : LOG_LEVELS.filter((l) => v.includes(l)).join(",")),
    setCategories: (v: LogCategory[]) =>
      patch("cat", v.length === LOG_CATEGORIES.length ? null : LOG_CATEGORIES.filter((c) => v.includes(c)).join(",")),
    setQuery: (v: string) => patch("q", v ? v : null),
    setPeriod: (p: Period) => patch("lperiod", p === "all" ? null : p),
    /**
     * Widest view: every level (DEBUG too), every category, no search, all time. One URL update — successive
     * `setSearchParams` calls in a handler each start from the same render's params, so only the last would stick.
     */
    reset: () =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const key of ["q", "lperiod", "cat"]) next.delete(key);
          next.set("level", LOG_LEVELS.join(","));
          return next;
        },
        { replace: true },
      ),
  };
}

function sameSet<T>(a: readonly T[], b: readonly T[]) {
  return a.length === b.length && a.every((x) => b.includes(x));
}
