import {
  fromDec,
  ratio,
  sumDec,
  toDec,
  type Account,
  type ActivityItem,
  type AggregatedEquityPoint,
  type Bot,
  type BotStatus,
  type Dec,
} from "@astra/shared";
import type { Tone } from "@/components/status";

/* Pure derivations for the Overview page. Everything here is computed from query data on render. */

export interface PortfolioSummary {
  bots: Bot[];
  accounts: Account[];
  equity: Dec;
  capital: Dec;
  /** Σ peak capital of live bots — ROI base for aggregated PnL. */
  peakCapital: Dec;
  pnlToday: Dec;
  pnlAll: Dec;
  realCash: Dec;
  allocated: Dec;
  /** Σ server-computed `account.unallocated`. */
  unallocated: Dec;
  byStatus: Record<BotStatus, number>;
}

export function summarize(allBots: Bot[], allAccounts: Account[]): PortfolioSummary {
  const bots = allBots.filter((b) => !b.archived);
  const accounts = allAccounts.filter((a) => !a.deleted);
  const byStatus: Record<BotStatus, number> = { idle: 0, running: 0, paused: 0, stopping: 0, stopped: 0, error: 0 };
  for (const b of bots) byStatus[b.status] += 1;
  const total = (pick: (m: Bot["metrics"]) => Dec) => sumDec(bots.map((b) => pick(b.metrics)));
  return {
    bots,
    accounts,
    equity: total((m) => m.equity),
    capital: total((m) => m.capital),
    peakCapital: total((m) => m.peakCapital),
    pnlToday: total((m) => m.pnlToday),
    pnlAll: total((m) => m.totalPnl),
    realCash: sumDec(accounts.map((a) => a.realCash)),
    allocated: total((m) => m.cash),
    unallocated: sumDec(accounts.map((a) => a.unallocated)),
    byStatus,
  };
}

export interface AccountAllocation {
  allocated: Dec;
  bots: number;
  active: number;
}

/** Allocated cash per account: cash of its non-archived bots. */
export function allocatedByAccount(bots: Bot[]): Map<string, AccountAllocation> {
  const out = new Map<string, { cash: Dec[]; bots: number; active: number }>();
  for (const b of bots) {
    if (b.archived) continue;
    const cur = out.get(b.accountId) ?? { cash: [], bots: 0, active: 0 };
    cur.cash.push(b.metrics.cash);
    cur.bots += 1;
    if (isActive(b.status)) cur.active += 1;
    out.set(b.accountId, cur);
  }
  return new Map([...out].map(([id, x]) => [id, { allocated: sumDec(x.cash), bots: x.bots, active: x.active }]));
}

export function isActive(status: BotStatus) {
  return status === "running" || status === "paused" || status === "stopping" || status === "error";
}

/** PnL over the period = pnl_end − pnl_start; top-ups and withdrawals cancel out. */
export function periodPnl(points: AggregatedEquityPoint[] | undefined): Dec | undefined {
  if (!points || points.length < 2) return undefined;
  const pnl = (p: AggregatedEquityPoint) => fromDec(p.equity) - fromDec(p.capital);
  return toDec(pnl(points[points.length - 1]!) - pnl(points[0]!));
}

/** ROI fraction over `base` (0 when there is no base). */
export function safeRoi(pnl: Dec, base: Dec): Dec {
  const b = fromDec(base);
  return b > 0n ? toDec(ratio(fromDec(pnl), b)) : "0";
}

/* ---------------------------------------------------------------- attention */

export interface AttentionItem {
  id: string;
  tone: Tone;
  name: string;
  what: string;
  /** Route to the entity; absent for the kill switch (scrolls to its banner). */
  to?: string;
  /** Set for a bot's alert (the strip is global, the group view labels alerts of other groups). */
  botId?: string;
  /** "Experiments" / "No group": the bot is outside the group in view. */
  group?: string;
}

const ACCOUNT_ATTENTION: Partial<Record<Account["status"], { tone: Tone; what: string }>> = {
  error: { tone: "loss", what: "error" },
  approvals_required: { tone: "warn", what: "approvals required" },
  balance_mismatch: { tone: "warn", what: "balance mismatch" },
};

/** Alerts: errors, stop-loss, account problems, kill switch, positions awaiting resolution. */
export function attentionItems(bots: Bot[], accounts: Account[], killSwitchActive: boolean): AttentionItem[] {
  const items: AttentionItem[] = [];
  if (killSwitchActive) items.push({ id: "kill-switch", tone: "loss", name: "Kill switch", what: "active" });
  for (const b of bots) {
    if (b.status === "error")
      items.push({ id: `err-${b.id}`, tone: "loss", name: b.name, what: "error", to: `/bots/${b.id}`, botId: b.id });
  }
  for (const b of bots) {
    if ((b.status === "paused" || b.status === "stopped") && b.statusReason === "stop_loss") {
      items.push({ id: `sl-${b.id}`, tone: "risk", name: b.name, what: "stop-loss", to: `/bots/${b.id}`, botId: b.id });
    }
  }
  for (const a of accounts) {
    const hit = ACCOUNT_ATTENTION[a.status];
    if (hit) items.push({ id: `acc-${a.id}`, tone: hit.tone, name: a.name, what: hit.what, to: `/accounts/${a.id}` });
  }
  for (const b of bots) {
    if (b.metrics.awaitingResolution > 0) {
      items.push({
        id: `res-${b.id}`,
        tone: "info",
        name: b.name,
        what: `${b.metrics.awaitingResolution} awaiting resolution`,
        to: `/bots/${b.id}?tab=positions`,
        botId: b.id,
      });
    }
  }
  return items;
}

/* ---------------------------------------------------------------- activity tones */

export const ACTIVITY_STYLE: Record<ActivityItem["kind"], { glyph: string; className: string; label: string }> = {
  trade: { glyph: "T", className: "bg-gain-tint text-gain", label: "Trade" },
  risk: { glyph: "!", className: "bg-risk-tint text-risk", label: "Risk" },
  error: { glyph: "!", className: "bg-loss-tint text-loss-text", label: "Error" },
  balance: { glyph: "$", className: "bg-info-tint text-info", label: "Balance" },
  ledger: { glyph: "$", className: "bg-info-tint text-info", label: "Budget" },
  config: { glyph: "C", className: "bg-config-tint text-config", label: "Config" },
  system: { glyph: "S", className: "bg-neutral-tint text-text-2", label: "System" },
};

/** Reduce a long series to at most `max` points for word-sized sparklines. */
export function downsample<T>(values: T[], max = 48): T[] {
  if (values.length <= max) return values;
  const step = (values.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => values[Math.round(i * step)]!);
}
