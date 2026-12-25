/**
 * Strategy params → typed values for `StrategyContext.params`. Bots store params as the API took
 * them (`Dec` strings / numbers / booleans / enum strings); the engine parses them once per start:
 *
 * | manifest type          | stored     | parsed                                             |
 * |------------------------|------------|----------------------------------------------------|
 * | `usd`                  | `"10"`     | `Usd` micros — `10_000_000n`                       |
 * | `price`                | `"0.85"`   | `Price` micros — `850_000n`                        |
 * | `number`               | `"2"`      | bigint micros — `2_000_000n`                       |
 * | `percent`              | `"0.3"`    | ratio micros (÷100) — `3_000n`                     |
 * | `integer`              | `5`        | `number` — `5`                                     |
 * | `duration`             | `180`      | `number`, seconds — `180`                          |
 * | `boolean`              | `true`     | `boolean`                                          |
 * | `enum`                 | `"a"`      | `string` (one of the options)                      |
 *
 * Validation is the manifest's own schema (`buildParamsSchema`, the one the API validates with), so the messages
 * are the form's. A missing non-required param takes its default; unknown keys are dropped.
 */
import {
  DecimalError,
  buildParamsSchema,
  parseDec,
  percentToRatio,
  type StrategyManifest,
  type StrategyParam,
} from "@astra/shared";

/** A parsed param value (see the table above). */
export type ParsedParamValue = bigint | number | boolean | string;

export interface StrategyParamIssue {
  /** Param key (`""` for the params object itself). */
  key: string;
  message: string;
}

/** Stored params that do not satisfy the manifest (e.g. the manifest was edited after the bot was created). */
export class StrategyParamsError extends Error {
  override readonly name = "StrategyParamsError";
  constructor(
    readonly strategy: string,
    readonly issues: readonly StrategyParamIssue[],
  ) {
    super(
      `Invalid params for ${strategy}: ${issues.map((i) => (i.key ? `${i.key}: ${i.message}` : i.message)).join("; ")}`,
    );
  }
}

function parseValue(p: StrategyParam, v: unknown): ParsedParamValue {
  switch (p.type) {
    case "usd":
    case "price":
    case "number":
      return parseDec(v as string);
    case "percent":
      return percentToRatio(v as string);
    case "integer":
    case "duration":
    case "boolean":
    case "enum":
      return v as number | boolean | string;
  }
}

export type ParseParamsResult<P> = { ok: true; params: P } | { ok: false; issues: StrategyParamIssue[] };

/** Like `parseStrategyParams`, without throwing. */
export function safeParseStrategyParams<P = Record<string, ParsedParamValue>>(
  manifest: Pick<StrategyManifest, "params">,
  raw: unknown,
): ParseParamsResult<P> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, issues: [{ key: "", message: "Params must be an object" }] };
  }
  const input: Record<string, unknown> = {};
  const src = raw as Record<string, unknown>;
  for (const p of manifest.params) {
    const v = src[p.key];
    input[p.key] = v === undefined && p.required !== true ? p.default : v;
  }
  const res = buildParamsSchema(manifest.params).safeParse(input);
  if (!res.success) {
    return {
      ok: false,
      issues: res.error.issues.map((i) => ({ key: i.path.map(String).join("."), message: i.message })),
    };
  }
  const data = res.data as Record<string, unknown>;
  const out: Record<string, ParsedParamValue> = {};
  try {
    for (const p of manifest.params) out[p.key] = parseValue(p, data[p.key]);
  } catch (e) {
    // The schema admits only parseable values; this guards a schema / parser drift.
    if (e instanceof DecimalError) return { ok: false, issues: [{ key: "", message: e.message }] };
    throw e;
  }
  return { ok: true, params: out as P };
}

/** Validates stored params against the manifest and converts them (table above). Throws `StrategyParamsError`. */
export function parseStrategyParams<P = Record<string, ParsedParamValue>>(
  manifest: Pick<StrategyManifest, "id" | "version" | "params">,
  raw: unknown,
): P {
  const res = safeParseStrategyParams<P>(manifest, raw);
  if (!res.ok) throw new StrategyParamsError(`${manifest.id}@${manifest.version}`, res.issues);
  return res.params;
}
