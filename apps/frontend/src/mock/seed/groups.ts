import type { MockDb } from "../types";
import { iso } from "../util";

/** Demo groups: most momentum bots in two folders, the market-making / favorites ones in no group. */
const DEMO_GROUPS: { id: string; name: string; bots: string[] }[] = [
  { id: "grp_core", name: "Core", bots: ["btc-momo-fast", "btc-momo-patient", "eth-sol-momo", "btc-momo-paper"] },
  { id: "grp_experiments", name: "Experiments", bots: ["xrp-momo-v1", "eth-momo-v0", "mm-research", "sol-momo-paper"] },
];

/** Adds the demo groups once (`sim.groupsSeeded`), to a fresh seed and to an older snapshot alike. */
export function seedGroups(dbv: MockDb, now: number): void {
  dbv.groups ??= [];
  dbv.groupMembers ??= {};
  if (dbv.sim.groupsSeeded) return;
  dbv.sim.groupsSeeded = true;
  for (const g of DEMO_GROUPS) {
    if (dbv.groups.some((x) => x.id === g.id || x.name.toLowerCase() === g.name.toLowerCase())) continue;
    dbv.groups.push({ id: g.id, name: g.name, createdAt: iso(now) });
    for (const b of dbv.bots) if (g.bots.includes(b.name) && !dbv.groupMembers[b.id]) dbv.groupMembers[b.id] = g.id;
  }
}
