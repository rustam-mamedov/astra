import { z } from "zod";
import {
  DEC_RE,
  Dec,
  PERCENT_RE,
  fitsInt8,
  formatDec,
  groupThousands,
  OUT_OF_RANGE,
  parseDec,
  priceToCents,
} from "./decimal.js";
import { PlatformSchema } from "./enums.js";

export const StrategyMarketSchema = z.object({
  id: z.string(),
  kind: z.enum(["market", "series"]),
  title: z.string(),
  category: z.string(),
  endDate: z.string().optional(),
  outcomes: z.array(z.string()),
  recurrence: z.string().optional(),
  liquidity: Dec.optional(),
  volume24h: Dec.optional(),
});
export type StrategyMarket = z.infer<typeof StrategyMarketSchema>;

export const PARAM_TYPES = ["number", "integer", "percent", "price", "usd", "boolean", "enum", "duration"] as const;
export type StrategyParamType = (typeof PARAM_TYPES)[number];

/** Param types whose values are `Dec` strings. `price` is a 0–1 fraction, `percent` is `"20"` = 20%. */
export const DEC_PARAM_TYPES = ["number", "percent", "price", "usd"] as const;
/** Param types whose values are safe integers. `duration` is in seconds. */
export const INT_PARAM_TYPES = ["integer", "duration"] as const;

const ParamBase = z.object({
  key: z.string(),
  label: z.string(),
  description: z.string().optional(),
  required: z.boolean().optional(),
});

export const DecParamSchema = ParamBase.extend({
  type: z.enum(DEC_PARAM_TYPES),
  default: Dec,
  min: Dec.optional(),
  max: Dec.optional(),
  step: Dec.optional(),
});
export const IntParamSchema = ParamBase.extend({
  type: z.enum(INT_PARAM_TYPES),
  default: z.number().int(),
  min: z.number().int().optional(),
  max: z.number().int().optional(),
  step: z.number().int().optional(),
});
export const BooleanParamSchema = ParamBase.extend({
  type: z.literal("boolean"),
  default: z.boolean(),
});
export const EnumParamSchema = ParamBase.extend({
  type: z.literal("enum"),
  default: z.string(),
  options: z.array(z.object({ value: z.string(), label: z.string() })),
});

export const StrategyParamSchema = z.discriminatedUnion("type", [
  DecParamSchema,
  IntParamSchema,
  BooleanParamSchema,
  EnumParamSchema,
]);
export type StrategyParam = z.infer<typeof StrategyParamSchema>;
export type DecParam = z.infer<typeof DecParamSchema>;
export type IntParam = z.infer<typeof IntParamSchema>;

export const isDecParam = (p: StrategyParam): p is DecParam => (DEC_PARAM_TYPES as readonly string[]).includes(p.type);
export const isIntParam = (p: StrategyParam): p is IntParam => (INT_PARAM_TYPES as readonly string[]).includes(p.type);

/** External data feed a strategy needs (informational for the UI). */
export const FeedRequirementSchema = z.object({
  source: z.enum(["polybolt", "binance"]),
  channel: z.string(),
  symbol: z.string(),
});

export const StrategyManifestSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  platform: PlatformSchema,
  description: z.string(),
  markets: z.array(StrategyMarketSchema),
  marketSelection: z.object({ min: z.number().int(), max: z.number().int() }),
  params: z.array(StrategyParamSchema),
  feeds: z.array(FeedRequirementSchema).optional(),
});
export type StrategyManifest = z.infer<typeof StrategyManifestSchema>;

function decParamSchema(p: DecParam): z.ZodType<string> {
  const re = p.type === "percent" ? PERCENT_RE : DEC_RE;
  const maxDecimals = p.type === "percent" ? 4 : 6;
  return z
    .string({ error: "Enter a number" })
    .trim()
    .min(1, "Enter a number")
    .regex(re, `Enter a number with at most ${maxDecimals} decimals`)
    .superRefine((v, ctx) => {
      if (!re.test(v)) return; // reported by the regex check
      const x = parseDec(v);
      if (!fitsInt8(x)) {
        ctx.addIssue({ code: "custom", message: OUT_OF_RANGE });
        return;
      }
      if (p.min !== undefined && x < parseDec(p.min)) {
        ctx.addIssue({ code: "custom", message: `Min ${formatParamValue(p, p.min)}` });
      }
      if (p.max !== undefined && x > parseDec(p.max)) {
        ctx.addIssue({ code: "custom", message: `Max ${formatParamValue(p, p.max)}` });
      }
      if (p.type === "usd" && p.min === undefined && x <= 0n) {
        ctx.addIssue({ code: "custom", message: "Must be greater than 0" });
      }
      if (p.type === "price" && (x <= 0n || x >= 1_000_000n) && p.min === undefined && p.max === undefined) {
        ctx.addIssue({ code: "custom", message: "Price must be between 0¢ and 100¢" });
      }
    });
}

/**
 * Builds a zod schema for a strategy's params: the frontend builds the form and the backend validates
 * with the same schema. `number` / `percent` / `price` / `usd` values are `Dec` strings (`price` is a
 * 0–1 fraction, `percent` is in percent), `integer` / `duration` are numbers.
 */
export function buildParamsSchema(params: StrategyParam[]) {
  const shape: Record<string, z.ZodType> = {};
  for (const p of params) {
    switch (p.type) {
      case "boolean":
        shape[p.key] = z.boolean();
        break;
      case "enum":
        shape[p.key] = z.enum(p.options.map((o) => o.value) as [string, ...string[]]);
        break;
      case "integer":
      case "duration": {
        let n = z.number({ error: "Enter a number" }).int("Must be a whole number");
        if (p.min !== undefined) n = n.min(p.min, `Min ${formatParamValue(p, p.min)}`);
        if (p.max !== undefined) n = n.max(p.max, `Max ${formatParamValue(p, p.max)}`);
        shape[p.key] = n;
        break;
      }
      default:
        shape[p.key] = decParamSchema(p);
    }
  }
  return z.object(shape);
}

export function defaultParams(params: StrategyParam[]): Record<string, unknown> {
  return Object.fromEntries(params.map((p) => [p.key, p.default]));
}

/** Human formatting of a param value according to its type (prices in cents). */
export function formatParamValue(
  p: Pick<StrategyParam, "type"> & { options?: { value: string; label: string }[] },
  v: unknown,
): string {
  if (v === undefined || v === null || v === "") return "—";
  switch (p.type) {
    case "price":
      return typeof v === "string" && DEC_RE.test(v) ? `${priceToCents(parseDec(v), { maxFrac: 1 })}¢` : String(v);
    case "percent":
      return `${String(v)}%`;
    case "usd":
      return typeof v === "string" && DEC_RE.test(v)
        ? `$${groupThousands(formatDec(parseDec(v), 6, { fixed: 2 }))}`
        : String(v);
    case "number":
      return typeof v === "string" && DEC_RE.test(v) ? groupThousands(formatDec(parseDec(v))) : String(v);
    case "duration":
      return `${String(v)}s`;
    case "boolean":
      return v ? "On" : "Off";
    case "enum":
      return p.options?.find((o) => o.value === v)?.label ?? String(v);
    default:
      return String(v);
  }
}
