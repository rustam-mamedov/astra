import { formatParamValue, type StrategyManifest, type StrategyParam, type StrategyParamType } from "@astra/shared";

export const PARAM_TYPE_LABELS: Record<StrategyParamType, string> = {
  number: "Number",
  integer: "Integer",
  percent: "Percent",
  price: "Price (¢)",
  usd: "USD",
  boolean: "Boolean",
  enum: "Enum",
  duration: "Duration (s)",
};

/** `60s – 600s`, `≥ $1.00`, `On / Off`, option labels for enums. */
export function paramRange(p: StrategyParam): string {
  if (p.type === "boolean") return "On / Off";
  if (p.type === "enum") return (p.options ?? []).map((o) => o.label).join(" / ") || "—";
  const { min, max } = p;
  if (min !== undefined && max !== undefined) return `${formatParamValue(p, min)} – ${formatParamValue(p, max)}`;
  if (min !== undefined) return `≥ ${formatParamValue(p, min)}`;
  if (max !== undefined) return `≤ ${formatParamValue(p, max)}`;
  return "—";
}

/** `Exactly 1 market`, `1–4 markets`. */
export function marketSelectionLabel(s: StrategyManifest["marketSelection"]): string {
  if (s.min === s.max) return `Exactly ${s.min} ${s.min === 1 ? "market" : "markets"}`;
  return `${s.min}–${s.max} markets`;
}

/** Distinct categories, in manifest order. */
export function strategyCategories(m: StrategyManifest): string[] {
  return [...new Set(m.markets.map((x) => x.category))];
}

/** `Series · every 15m` or `Markets` — what the strategy trades. */
export function marketKindLabel(m: StrategyManifest): string {
  const series = m.markets.filter((x) => x.kind === "series");
  if (series.length === m.markets.length && series.length > 0) {
    const rec = [...new Set(series.map((x) => x.recurrence).filter(Boolean))];
    return rec.length === 1 ? `Rolling series · every ${rec[0]}` : "Rolling series";
  }
  return series.length > 0 ? "Markets & series" : "Single markets";
}

/** First paragraph of a markdown description as plain text, for cards. */
export function plainSummary(md: string): string {
  const para =
    md
      .split(/\n\s*\n/)
      .map((b) => b.trim())
      .find((b) => b && !b.startsWith("#") && !b.startsWith("```") && !/^[-*+] /.test(b) && !/^\d+\. /.test(b)) ?? "";
  return para
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
