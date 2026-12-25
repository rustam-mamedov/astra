/**
 * Budget ledger of a bot: `capital = initial_budget + Σ top_ups − Σ withdrawals`,
 * `peak_capital = max(capital)` over the bot's history. A top up moves cash and capital up (and may raise the
 * peak); a withdraw moves both down and never touches the peak — so `pnl = equity − capital` does not jump and a
 * withdrawal is never a drawdown, while ROI keeps its base.
 */
import type { BotAccounting } from "../model.js";
import { AccountingError } from "./errors.js";

export type LedgerType = "initial" | "top_up" | "withdraw";

export interface LedgerEffect {
  /** `budget_ledger.capital_after_micros`. */
  capitalAfter: bigint;
  /** The top up raised `peak_capital` (the ROI base changes — a marker on the charts). */
  peakRaised: boolean;
}

/** Applies a ledger operation of `amount` (> 0) to cash, capital and peak capital. The caller checks the available cash. */
export function applyLedger(acct: BotAccounting, type: LedgerType, amount: bigint): LedgerEffect {
  if (amount <= 0n) throw new AccountingError(`non-positive ${type} amount ${amount}`);
  const delta = type === "withdraw" ? -amount : amount;
  acct.cash += delta;
  acct.capital += delta;
  const peakRaised = acct.capital > acct.peakCapital;
  if (peakRaised) acct.peakCapital = acct.capital;
  return { capitalAfter: acct.capital, peakRaised };
}
