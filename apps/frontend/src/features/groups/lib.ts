import {
  GROUP_MOVE_MAX,
  groupByBot,
  GroupNameSchema,
  GROUPS_MAX,
  inGroup,
  NO_GROUP_LABEL,
  type Bot,
  type BotGroup,
  type GroupFilter,
  type Scope,
} from "@astra/shared";
import { botsOfScope } from "@/lib/paper";

/* Bot groups (DEC-056): labels and counts shared by the switcher, the toolbars and the empty states. */

export const ALL_BOTS_LABEL = "All bots";

/** Name of a view filter: `All bots`, `No group` or the group's name (an unknown id reads as all). */
export function groupLabel(filter: GroupFilter, groups: readonly BotGroup[]): string {
  if (filter === "none") return NO_GROUP_LABEL;
  if (filter === "all") return ALL_BOTS_LABEL;
  return groups.find((g) => g.id === filter)?.name ?? ALL_BOTS_LABEL;
}

/** Name of the group a bot is in: the group's name or `No group`. */
export function botGroupLabel(botId: string, byBot: ReadonlyMap<string, BotGroup>): string {
  return byBot.get(botId)?.name ?? NO_GROUP_LABEL;
}

/** The bots a group view shows (`all`: every one), in their order. */
export function inGroupView<B extends { id: string }>(
  bots: readonly B[],
  filter: GroupFilter,
  byBot: ReadonlyMap<string, { id: string }>,
): B[] {
  return filter === "all" ? [...bots] : bots.filter((b) => inGroup(b.id, filter, byBot));
}

export interface GroupCounts {
  all: number;
  none: number;
  /** Group id → bots in it. */
  byGroup: Map<string, number>;
}

/** Bots per group over `bots` (callers pass the non-archived ones, as the Bots counter). */
export function groupCounts(bots: readonly { id: string }[], groups: readonly BotGroup[]): GroupCounts {
  const byBot = groupByBot(groups);
  const byGroup = new Map<string, number>(groups.map((g) => [g.id, 0]));
  let none = 0;
  for (const b of bots) {
    const g = byBot.get(b.id);
    if (g) byGroup.set(g.id, (byGroup.get(g.id) ?? 0) + 1);
    else none += 1;
  }
  return { all: bots.length, none, byGroup };
}

export function countOf(filter: GroupFilter, counts: GroupCounts): number {
  if (filter === "all") return counts.all;
  if (filter === "none") return counts.none;
  return counts.byGroup.get(filter) ?? 0;
}

/**
 * Rows a group view hides: of `matching` (the list with every other filter applied, group aside), those outside the
 * group — for "N more in other groups" next to the filtered empty state.
 */
export function outsideGroup(
  matching: readonly { id: string }[],
  filter: GroupFilter,
  byBot: ReadonlyMap<string, { id: string }>,
): number {
  if (filter === "all") return 0;
  return matching.filter((b) => !inGroup(b.id, filter, byBot)).length;
}

/** Toast after a move: "Moved 3 bots to “Core”" / "Moved 1 bot to No group". */
export function movedMessage(count: number, target: { name: string } | null): string {
  return `Moved ${botsWord(count)} to ${target ? `“${target.name}”` : NO_GROUP_LABEL}`;
}

const botsWord = (n: number) => `${n} ${n === 1 ? "bot" : "bots"}`;

/** A move stopped after some chunks went through: says how many moved. `cause` keeps the API error. */
export class PartialMoveError extends Error {
  readonly moved: number;
  readonly total: number;
  constructor(moved: number, total: number, cause: unknown) {
    const why = cause instanceof Error ? cause.message : "Something went wrong";
    super(`Moved ${moved} of ${botsWord(total)}, then: ${why}`, { cause });
    this.moved = moved;
    this.total = total;
    this.name = "PartialMoveError";
  }
}

/**
 * Moves `botIds` in sequential chunks of `GROUP_MOVE_MAX` (the server's cap per call); resolves with the last
 * response (the whole group list). A failure after the first chunk throws `PartialMoveError`.
 */
export async function moveInChunks<T>(botIds: readonly string[], move: (chunk: string[]) => Promise<T>): Promise<T> {
  let result = await move(botIds.slice(0, GROUP_MOVE_MAX));
  for (let i = GROUP_MOVE_MAX; i < botIds.length; i += GROUP_MOVE_MAX) {
    try {
      result = await move(botIds.slice(i, i + GROUP_MOVE_MAX));
    } catch (err) {
      throw new PartialMoveError(i, botIds.length, err);
    }
  }
  return result;
}

/** The group name in KPI / section titles ("Equity · Core"); `undefined` for all bots. */
export function titleGroup(filter: GroupFilter, groups: readonly BotGroup[]): string | undefined {
  return filter === "all" ? undefined : groupLabel(filter, groups);
}

/**
 * Client-side check of a group name (the server repeats it): 1–32 characters, unique ignoring case, under the limit
 * for a new group. Returns the trimmed name or the message.
 */
export function checkGroupName(
  raw: string,
  groups: readonly BotGroup[],
  exceptId?: string,
): { name: string } | { error: string } {
  const parsed = GroupNameSchema.safeParse(raw);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid name" };
  const name = parsed.data;
  if (!exceptId && groups.length >= GROUPS_MAX) return { error: `You can have up to ${GROUPS_MAX} groups` };
  if (groups.some((g) => g.id !== exceptId && g.name.toLowerCase() === name.toLowerCase())) {
    return { error: `A group named “${name}” already exists` };
  }
  return { name };
}

/**
 * The other mode when the group view is empty in `scope` only because its bots are of that mode ("Core" holds only
 * live bots, the page shows Paper); `undefined` otherwise.
 */
export function groupInOtherScope(
  bots: readonly Pick<Bot, "id" | "mode" | "archived">[],
  scope: Scope,
  filter: GroupFilter,
  byBot: ReadonlyMap<string, { id: string }>,
): Scope | undefined {
  if (filter === "all") return undefined;
  const other: Scope = scope === "paper" ? "live" : "paper";
  const theirs = botsOfScope([...bots], other).filter((b) => !b.archived);
  return inGroupView(theirs, filter, byBot).length > 0 ? other : undefined;
}
