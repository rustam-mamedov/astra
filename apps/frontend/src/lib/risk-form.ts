import { BotRiskSchema, ONE, TradingScheduleSchema, tryParseDec, type BotRisk, type StopLoss } from "@astra/shared";
import { z } from "zod";

/** Form-specific wording of the risk-limit errors (the three risk forms phrase them differently). */
export interface RiskFormMessages {
  /** Empty stop-loss value. */
  stopLoss: string;
  /** Empty max order size. */
  maxOrder: string;
  /** Empty max open positions. */
  count: string;
  /** Empty exposure limit. */
  exposure: string;
  /** Stop-loss / exposure value ≤ 0. */
  positive: string;
  /** Max order size ≤ 0. */
  positiveUsd: string;
  wholeNumber: string;
  /**
   * Percent above 100, when a form words it differently from the contract's own rule ("Max 100%",
   * `BotRiskSchema`). Omitted = the shared rule reports it.
   */
  max100?: string;
  /** Optional cap on max open positions: `[limit, message]`. */
  maxPositions?: [number, string];
}

const HUNDRED = 100n * ONE;

const decField = (empty: string, positive: string) =>
  z
    .string({ error: empty })
    .trim()
    .min(1, empty)
    // Unparsable text is reported by BotRiskSchema below.
    .refine((v) => (tryParseDec(v) ?? 1n) > 0n, positive);

/**
 * Risk limits edited as raw strings: friendly "required / positive" checks (and a custom-worded
 * "≤ 100%" if given) first, then the contract's `BotRiskSchema` (decimals, percent precision, ≤ 100%).
 * Output is a valid `BotRisk`; the defaults form never sets `schedule` (defaults carry none).
 */
export function riskFormSchema(m: RiskFormMessages): z.ZodType<BotRisk, BotRisk> {
  let count = z.number({ error: m.count }).int(m.wholeNumber).min(1, "At least 1");
  if (m.maxPositions) count = count.max(m.maxPositions[0], m.maxPositions[1]);
  const max100 = m.max100;
  const base = z.object({
    // `null` = no stop-loss.
    stopLoss: z
      .object({
        type: z.enum(["percent", "usd"]),
        value: decField(m.stopLoss, m.positive),
        action: z.enum(["pause", "stop_close"]),
      })
      .nullable(),
    maxOrderUsd: decField(m.maxOrder, m.positiveUsd),
    maxOpenPositions: count,
    maxExposurePerMarket: z.object({
      type: z.enum(["percent", "usd"]),
      value: decField(m.exposure, m.positive),
    }),
    // Kept through the form (`null` = turned off, absent = none / keep the saved one).
    schedule: TradingScheduleSchema.nullable().optional(),
  });
  if (max100 === undefined) return base.pipe(BotRiskSchema);
  return base
    .superRefine((v, ctx) => {
      const over = (x: { type: string; value: string }) =>
        x.type === "percent" && (tryParseDec(x.value) ?? 0n) > HUNDRED;
      if (v.stopLoss && over(v.stopLoss))
        ctx.addIssue({ code: "custom", path: ["stopLoss", "value"], message: max100 });
      if (over(v.maxExposurePerMarket)) {
        ctx.addIssue({ code: "custom", path: ["maxExposurePerMarket", "value"], message: max100 });
      }
    })
    .pipe(BotRiskSchema);
}

/**
 * Whether a stop-loss value can be evaluated (`isStopLossBreached` / `stopLossThreshold` throw otherwise). No
 * stop-loss evaluates fine.
 */
export function validStopLoss(sl: StopLoss | null): boolean {
  if (sl === null) return true;
  const v = tryParseDec(sl.value.trim(), sl.type === "percent" ? 4 : 6);
  return v !== null && v > 0n;
}

/** The limit a stop-loss switched back on starts from when the form has no earlier one to restore. */
export const DEFAULT_STOP_LOSS: StopLoss = { type: "percent", value: "20", action: "stop_close" };
