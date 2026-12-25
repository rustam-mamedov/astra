import { ONE, fromDec, mulDiv, percentToRatio, toDec, type Dec } from "./decimal.js";
import type { Account, Bot, Market } from "./entities.js";
import { ACCOUNT_STATUS_LABELS, TRADABLE_ACCOUNT_STATUSES, type BotStatus } from "./enums.js";

export const BOT_ACTIONS = [
  "start",
  "pause",
  "resume",
  "stop",
  "edit",
  "rename",
  "budget",
  "closePosition",
  "cancelOrder",
  "clone",
  "archive",
  "unarchive",
] as const;
export type BotAction = (typeof BOT_ACTIONS)[number];

type MatrixState = BotStatus | "archived";

/** In which bot states each action is allowed: the only copy, shared by the engine and the UI. */
export const ACTION_MATRIX: Record<BotAction, MatrixState[]> = {
  start: ["idle", "stopped"],
  pause: ["running"],
  resume: ["paused", "error"],
  stop: ["running", "paused", "error"],
  edit: ["idle", "paused", "stopped", "error"],
  rename: ["idle", "running", "paused", "stopping", "stopped", "error", "archived"],
  budget: ["idle", "paused", "stopped", "error"],
  closePosition: ["running", "paused", "stopped", "error"],
  cancelOrder: ["running", "error"],
  clone: ["idle", "running", "paused", "stopping", "stopped", "error", "archived"],
  archive: ["idle", "stopped"],
  unarchive: ["archived"],
};

/** Actions that talk to the exchange and need a tradable account. */
const EXCHANGE_ACTIONS: BotAction[] = ["start", "resume", "stop", "closePosition", "cancelOrder"];

const MATRIX_TOOLTIPS: Partial<Record<BotAction, string>> = {
  start: "Only idle or stopped bots can be started",
  pause: "Only running bots can be paused",
  resume: "Only paused or errored bots can be resumed",
  stop: "Only running, paused or errored bots can be stopped",
  edit: "Pause the bot to edit settings",
  budget: "Pause the bot to top up or withdraw",
  closePosition: "Not available in the current bot status",
  cancelOrder: "Orders can be cancelled only while the bot is running or in error",
  archive: "Only idle or stopped bots without open positions can be archived",
  unarchive: "Only archived bots can be unarchived",
};

export interface ActionContext {
  bot: Bot;
  account: Account | undefined;
  /** Open positions count of the bot. */
  openPositions: number;
  /** Stop-loss condition holds right now. */
  stopLossBreached: boolean;
  /** For closePosition: the position's market. */
  market?: Market;
}

export interface ActionAvailability {
  enabled: boolean;
  reason?: string;
  /** Start/Resume while the kill switch is active need an extra confirmation. */
  needsKillSwitchConfirm?: boolean;
}

/**
 * Exact stop-loss check, in integers, no epsilons:
 * - percent X: `total_pnl × 100 ≤ −X × peak_capital`;
 * - usd V: `total_pnl ≤ −V`;
 * - no stop-loss: never.
 */
export function isStopLossBreached(bot: Pick<Bot, "metrics" | "risk">): boolean {
  const totalPnl = fromDec(bot.metrics.totalPnl);
  const sl = bot.risk.stopLoss;
  if (sl === null) return false;
  if (sl.type === "percent") {
    // percentToRatio("20") = 0.2 in micro-units, so both sides are in micro × micro.
    return totalPnl * ONE <= -percentToRatio(sl.value) * fromDec(bot.metrics.peakCapital);
  }
  return totalPnl <= -fromDec(sl.value);
}

/**
 * PnL level (≤ 0) at which the stop-loss fires; percent limits round toward zero (display only). `null`: the bot has
 * no stop-loss.
 */
export function stopLossThreshold(bot: Pick<Bot, "metrics" | "risk">): Dec | null {
  const sl = bot.risk.stopLoss;
  if (sl === null) return null;
  if (sl.type === "percent") {
    return toDec(-mulDiv(percentToRatio(sl.value), fromDec(bot.metrics.peakCapital), ONE, "floor"));
  }
  return toDec(-fromDec(sl.value));
}

/** Checks the matrix, then the extra conditions in their fixed order. */
export function getActionAvailability(
  action: BotAction,
  ctx: ActionContext,
  killSwitchActive = false,
): ActionAvailability {
  const { bot, account } = ctx;
  const state: MatrixState = bot.archived ? "archived" : bot.status;
  if (!ACTION_MATRIX[action].includes(state)) {
    return { enabled: false, reason: bot.archived ? "Bot is archived" : MATRIX_TOOLTIPS[action] };
  }
  if (action === "unarchive" && (!account || account.deleted)) {
    return { enabled: false, reason: "Account deleted" };
  }
  // 1. account state
  if (EXCHANGE_ACTIONS.includes(action)) {
    if (!account || account.deleted) return { enabled: false, reason: "Account deleted" };
    if (!TRADABLE_ACCOUNT_STATUSES.includes(account.status)) {
      return { enabled: false, reason: `Account is in ${ACCOUNT_STATUS_LABELS[account.status]} state` };
    }
  }
  // 2. market closed
  if (action === "closePosition" && ctx.market && ctx.market.status !== "open") {
    return { enabled: false, reason: "Market closed — awaiting resolution" };
  }
  if (action === "start" || action === "resume") {
    // 3. funds
    if (fromDec(bot.metrics.cash) <= 0n && ctx.openPositions === 0) {
      return { enabled: false, reason: "Top up budget first" };
    }
    // 4. stop-loss
    if (ctx.stopLossBreached) {
      return { enabled: false, reason: "Stop-loss limit breached — raise or turn off the limit in Settings" };
    }
    // 5. kill switch
    if (killSwitchActive) return { enabled: true, needsKillSwitchConfirm: true };
  }
  if (action === "archive" && ctx.openPositions > 0) {
    return { enabled: false, reason: "Close or resolve open positions before archiving" };
  }
  if (action === "archive" && fromDec(bot.metrics.pendingRedemption) > 0n) {
    return { enabled: false, reason: "Waiting for redemption of resolved positions" };
  }
  return { enabled: true };
}
