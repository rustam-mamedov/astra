import type { ActionNotAllowedDetails, ConnectionState, Market } from "@astra/shared";
import { ApiError } from "@astra/shared";
import { mockRealtime } from "@/realtime/mock";
import { db, flushNow, market, resetDb } from "./db";
import { reconcileOnLoad, resetEngineMemory, startEngine, stopEngine, winnerByPrice } from "./engine";
import { ensureMockReady } from "./index";
import {
  failAccountOp,
  findAccount,
  findBot,
  flushTouched,
  publishSystem,
  resetPublishState,
  resolveMarket as resolveMarketOp,
  restoreAccountOp,
  settlePendingStops,
  triggerStopLossOn,
} from "./ops";
import { ms } from "./util";

function invalidState(message: string): ApiError {
  return new ApiError("ACTION_NOT_ALLOWED", message, { reason: message } satisfies ActionNotAllowedDetails);
}

/*
 * Developer tools (demo mode only). These bypass "Fail next action" — they are the tools that
 * create failure scenarios.
 */

/** Switches the realtime connection state (Live / Reconnecting… / Offline). */
export async function setConnection(state: ConnectionState): Promise<void> {
  await ensureMockReady();
  mockRealtime.setConnection(state);
}

/**
 * Flips the engine's paper venue (`PAPER_ENABLED`). Running paper bots keep their status here —
 * the engine refuses new paper orders; the UI shows "Paper trading is turned off".
 */
export async function setPaperEnabled(on: boolean): Promise<void> {
  await ensureMockReady();
  db().system.paperEnabled = on;
  publishSystem();
  await flushNow();
}

/** Drops the bot's equity below its stop-loss threshold and runs the configured action. */
export async function triggerStopLoss(botId: string): Promise<void> {
  await ensureMockReady();
  const bot = findBot(botId);
  if (!bot) throw new ApiError("NOT_FOUND", "Bot not found");
  if (bot.archived || (bot.status !== "running" && bot.status !== "paused")) {
    throw invalidState("Only running or paused bots can trigger a stop-loss");
  }
  triggerStopLossOn(bot);
  flushTouched();
  await flushNow();
}

/** Resolves a market now. Without `outcome` the current favorite wins (a price tie cancels the market). */
export async function resolveMarket(marketId: string, outcome?: string): Promise<void> {
  await ensureMockReady();
  const m = market(marketId);
  if (!m) throw new ApiError("NOT_FOUND", "Market not found");
  if (m.status !== "open" && m.status !== "closed") throw invalidState("Market is already resolved");
  if (outcome !== undefined && !m.outcomes.includes(outcome)) {
    throw new ApiError("VALIDATION", `Unknown outcome “${outcome}”`);
  }
  const winner = outcome ?? winnerByPrice(m);
  resolveMarketOp(m, winner, { notify: true, early: true });
  flushTouched();
  await flushNow();
}

/** Moves an account to Error; its running bots go to error too. */
export async function failAccount(accountId: string): Promise<void> {
  await ensureMockReady();
  const a = findAccount(accountId);
  if (!a || a.deleted) throw new ApiError("NOT_FOUND", "Account not found");
  if (a.status === "error") throw invalidState(`${a.name} is already in Error`);
  failAccountOp(a);
  flushTouched();
  await flushNow();
}

/** Reconnects an account that is in Error (bots in error stay there until resumed). */
export async function restoreAccount(accountId: string): Promise<void> {
  await ensureMockReady();
  const a = findAccount(accountId);
  if (!a || a.deleted) throw new ApiError("NOT_FOUND", "Account not found");
  if (a.status !== "error") throw invalidState("Only accounts in Error can be restored");
  restoreAccountOp(a);
  flushTouched();
  await flushNow();
}

/** Deletes the stored snapshot and regenerates the demo world from the fixed seed. */
export async function resetDemoData(): Promise<void> {
  await ensureMockReady();
  stopEngine();
  settlePendingStops(false);
  resetPublishState();
  resetEngineMemory();
  mockRealtime.clearQueues();
  await resetDb();
  reconcileOnLoad(false);
  startEngine();
  publishSystem();
}

/** Markets the "Resolve market" tool can act on (open or closed), soonest first. */
export async function listMarketsForDevtools(): Promise<Market[]> {
  await ensureMockReady();
  return structuredClone(
    db()
      .markets.filter((m) => m.status === "open" || m.status === "closed")
      .sort((a, b) => ms(a.endDate) - ms(b.endDate)),
  );
}
