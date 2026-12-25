/**
 * Bot groups (DEC-056): user-made folders, a bot in at most one of them or in none ("No group"). UI metadata only —
 * trading, risk, budgets, the kill switch and notifications never look at groups.
 */
import { z } from "zod";

export const GROUP_NAME_MAX = 32;
export const GROUPS_MAX = 50;
/** Bot ids per `groups.move`. */
export const GROUP_MOVE_MAX = 200;

export const GroupNameSchema = z
  .string({ error: "Name is required" })
  .trim()
  .min(1, "Name is required")
  .max(GROUP_NAME_MAX, `At most ${GROUP_NAME_MAX} characters`);

export const BotGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Member bots (archived included). */
  botIds: z.array(z.string()),
  createdAt: z.iso.datetime({ offset: true }),
});
export type BotGroup = z.infer<typeof BotGroupSchema>;

/** The group a view shows: every bot, the bots in no group, or the bots of one group (its id). */
export type GroupFilter = "all" | "none" | (string & {});
/** The server-side form (`?group=`): `all` is the param left out. */
export const GroupParamSchema = z.union([z.literal("none"), z.uuid()]);
export type GroupParam = z.infer<typeof GroupParamSchema>;

export const NO_GROUP_LABEL = "No group";

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** Natural, case-insensitive name order (`Exp 2` before `exp 10`). */
export function sortGroups<G extends { name: string }>(groups: readonly G[]): G[] {
  return [...groups].sort((a, b) => collator.compare(a.name, b.name));
}

/** botId → its group. */
export function groupByBot<G extends { botIds: readonly string[] }>(groups: readonly G[]): Map<string, G> {
  const out = new Map<string, G>();
  for (const g of groups) for (const id of g.botIds) out.set(id, g);
  return out;
}

/** Whether `botId` belongs to the view `filter` (`all` → always). */
export function inGroup(botId: string, filter: GroupFilter, byBot: ReadonlyMap<string, { id: string }>): boolean {
  if (filter === "all") return true;
  const g = byBot.get(botId);
  return filter === "none" ? g === undefined : g?.id === filter;
}

/**
 * `filter` if it still names a group (or is `all` / `none`), else `all`: a deleted group — or groups that failed to
 * load (`undefined`) — show every bot. Computed, never written back: the remembered choice survives a failed load.
 */
export function effectiveGroup(filter: GroupFilter, groups: readonly { id: string }[] | undefined): GroupFilter {
  if (filter === "all") return filter;
  if (groups === undefined) return "all";
  if (filter === "none") return filter;
  return groups.some((g) => g.id === filter) ? filter : "all";
}

/** `?group=` for a view filter: `undefined` for `all`. */
export function groupParam(filter: GroupFilter): GroupParam | undefined {
  return filter === "all" ? undefined : (filter as GroupParam);
}
