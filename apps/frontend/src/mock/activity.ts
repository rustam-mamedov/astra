import type { ActivityItem, BotLog, BudgetLedgerEntry } from "@astra/shared";
import { fmtUsd } from "./util";

const ACTIVITY_CATEGORIES = new Set(["SYSTEM", "TRADE", "RISK", "CONFIG", "BALANCE"]);

/** Activity item for a bot log: INFO+ of SYSTEM/TRADE/RISK/CONFIG/BALANCE; ledger logs are covered by the ledger item. */
export function activityFromLog(log: BotLog): ActivityItem | null {
  if (log.level === "DEBUG" || !ACTIVITY_CATEGORIES.has(log.category)) return null;
  if (log.category === "BALANCE" && log.context && "ledgerId" in log.context) return null;
  const kind: ActivityItem["kind"] =
    log.level === "ERROR" ? "error" : (log.category.toLowerCase() as Exclude<ActivityItem["kind"], "ledger" | "error">);
  return { id: `act_${log.id}`, ts: log.ts, botId: log.botId, kind, message: log.message };
}

export function activityFromLedger(e: BudgetLedgerEntry): ActivityItem {
  const message =
    e.type === "initial"
      ? `Initial budget ${fmtUsd(e.amount)} allocated`
      : e.type === "top_up"
        ? `Top up +${fmtUsd(e.amount)} — budget topped up (capital ${fmtUsd(e.capitalAfter)})`
        : `Withdraw ${fmtUsd(e.amount)} to account (capital ${fmtUsd(e.capitalAfter)})`;
  return { id: `act_${e.id}`, ts: e.ts, botId: e.botId, kind: "ledger", message };
}
