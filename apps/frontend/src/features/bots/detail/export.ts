import type { Bot, BotExportKind, BotExportQuery, BotLog, Trade } from "@astra/shared";
import { useState } from "react";
import { toast } from "sonner";
import { api } from "@/api";
import { apiMode } from "@/app/config";
import { errorMessage } from "@/hooks/mutations";
import { downloadUrl, exportCsv, exportJson, fetchAllPages } from "@/lib/export";
import { fileStamp, logsToCsvRows, sortLogs } from "./lib";

/**
 * Where exports are produced. `http`: the backend streams the file (`api.bots.exportUrl`);
 * `mock`: the in-browser backend has no files to serve, so every page is fetched and the file is built here.
 * Follows the app-wide `apiMode` switch (`@/app/config`).
 */
const SERVER_EXPORT = apiMode === "http";

export interface ExportContext {
  /** Market title for the trades CSV (mock mode); defaults to the id. */
  marketTitle?: (marketId: string) => string;
}

// Exports carry the bot mode so paper rows never pass for live ones.
function tradesToCsvRows(bot: Bot, trades: Trade[], ctx: ExportContext) {
  return trades.map((t) => ({
    time: t.ts,
    mode: bot.mode,
    market: ctx.marketTitle?.(t.marketId) ?? t.marketId,
    marketId: t.marketId,
    outcome: t.outcome,
    kind: t.kind,
    side: t.side ?? "",
    price: t.price,
    shares: t.shares,
    amount: t.amount,
    fee: t.fee,
    realizedPnl: t.realizedPnl ?? "",
    orderId: t.orderId ?? "",
  }));
}

/** Exports every row of the bot's trades / logs that matches `q` — not just the loaded pages. */
export async function exportBotData(
  bot: Bot,
  kind: BotExportKind,
  q: BotExportQuery,
  ctx: ExportContext = {},
): Promise<void> {
  if (SERVER_EXPORT) {
    downloadUrl(api.bots.exportUrl(bot.id, kind, q));
    return;
  }
  const stamp = fileStamp();
  switch (kind) {
    case "trades.csv": {
      const trades = await fetchAllPages((p) => api.bots.trades(bot.id, { period: q.period, kind: q.tradeKind, ...p }));
      exportCsv(`${bot.name}-trades-${stamp}.csv`, tradesToCsvRows(bot, trades, ctx));
      return;
    }
    case "logs.json":
    case "logs.csv": {
      const logs: BotLog[] = sortLogs(await fetchAllPages((p) => api.bots.logs(bot.id, { ...q, ...p })));
      if (kind === "logs.json") exportJson(`${bot.name}-logs-${stamp}.json`, logs);
      else exportCsv(`${bot.name}-logs-${stamp}.csv`, logsToCsvRows(logs));
      return;
    }
  }
}

/** `exportBotData` with a pending flag (disables the trigger) and an error toast. */
export function useBotExport(bot: Bot, ctx: ExportContext = {}) {
  const [pending, setPending] = useState(false);
  const run = (kind: BotExportKind, q: BotExportQuery = {}) => {
    if (pending) return;
    setPending(true);
    exportBotData(bot, kind, q, ctx)
      .catch((err: unknown) => toast.error(`Export failed: ${errorMessage(err)}`))
      .finally(() => setPending(false));
  };
  return { run, pending };
}
