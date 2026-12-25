import type { StrategyManifest, StrategyMarket, StrategyParam } from "@astra/shared";

/** First paragraph of a markdown description as plain text (strategy cards). */
export function plainExcerpt(md: string, max = 180): string {
  const para =
    md
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .find((p) => p && !p.startsWith("#") && !p.startsWith("|") && !p.startsWith("```")) ?? "";
  const text = para
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`>#]/g, "")
    .replace(/^\s*[-+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

export function selectionLabel(sel: StrategyManifest["marketSelection"]): string {
  if (sel.min === sel.max) return sel.max === 1 ? "Exactly 1 market" : `Exactly ${sel.max} markets`;
  return `${sel.min}–${sel.max} markets`;
}

/** `15m` → `Every 15m`. */
export function recurrenceLabel(m: StrategyMarket): string | undefined {
  return m.kind === "series" && m.recurrence ? `Every ${m.recurrence}` : undefined;
}

/** Input unit for a param type: prefix (`$`) or suffix (`%`, `¢`, `sec`). Prices are typed in cents. */
export function paramUnit(p: StrategyParam): { prefix?: string; suffix?: string } {
  switch (p.type) {
    case "usd":
      return { prefix: "$" };
    case "percent":
      return { suffix: "%" };
    case "price":
      return { suffix: "¢" };
    case "duration":
      return { suffix: "sec" };
    default:
      return {};
  }
}
