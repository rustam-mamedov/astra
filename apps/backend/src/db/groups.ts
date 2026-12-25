/** Bot groups: api-owned tables, shared by the groups and bots controllers. */
import { ApiError } from "@astra/shared";
import { eq, sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { botGroups } from "./schema.js";

export async function groupExists(db: Db, groupId: string): Promise<boolean> {
  return (await db.select({ id: botGroups.id }).from(botGroups).where(eq(botGroups.id, groupId))).length > 0;
}

/**
 * A new bot joins `groupId` (`POST /bots`). `do nothing`: a retry of the create must not undo a move to another group
 * made since; a group deleted meanwhile inserts nothing (the bot stays in no group) rather than failing the created bot.
 */
export async function joinGroup(db: Db, botId: string, groupId: string): Promise<void> {
  try {
    await db.execute(sql`
      insert into bot_group_members (bot_id, group_id)
      select ${botId}::uuid, g.id from bot_groups g where g.id = ${groupId}::uuid
      on conflict (bot_id) do nothing`);
  } catch (err) {
    // The group was deleted between the select and the FK check: the same outcome as deleted before it.
    if (pgCode(err) !== "23503") throw err;
  }
}

export const groupNameTaken = (name: string) => new ApiError("NAME_TAKEN", `A group named “${name}” already exists`);

/** Maps the `lower(name)` unique index (a concurrent create / rename took the name) onto `NAME_TAKEN`. */
export function nameRace(err: unknown, name: string): unknown {
  const e = err as PgError;
  const constraint = String(e.constraint_name ?? e.cause?.constraint_name ?? "");
  return pgCode(err) === "23505" && constraint === "bot_groups_name_uq" ? groupNameTaken(name) : err;
}

type PgError = { code?: unknown; constraint_name?: unknown; cause?: { code?: unknown; constraint_name?: unknown } };

/** The SQLSTATE of a postgres error, bare or wrapped by drizzle (`cause`). */
const pgCode = (err: unknown): unknown => (err as PgError).code ?? (err as PgError).cause?.code;
