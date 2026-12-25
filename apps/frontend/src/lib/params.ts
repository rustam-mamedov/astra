import { isIntParam, priceToCents, tryParseDec, type DecParam, type IntParam } from "@astra/shared";
import type { NumberMode } from "@/hooks/use-number-text";

/** Input mode of a numeric strategy param: prices are typed in cents, integer / duration as numbers. */
export function paramMode(p: DecParam | IntParam): NumberMode {
  if (isIntParam(p)) return "int";
  return p.type === "price" ? "cents" : "dec";
}

/** A manifest `min` / `max` / `step` in the unit the user types (cents for prices), for input attributes. */
export function paramAttr(p: DecParam | IntParam, v: string | number | undefined): string | number | undefined {
  if (v === undefined || typeof v === "number" || p.type !== "price") return v;
  const x = tryParseDec(v);
  return x === null ? undefined : priceToCents(x);
}

/** Exact param equality; `Dec` strings compare by value (`"0.50"` = `"0.5"`). */
export function sameParamValue(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") {
    const x = tryParseDec(a.trim());
    const y = tryParseDec(b.trim());
    if (x !== null && y !== null) return x === y;
  }
  return Object.is(a, b);
}
