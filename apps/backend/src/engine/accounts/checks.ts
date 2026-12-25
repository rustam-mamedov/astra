import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { ApiError, notFound, validation } from "../../common/errors.js";
import type { SecretBox } from "../../crypto/envelope.js";
import type { Db } from "../../db/client.js";
import * as s from "../../db/schema.js";
import type { AccountRow } from "./account-types.js";
import { ACCOUNT_MESSAGES } from "./messages.js";

export const notAllowed = (reason: string): ApiError => new ApiError("ACTION_NOT_ALLOWED", reason, { reason });

/** The row of a non-deleted account. */
export async function accountRow(db: Db, accountId: string): Promise<AccountRow> {
  const [row] = await db
    .select()
    .from(s.accounts)
    .where(and(eq(s.accounts.id, accountId), isNull(s.accounts.deletedAt)));
  if (!row) throw notFound("Account");
  return row;
}

/** Credentials, approvals and the connection test are for live accounts only (409 otherwise). */
export async function liveRow(db: Db, accountId: string): Promise<AccountRow> {
  const row = await accountRow(db, accountId);
  if (row.kind === "paper") throw notAllowed(ACCOUNT_MESSAGES.liveOnly);
  return row;
}

/** Virtual deposits and withdrawals are for paper accounts only (409 otherwise). */
export async function paperRow(db: Db, accountId: string): Promise<AccountRow> {
  const row = await accountRow(db, accountId);
  if (row.kind !== "paper") throw notAllowed(ACCOUNT_MESSAGES.paperOnly);
  return row;
}

/** The other account that already has this wallet. */
export async function walletOwner(db: Db, wallet: string, excludeId?: string): Promise<{ name: string } | undefined> {
  const conds = [
    isNull(s.accounts.deletedAt),
    sql`lower(${s.accounts.walletAddress}) = ${wallet.trim().toLowerCase()}`,
  ];
  if (excludeId) conds.push(ne(s.accounts.id, excludeId));
  const [r] = await db
    .select({ name: s.accounts.name })
    .from(s.accounts)
    .where(and(...conds))
    .limit(1);
  return r;
}

export async function ensureNameFree(db: Db, name: string, excludeId?: string): Promise<void> {
  const conds = [isNull(s.accounts.deletedAt), sql`lower(${s.accounts.name}) = lower(${name.trim()})`];
  if (excludeId) conds.push(ne(s.accounts.id, excludeId));
  const [r] = await db
    .select({ name: s.accounts.name })
    .from(s.accounts)
    .where(and(...conds))
    .limit(1);
  if (r) throw new ApiError("NAME_TAKEN", ACCOUNT_MESSAGES.nameTaken(r.name));
}

/** The credentials store; refused without a master key. */
export function requireBox(box: SecretBox | null): SecretBox {
  if (!box)
    throw new ApiError("ACTION_NOT_ALLOWED", ACCOUNT_MESSAGES.noMasterKey, { reason: ACCOUNT_MESSAGES.noMasterKey });
  return box;
}

/** Maps a unique-index race (another request took the name / wallet meanwhile) onto the API errors. */
export function uniqueViolation(err: unknown, name: string): ApiError | null {
  const e = err as {
    code?: unknown;
    constraint_name?: unknown;
    cause?: { code?: unknown; constraint_name?: unknown };
  };
  const code = e.code ?? e.cause?.code;
  const constraint = String(e.constraint_name ?? e.cause?.constraint_name ?? "");
  if (code !== "23505") return null;
  if (constraint === "accounts_name_active_uq") return new ApiError("NAME_TAKEN", ACCOUNT_MESSAGES.nameTaken(name));
  if (constraint === "accounts_wallet_active_uq") return validation("This wallet is already connected");
  return null;
}
