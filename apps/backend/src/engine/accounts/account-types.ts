import type { AccountKind, AccountStatus } from "@astra/shared";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { EventPublisher } from "../../bus/events.js";
import type { AccountCash } from "../../bus/live.js";
import type { SecretBox } from "../../crypto/envelope.js";
import type { Db } from "../../db/client.js";
import type * as s from "../../db/schema.js";
import type { PaperVenue } from "../../venues/paper/types.js";
import type { AccountCredentials, AccountHandle, AccountVenue, Address } from "../../venues/types.js";
import type { Notifier } from "../notifier.js";
import type { HeartbeatChain } from "./heartbeat-chain.js";
import type { VerificationStore } from "./verification-store.js";

export type AccountRow = typeof s.accounts.$inferSelect;

/** Runtime state of one non-deleted account. */
export interface Live {
  id: string;
  name: string;
  /** `paper` goes through the paper venue (`AccountServiceOptions.paper`). */
  kind: AccountKind;
  wallet: Address;
  handle: AccountHandle | null;
  chain: HeartbeatChain | null;
  /**
   * An error that only a credentials update, a successful L2 call or a geoblock change clears: rejected
   * credentials, close-only, ban, or secrets that don't decrypt (then `handle` is `null`).
   */
  hardError: string | null;
  /** Wall time of the first failed sync in the current outage. */
  networkDownSince: number | null;
  lastApprovalsAt: number;
  /** The one re-derive after an L2 `401` was spent; reset by a success or new credentials. */
  rederived: boolean;
  /** Last published `Account` (without `lastSyncedAt`), to publish only changes. */
  lastSignature: string | null;
  lastStatus: AccountStatus;
}

export interface AccountServiceOptions {
  db: Db;
  redis: Redis;
  events: EventPublisher;
  notifier: Notifier;
  venue: AccountVenue;
  /**
   * The paper venue and the `AccountVenue` of paper accounts over it (`PaperAccounts`). Absent / `null`
   * (`PAPER_ENABLED=false`): paper accounts stay in `error` "Paper trading is unavailable" and none can be created.
   */
  paper?: { venue: PaperVenue; accounts: AccountVenue } | null;
  /** `null` without `ASTRA_MASTER_KEY`: no account can be created and stored ones stay in `error`. */
  box: SecretBox | null;
  verifications: VerificationStore;
  log: Logger;
  heartbeatEnabled: boolean;
  syncIntervalMs: number;
  /** Account error while this host may not trade, `null` otherwise. */
  geoblock: () => string | null;
  now?: () => number;
}

/**
 * What the trading core learns about accounts: the keys to sign with and the tradability state. Called
 * synchronously; implementations must not throw.
 */
export interface AccountTradingListener {
  /** The account was opened, or opened again with new credentials (update / re-derive after `401`). */
  opened(accountId: string, handle: AccountHandle, creds: AccountCredentials, kind?: AccountKind): void;
  /** Closed (credentials replaced, deleted, engine stop): its orders can no longer be signed. */
  closed(accountId: string): void;
  /** After every status refresh. */
  state(accountId: string, st: AccountTradingState): void;
  /** Venue cash whose reading started at `readAt` (sync, paper deposit / withdraw); an older one is ignored. */
  setRealCash(accountId: string, cash: bigint, readAt: number): void;
  /** Both sides of the account's balance in memory, ahead of the persisted ones; `null`: account unknown. */
  cash(accountId: string): AccountCash | null;
  /**
   * A paper account that could not open at startup opened later (the venue came up): its orders are
   * reconciled against the venue before its bots trade again. Resolves when that run is done.
   */
  recovered?(accountId: string): Promise<void>;
  /**
   * Holds `amount` out of the account's `unallocated` while a paper withdraw runs (top ups can't take it
   * meanwhile); `null` when `unallocated < amount`. The returned function releases it.
   */
  withhold?(accountId: string, amount: bigint): (() => void) | null;
  /**
   * The account is being deleted: the core takes no more bots on it. `null` while it has one that is not archived;
   * the returned function undoes it (the deletion failed).
   */
  retire?(accountId: string): (() => void) | null;
}

export interface AccountTradingState {
  status: AccountStatus;
  message: string | null;
  closedOnly: boolean;
}
