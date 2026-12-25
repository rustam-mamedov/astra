import { priceToCents, toDec, tryParseDec } from "@astra/shared";
import { useState } from "react";

/**
 * How a numeric input maps text ↔ form value:
 * - `dec`: the raw text is the value (`Dec` string kept exactly as typed; the schema validates it);
 * - `cents`: a price fraction `Dec` edited in cents — `"55"` ↔ `"0.55"`;
 * - `int`: a whole number (`NaN` while empty).
 */
export type NumberMode = "dec" | "cents" | "int";

/**
 * Prefix of a cents text that has no exact price (more than 4 decimals, not a number): never a valid `Dec`,
 * so the params schema rejects it instead of silently rounding.
 */
const INVALID = "invalid:";

function toText(v: unknown, mode: NumberMode): string {
  switch (mode) {
    case "int":
      return typeof v === "number" && Number.isSafeInteger(v) ? String(v) : "";
    case "cents": {
      if (typeof v === "string" && v.startsWith(INVALID)) return v.slice(INVALID.length);
      const p = tryParseDec(v);
      return p === null ? "" : priceToCents(p);
    }
    case "dec":
      return typeof v === "string" ? v : "";
  }
}

function toValue(input: HTMLInputElement, mode: NumberMode): unknown {
  switch (mode) {
    case "int":
      return input.valueAsNumber;
    case "cents": {
      const t = input.value.trim();
      if (t === "") return "";
      const c = tryParseDec(t, 4);
      return c === null ? `${INVALID}${t}` : toDec(c);
    }
    case "dec":
      return input.value;
  }
}

/**
 * Text of a numeric input bound to a form value. Keeps the raw text while typing ("7.") and re-derives it
 * when the value changes from outside (reset / discard / "Max"). `read` returns the value to store.
 */
export function useNumberText(value: unknown, mode: NumberMode) {
  const [local, setLocal] = useState<{ text: string; value: unknown }>(() => ({ text: toText(value, mode), value }));
  const text = Object.is(local.value, value) ? local.text : toText(value, mode);
  const read = (input: HTMLInputElement): unknown => {
    const next = toValue(input, mode);
    setLocal({ text: input.value, value: next });
    return next;
  };
  return { text, read };
}
