import type { BotLog, BotMode, Trade } from "@astra/shared";

/** CSV cell (RFC 4180). Free text that starts like a formula is prefixed with `'` (CSV injection). */
export function csvCell(v: unknown, text = false): string {
  if (v === undefined || v === null) return "";
  let s = typeof v === "string" ? v : JSON.stringify(v);
  if (text && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const row = (cells: string[]) => `${cells.join(",")}\r\n`;

// `mode`: of the exported bot, last so the earlier columns keep their positions.
export const TRADE_CSV_HEADER = row([
  "ts",
  "id",
  "kind",
  "side",
  "market_id",
  "outcome",
  "price",
  "shares",
  "amount",
  "fee",
  "realized_pnl",
  "order_id",
  "mode",
]);
export const tradeCsv = (t: Trade, mode: BotMode) =>
  row([
    csvCell(t.ts),
    csvCell(t.id),
    csvCell(t.kind),
    csvCell(t.side),
    csvCell(t.marketId, true),
    csvCell(t.outcome, true),
    csvCell(t.price),
    csvCell(t.shares),
    csvCell(t.amount),
    csvCell(t.fee),
    csvCell(t.realizedPnl),
    csvCell(t.orderId),
    csvCell(mode),
  ]);

export const LOG_CSV_HEADER = row(["ts", "id", "level", "category", "event", "message", "context", "mode"]);
export const logCsv = (l: BotLog, mode: BotMode) =>
  row([
    csvCell(l.ts),
    csvCell(l.id),
    csvCell(l.level),
    csvCell(l.category),
    csvCell(l.event),
    csvCell(l.message, true),
    csvCell(l.context ? JSON.stringify(l.context) : undefined, true),
    csvCell(mode),
  ]);

/** `Content-Disposition` filename: ASCII-safe bot name + kind + date. */
export function exportFilename(botName: string, kind: string, now = new Date()): string {
  const safe =
    botName
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || "bot";
  const [base, ext] = kind.split(".") as [string, string];
  return `${safe}-${base}-${now.toISOString().slice(0, 10)}.${ext}`;
}
