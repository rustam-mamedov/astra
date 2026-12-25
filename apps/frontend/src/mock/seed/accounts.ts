import type { Dec, LiveAccount, PaperAccount, Position, WalletType } from "@astra/shared";
import { toDec } from "@astra/shared";
import { fakeAddress, fakeSignerAddress, maskSecret } from "../crypto";
import type { IdGen } from "./history";
import { unrealizedOf } from "../metrics";
import { DAY, HOUR, iso, MIN } from "../util";

export interface AccountSeed {
  key: "main" | "research" | "old" | "sandbox";
  name: string;
  walletType: WalletType;
  createdAgo: number;
  /** Problems of the account when the demo starts with incidents. */
  missingApprovals?: boolean;
  /** Fixed real cash; `null` = derived from bots (Research is set relative to its bot's cash). */
  realCash: Dec | null;
  error?: string;
  keyTail: string;
  relayerTail: string;
}

export const ACCOUNT_SEEDS: AccountSeed[] = [
  {
    key: "main",
    name: "Main",
    walletType: "DEPOSIT_WALLET",
    createdAgo: 46 * DAY,
    realCash: "1512.4",
    keyTail: "a3f9",
    relayerTail: "7c1e",
  },
  {
    key: "research",
    name: "Research",
    walletType: "DEPOSIT_WALLET",
    createdAgo: 14 * DAY + 3 * HOUR,
    realCash: null,
    keyTail: "5d02",
    relayerTail: "e94b",
  },
  {
    key: "old",
    name: "Old wallet",
    walletType: "POLY_PROXY",
    createdAgo: 63 * DAY,
    realCash: "186.4",
    error: "Credentials rejected (401)",
    keyTail: "0b7c",
    relayerTail: "31fa",
  },
  {
    key: "sandbox",
    name: "Sandbox",
    walletType: "DEPOSIT_WALLET",
    createdAgo: 2 * DAY + 5 * HOUR,
    missingApprovals: true,
    realCash: "356.75",
    keyTail: "c418",
    relayerTail: "9a6d",
  },
];

/** Unallocated cash on Research when nothing is wrong. */
export const RESEARCH_SPARE = 216_450_000n;

/** With incidents, Research's real cash sits $48.20 below its bot's cash (a balance mismatch). */
export const RESEARCH_MISMATCH = 48_200_000n;

export function buildAccount(ids: IdGen, seed: AccountSeed, now: number, incidents: boolean): LiveAccount {
  const walletAddress = fakeAddress(`wallet:${seed.key}`);
  return {
    id: ids.id("acc"),
    kind: "live",
    name: seed.name,
    platform: "polymarket",
    walletAddress,
    walletType: seed.walletType,
    signerAddress: fakeSignerAddress(`seed-signer-${seed.key}-${seed.keyTail}`),
    credentialsMasked: { privateKey: maskSecret(seed.keyTail), relayerApiKey: maskSecret(seed.relayerTail) },
    approvalsOk: !(incidents && seed.missingApprovals),
    status: "connected",
    // realCashEffective / unallocated / positionsValue are recomputed once the bots exist (seed.ts).
    realCash: seed.realCash ?? "0",
    realCashEffective: seed.realCash ?? "0",
    unallocated: seed.realCash ?? "0",
    positionsValue: "0",
    lastSyncedAt: iso(incidents && seed.error ? now - 6 * HOUR - 21 * MIN : now - 40 * 1000),
    createdAt: iso(now - seed.createdAgo),
  };
}

/** The seeded paper account ("Paper lab", $10,000 starting balance plus a $2,500 deposit). */
export const PAPER_SEED = {
  name: "Paper lab",
  createdAgo: 9 * DAY + 4 * HOUR,
  initial: 10_000_000_000n,
  deposit: 2_500_000_000n,
  depositAgo: 3 * DAY + 2 * HOUR,
};

/** A paper account; its cash fields are recomputed once its bots exist (seed.ts). It has no wallet fields. */
export function buildPaperAccount(
  id: string,
  name: string,
  realCash: Dec,
  createdAt: number,
  now: number,
): PaperAccount {
  return {
    id,
    kind: "paper",
    name,
    platform: "polymarket",
    status: "connected",
    realCash,
    realCashEffective: realCash,
    unallocated: realCash,
    positionsValue: "0",
    deposited: realCash,
    withdrawn: "0",
    lastSyncedAt: iso(now),
    createdAt: iso(createdAt),
  };
}

/** Two manual (non-bot) positions on Main. */
export function unattributedPositions(
  ids: IdGen,
  accountId: string,
  now: number,
  price: (marketId: string, outcome: string) => bigint,
): Position[] {
  const mk = (marketId: string, outcome: string, shares: Dec, avg: Dec, openedAgo: number): Position => {
    const p: Position = {
      id: ids.id("pos"),
      accountId,
      botId: null,
      marketId,
      outcome,
      shares,
      avgPrice: avg,
      currentPrice: toDec(price(marketId, outcome)),
      status: "open",
      realizedPnl: "0",
      unrealizedPnl: "0",
      openedAt: iso(now - openedAgo),
    };
    p.unrealizedPnl = toDec(unrealizedOf(p));
    return p;
  };
  return [
    mk("us-government-shutdown", "Yes", "40", "0.52", 4 * DAY + 7 * HOUR),
    mk("lunar-lander-launch", "No", "60", "0.81", 9 * DAY + 2 * HOUR),
  ];
}
