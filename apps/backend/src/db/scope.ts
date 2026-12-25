/**
 * Which rows belong to a scope. A bot's mode is the kind of its account; the aggregates (overview,
 * leaderboard, strategies) cover the bots of one scope.
 */
import type { GroupParam, Scope } from "@astra/shared";
import { and, eq, inArray, notInArray, type SQL } from "drizzle-orm";
import type { Db } from "./client.js";
import { accounts, botGroupMembers, bots } from "./schema.js";

/** Ids of the accounts of one kind, deleted ones included. */
const scopeAccountIds = (db: Db, scope: Scope) =>
  db.select({ id: accounts.id }).from(accounts).where(eq(accounts.kind, scope));

/** Condition on `bots`: a bot of `scope` mode on an account of the same kind. */
export const isScopeBot = (db: Db, scope: Scope): SQL =>
  and(eq(bots.mode, scope), inArray(bots.accountId, scopeAccountIds(db, scope))) as SQL;

/** Condition on `bots` — a member of `group` (`none`: of no group); `undefined` = every bot. */
export const isGroupBot = (db: Db, group: GroupParam | undefined): SQL | undefined => {
  if (group === undefined) return undefined;
  const members = db.select({ id: botGroupMembers.botId }).from(botGroupMembers);
  return group === "none"
    ? notInArray(bots.id, members)
    : inArray(bots.id, members.where(eq(botGroupMembers.groupId, group)));
};

/** Ids of the bots of `scope` (and of `group`, when given). */
export const scopeBotIds = (db: Db, scope: Scope, group?: GroupParam) =>
  db
    .select({ id: bots.id })
    .from(bots)
    .where(and(isScopeBot(db, scope), isGroupBot(db, group)));
