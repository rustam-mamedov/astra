import { fromDec, toDec, type Account } from "@astra/shared";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { toAccount, type AccountAggregates } from "../api/read/mappers.js";
import type { AccountCash } from "../bus/live.js";
import type { Db } from "./client.js";
import * as s from "./schema.js";

/**
 * The `Account` DTO with its server-computed cash fields, shared by the api reads and the engine's
 * `account:{id}` events so both publish the same numbers.
 */

export const NO_AGGREGATES: AccountAggregates = { unsettledBuy: 0n, unsettledSell: 0n, botsCash: 0n };

/** Unsettled fills (`matched` / `mined`) by side and the cash of non-archived bots (both modes: a bot's mode is its account's kind), per account. */
async function accountAggregates(db: Db, ids: readonly string[]): Promise<Map<string, AccountAggregates>> {
  const out = new Map<string, AccountAggregates>();
  if (ids.length === 0) return out;
  const get = (id: string) => {
    let v = out.get(id);
    if (!v) out.set(id, (v = { ...NO_AGGREGATES }));
    return v;
  };
  const [fills, cash] = await Promise.all([
    db
      .select({
        accountId: s.trades.accountId,
        side: s.trades.side,
        total: sql<bigint>`coalesce(sum(${s.trades.amountMicros}), 0)::int8`,
      })
      .from(s.trades)
      .where(
        and(
          inArray(s.trades.accountId, [...ids]),
          eq(s.trades.kind, "fill"),
          inArray(s.trades.settlementStatus, ["matched", "mined"]),
        ),
      )
      .groupBy(s.trades.accountId, s.trades.side),
    db
      .select({ accountId: s.bots.accountId, total: sql<bigint>`coalesce(sum(${s.bots.cashMicros}), 0)::int8` })
      .from(s.bots)
      .where(and(inArray(s.bots.accountId, [...ids]), eq(s.bots.archived, false)))
      .groupBy(s.bots.accountId),
  ]);
  for (const f of fills) {
    if (f.side === "BUY") get(f.accountId).unsettledBuy += BigInt(f.total);
    else if (f.side === "SELL") get(f.accountId).unsettledSell += BigInt(f.total);
  }
  for (const c of cash) get(c.accountId).botsCash = BigInt(c.total);
  return out;
}

/**
 * Puts the engine's in-memory cash over the stored one: it is ahead of the database and knows the fills confirmed
 * since the last cash reading. A row with a newer reading than the engine's (a deposit a moment ago) keeps its own.
 */
export function applyLiveCash(a: Account, live: AccountCash): void {
  const effective = live.readAt >= Date.parse(a.lastSyncedAt) ? live.effective : fromDec(a.realCashEffective);
  a.realCashEffective = toDec(effective);
  a.unallocated = toDec(effective - live.bots);
}

/** Non-deleted accounts of both kinds (all, or the given ids) as DTOs, oldest first; paper ones with their wallet totals. */
export async function loadAccounts(db: Db, ids?: readonly string[]): Promise<Account[]> {
  if (ids && ids.length === 0) return [];
  const where = and(isNull(s.accounts.deletedAt), ids ? inArray(s.accounts.id, [...ids]) : undefined);
  const rows = await db
    .select({ a: s.accounts, deposited: s.paperWallets.depositedMicros, withdrawn: s.paperWallets.withdrawnMicros })
    .from(s.accounts)
    .leftJoin(s.paperWallets, eq(s.paperWallets.accountId, s.accounts.id))
    .where(where)
    .orderBy(asc(s.accounts.createdAt));
  if (rows.length === 0) return [];
  const aggs = await accountAggregates(
    db,
    rows.map((r) => r.a.id),
  );
  return rows.map(({ a, deposited, withdrawn }) =>
    toAccount(
      a,
      aggs.get(a.id) ?? NO_AGGREGATES,
      deposited === null || withdrawn === null ? undefined : { depositedMicros: deposited, withdrawnMicros: withdrawn },
    ),
  );
}
