import { BOT_STATUSES, type Bot, type BotMode, type BotStatus } from "@astra/shared";
import { useMemo } from "react";
import { useSearchParams } from "react-router";

/* URL-backed filters of the bots list. */

export type BotFilterKey = "status" | "strategy" | "account" | "q" | "mode";

export interface BotFilters {
  status: BotStatus | "";
  strategy: string;
  account: string;
  q: string;
  archived: boolean;
  /** All / Live / Paper (`?mode=`); "" is All. */
  mode: BotMode | "";
}

export function useBotListFilters() {
  const [params, setParams] = useSearchParams();
  // Same object while the URL is unchanged, so the filtered rows (and the bulk selection over them) stay memoized.
  const filters = useMemo<BotFilters>(() => {
    const rawStatus = params.get("status") ?? "";
    return {
      status: (BOT_STATUSES as readonly string[]).includes(rawStatus) ? (rawStatus as BotStatus) : "",
      strategy: params.get("strategy") ?? "",
      account: params.get("account") ?? "",
      q: params.get("q") ?? "",
      archived: params.get("archived") === "1",
      mode: parseModeFilter(params.get("mode")),
    };
  }, [params]);

  const set = (key: BotFilterKey | "archived", value: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );

  const clear = () =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const k of ["status", "strategy", "account", "q", "mode"]) next.delete(k);
        return next;
      },
      { replace: true },
    );

  const active = Boolean(filters.status || filters.strategy || filters.account || filters.q.trim() || filters.mode);
  return { filters, set, clear, active };
}

/** `?mode=live|paper`; anything else is All. */
export function parseModeFilter(raw: string | null): BotMode | "" {
  return raw === "live" || raw === "paper" ? raw : "";
}

/** Status order used for the default list order: what needs attention first. */
export const STATUS_RANK: Record<BotStatus, number> = {
  running: 0,
  error: 1,
  paused: 2,
  stopping: 3,
  idle: 4,
  stopped: 5,
};

export function applyBotFilters(bots: Bot[], f: BotFilters, opts: { skip?: BotFilterKey } = {}): Bot[] {
  const q = f.q.trim().toLowerCase();
  return bots.filter((b) => {
    if (b.archived && !f.archived) return false;
    if (opts.skip !== "status" && f.status && b.status !== f.status) return false;
    if (opts.skip !== "strategy" && f.strategy && b.strategyId !== f.strategy) return false;
    if (opts.skip !== "account" && f.account && b.accountId !== f.account) return false;
    if (opts.skip !== "mode" && f.mode && b.mode !== f.mode) return false;
    if (q && !b.name.toLowerCase().includes(q)) return false;
    return true;
  });
}

export function countBy<T>(items: T[], key: (item: T) => string): Map<string, number> {
  const m = new Map<string, number>();
  for (const it of items) m.set(key(it), (m.get(key(it)) ?? 0) + 1);
  return m;
}
