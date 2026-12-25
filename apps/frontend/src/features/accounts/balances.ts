import { ACTIVE_BOT_STATUSES, sumDec, type Account, type Bot, type Dec } from "@astra/shared";

export interface AccountAllocation {
  /** Σ cash of non-archived bots. Archived bots always hold $0. */
  allocated: Dec;
  /** Server-computed `account.unallocated` (effective real cash − allocated); negative means balance mismatch. */
  unallocated: Dec;
  /** running / paused / stopping / error bots. */
  activeBots: number;
  /** Non-archived bots — these block Delete. */
  liveBots: number;
  archivedBots: number;
}

export function accountAllocation(
  account: Pick<Account, "id" | "unallocated">,
  bots: Bot[] | undefined,
): AccountAllocation {
  const cash: Dec[] = [];
  let activeBots = 0;
  let liveBots = 0;
  let archivedBots = 0;
  for (const b of bots ?? []) {
    if (b.accountId !== account.id) continue;
    if (b.archived) {
      archivedBots++;
      continue;
    }
    liveBots++;
    cash.push(b.metrics.cash);
    if (ACTIVE_BOT_STATUSES.includes(b.status)) activeBots++;
  }
  return {
    allocated: sumDec(cash),
    unallocated: account.unallocated,
    activeBots,
    liveBots,
    archivedBots,
  };
}

/** Why Delete is unavailable, or undefined when it is allowed. */
export function deleteBlockedReason(a: AccountAllocation): string | undefined {
  if (a.liveBots === 0) return undefined;
  return a.liveBots === 1
    ? "Archive the bot on this account before deleting it"
    : `Archive all ${a.liveBots} bots on this account before deleting it`;
}
