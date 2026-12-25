import { formatParamValue, sameSchedule, type BotRisk, type BotSettingsInput, type StrategyParam } from "@astra/shared";
import { sameParamValue } from "@/lib/params";
import { riskRows } from "../lib";

export interface SettingsChange {
  group: "Strategy params" | "Markets" | "Risk limits";
  key: string;
  label: string;
  mono?: boolean;
  from: string;
  to: string;
  /** Long values (the schedule) wrap instead of truncating. */
  wrap?: boolean;
}

/** "Was → now" list for the review dialog (the bot log records the same changes). */
export function settingsDiff(
  before: BotSettingsInput,
  after: BotSettingsInput,
  params: StrategyParam[],
  marketTitle: (id: string) => string,
): SettingsChange[] {
  const out: SettingsChange[] = [];

  const known = new Set(params.map((p) => p.key));
  const extra = Object.keys({ ...before.params, ...after.params })
    .filter((k) => !known.has(k))
    .map((key): StrategyParam => ({ key, label: key, type: "number", default: "0" }));
  for (const p of [...params, ...extra]) {
    const a = before.params[p.key];
    const b = after.params[p.key];
    if (!sameParamValue(a, b)) {
      out.push({
        group: "Strategy params",
        key: `param:${p.key}`,
        label: p.key,
        mono: true,
        from: formatParamValue(p, a),
        to: formatParamValue(p, b),
      });
    }
  }

  const was = new Set(before.marketIds);
  const now = new Set(after.marketIds);
  for (const id of after.marketIds) {
    if (!was.has(id)) out.push({ group: "Markets", key: `m+:${id}`, label: "Added", from: "—", to: marketTitle(id) });
  }
  for (const id of before.marketIds) {
    if (!now.has(id)) out.push({ group: "Markets", key: `m-:${id}`, label: "Removed", from: marketTitle(id), to: "—" });
  }

  const rb = riskRows(before.risk);
  const ra = riskRows(after.risk);
  rb.forEach((row, i) => {
    // Schedules compare structurally (canonical form), not by their description.
    const changed =
      row.key === "schedule" ? !sameSchedule(before.risk.schedule, after.risk.schedule) : row.value !== ra[i].value;
    if (changed) {
      out.push({
        group: "Risk limits",
        key: `risk:${row.key}`,
        label: row.label,
        from: row.value,
        to: ra[i].value,
        ...(row.key === "schedule" ? { wrap: true } : {}),
      });
    }
  });

  return out;
}

export function removedMarkets(before: string[], after: string[]): string[] {
  const now = new Set(after);
  return before.filter((id) => !now.has(id));
}

/** Stable identity of a bot's editable settings, used to re-seed the form after a save. */
export function settingsKey(s: { params: Record<string, unknown>; marketIds: string[]; risk: BotRisk }): string {
  return JSON.stringify([s.params, s.marketIds, s.risk]);
}
