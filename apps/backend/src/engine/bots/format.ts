/**
 * Texts of the bot log. The frontend's mock API writes the same wording and number formats, so the UI reads the same
 * with and without a backend. Formatting runs only on the log path, never per market event.
 */
import {
  WEEKDAY_SHORT,
  describeSchedule,
  formatDec,
  fromDec,
  groupThousands,
  isDec,
  localParts,
  priceToCents,
  sameSchedule,
  timezoneCity,
  toDec,
  type BotRisk,
  type TradingSchedule,
} from "@astra/shared";
import { fmtUsd } from "../risk/reasons.js";

export { fmtUsd };

/** `+$1,234.56` / `−$0.10`. */
export function fmtSignedUsd(v: bigint): string {
  const a = v < 0n ? -v : v;
  return `${v >= 0n ? "+" : "−"}$${groupThousands(formatDec(a, 6, { fixed: 2 }))}`;
}

/** `62.5¢`. */
export const fmtCents = (p: bigint): string => `${priceToCents(p, { maxFrac: 1 })}¢`;

/** Shares with at most 2 decimals: `12.5`. */
export const fmtShares = (v: bigint): string => formatDec(v, 6, { maxFrac: 2 });

/** `0x3f…a1`; a non-hex id → its first 8 characters. */
export const shortHash = (h: string): string =>
  h.startsWith("0x") ? `${h.slice(0, 4)}…${h.slice(-2)}` : h.slice(0, 8);

export const lcFirst = (s: string): string => (s.length > 0 ? s[0]!.toLowerCase() + s.slice(1) : s);

/** A param value in a `Params changed` line. */
export const paramText = (v: unknown): string =>
  v === undefined || v === null ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v);

/** `20%` (normalised: `20.0` equals `20`) or `$20.00`. */
export const limitText = (l: { type: "percent" | "usd"; value: string }): string =>
  l.type === "percent" ? `${isDec(l.value) ? toDec(fromDec(l.value)) : l.value}%` : fmtUsd(fromDec(l.value));

/** `k a → b` for every param whose JSON differs. */
export function paramChanges(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[key];
    const b = after[key];
    if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`${key} ${paramText(a)} → ${paramText(b)}`);
  }
  return out;
}

/** `Mon 16:00 (New York)`: an instant in the schedule's own timezone. */
export function scheduleTimeText(t: number, tz: string): string {
  const p = localParts(t, tz);
  const hm = `${String(Math.floor(p.min / 60)).padStart(2, "0")}:${String(p.min % 60).padStart(2, "0")}`;
  return `${WEEKDAY_SHORT[p.day - 1]} ${hm} (${timezoneCity(tz)})`;
}

/** A stored schedule as text; one that no longer parses is shown as such instead of throwing. */
function scheduleText(s: TradingSchedule | null | undefined): string {
  if (!s) return "off";
  try {
    return describeSchedule(s);
  } catch {
    return "invalid";
  }
}

/** One text per changed limit: stop-loss, max order, max open positions, max exposure per market, schedule. */
export function riskChanges(a: BotRisk, b: BotRisk): string[] {
  const out: string[] = [];
  const sl = ({ stopLoss: x }: BotRisk) =>
    x === null ? "off" : `${limitText(x)} (${x.action === "pause" ? "pause" : "stop & close"})`;
  if (sl(a) !== sl(b)) out.push(`stop-loss ${sl(a)} → ${sl(b)}`);
  if (fromDec(a.maxOrderUsd) !== fromDec(b.maxOrderUsd)) {
    out.push(`max order ${fmtUsd(fromDec(a.maxOrderUsd))} → ${fmtUsd(fromDec(b.maxOrderUsd))}`);
  }
  if (a.maxOpenPositions !== b.maxOpenPositions)
    out.push(`max open positions ${a.maxOpenPositions} → ${b.maxOpenPositions}`);
  const ea = limitText(a.maxExposurePerMarket);
  const eb = limitText(b.maxExposurePerMarket);
  if (ea !== eb) out.push(`max exposure per market ${ea} → ${eb}`);
  if (!sameScheduleSafe(a.schedule, b.schedule))
    out.push(`trading schedule ${scheduleText(a.schedule)} → ${scheduleText(b.schedule)}`);
  return out;
}

/** `Placed LIMIT BUY 10 shares Yes @ 62¢ (order 0x3f…a1)`; `Placed MARKET BUY $10.00 Yes, worst price 95¢ (order …)`. */
export function placedText(
  o: { type: string; side: string; size: bigint; amount: bigint | null; outcome: string; price: bigint },
  exchangeId: string,
): string {
  const qty = o.amount !== null ? fmtUsd(o.amount) : `${fmtShares(o.size)} shares`;
  const at = o.type === "MARKET" ? `, worst price ${fmtCents(o.price)}` : ` @ ${fmtCents(o.price)}`;
  return `Placed ${o.type} ${o.side} ${qty} ${o.outcome}${at} (order ${shortHash(exchangeId)})`;
}

/** `Filled 10 shares Yes @ 62¢, fee $0.07` / `Sold … (realized +$1.20)`. */
export function tradeText(
  side: string,
  shares: bigint,
  outcome: string,
  price: bigint,
  fee: bigint,
  realized: bigint | null,
): string {
  const tail = side === "SELL" && realized !== null ? ` (realized ${fmtSignedUsd(realized)})` : "";
  return `${side === "BUY" ? "Filled" : "Sold"} ${fmtShares(shares)} shares ${outcome} @ ${fmtCents(price)}, fee ${fmtUsd(fee)}${tail}`;
}

function sameScheduleSafe(a: TradingSchedule | null | undefined, b: TradingSchedule | null | undefined): boolean {
  try {
    return sameSchedule(a, b);
  } catch {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  }
}
