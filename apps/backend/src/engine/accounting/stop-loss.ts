/**
 * Stop-loss predicate, exact in integers:
 * - percent X: `total_pnl × 100 ≤ −X × peak_capital` (X has at most 4 decimals, so X / 100 is a whole number of micros);
 * - usd V: `total_pnl ≤ −V`.
 * Same comparison as `isStopLossBreached` of `@astra/shared`, on bigint micros instead of `Dec` strings; the rule is
 * parsed once per settings change (`parseStopLoss`), the check runs on every equity update.
 */
import { ONE, fromDec, percentToRatio, type BotRisk } from "@astra/shared";

export type StopLossSetting = BotRisk["stopLoss"];

export type StopLossRule =
  /** `pct` = X as a ratio in micros (`"12.3456"`% → `123_456n`). */
  | { type: "percent"; pct: bigint }
  /** `usd` = V in micros. */
  | { type: "usd"; usd: bigint };

/** `null` / absent setting → no stop-loss. Throws `DecimalError` on a malformed value (the API schema prevents it). */
export function parseStopLoss(sl: StopLossSetting | null | undefined): StopLossRule | null {
  if (sl === null || sl === undefined) return null;
  return sl.type === "percent"
    ? { type: "percent", pct: percentToRatio(sl.value) }
    : { type: "usd", usd: fromDec(sl.value) };
}

/** Whether the stop-loss condition holds (`null` rule → never). */
export function isStopLossHit(rule: StopLossRule | null, totalPnl: bigint, peakCapital: bigint): boolean {
  if (rule === null) return false;
  if (rule.type === "usd") return totalPnl <= -rule.usd;
  // pct = X/100 in micros: total_pnl × 1e6 ≤ −pct × peak ⇔ total_pnl × 100 ≤ −X × peak.
  return totalPnl * ONE <= -rule.pct * peakCapital;
}
