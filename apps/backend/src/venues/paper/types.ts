import type { Address, ClobCredentials, RedeemMarket, RedeemOutcome, VenueMarket, VenuePosition } from "../types.js";

/**
 * The paper venue as the engine sees it: a CLOB-compatible HTTP / user-WS origin on loopback plus
 * an RPC side for what the live venue does on chain (wallets, deposits, redeems). Implementations: the worker host
 * (`host.ts`, persistent, restarts its worker) and `InProcessPaperVenue` (tests / until the host lands).
 *
 * Money is bigint micros. Every call is keyed by wallet address (= the paper account's signer address); the engine
 * maps accounts to wallets. RPCs reject with `PaperVenueError`.
 */

/** HTTP (CLOB) and user-WS URLs; stable for the life of the venue once bound (restarts reuse the port). */
export interface PaperOrigin {
  clobUrl: string;
  userWsUrl: string;
}

/** L2 credentials of a paper account, held only in memory (never in Postgres). */
export interface PaperKey extends ClobCredentials {
  accountId: string;
  signer: Address;
  wallet: Address;
}

/**
 * Idempotency of a money operation: `opId` = command id = `Idempotency-Key` (`paper_ledger.op_id`),
 * `requestHash` = hash of the canonical payload. Same `opId` + same hash → the stored result (also after a
 * restart); same `opId` + another hash → `PaperVenueError("conflict")`.
 */
export interface PaperOp {
  opId: string;
  requestHash: string;
}

export type PaperLedgerKind = "init" | "deposit" | "withdraw" | "redeem";

/** Stored result of a ledger operation (what a replay returns). */
export interface PaperLedgerResult {
  opId: string;
  kind: PaperLedgerKind;
  amount: bigint;
  /** Wallet `cash` right after the operation. */
  cash: bigint;
  /** Epoch ms of the operation. */
  ts: number;
}

/** `cash` = exchange view (fills move it at once); `pending` = Σ cash of trades not yet CONFIRMED (signed). */
export interface PaperBalances {
  cash: bigint;
  pending: bigint;
}

/** `itode`: synchronous hold of marketable orders; `sports` (`sd`): async `delayed`. */
export interface PaperTakerDelay {
  kind: "itode" | "sports";
  ms: number;
}

/**
 * Market parameters from the engine catalog — the single source of fee schedule, tick, min order size and taker
 * delay; the venue polls only the market state (open / closed / resolved). `retain` again with new
 * values, or `marketParams`, updates them.
 */
export interface PaperMarketParams {
  market: VenueMarket;
  takerDelay: PaperTakerDelay | null;
}

export type RttOp =
  "post_marketable" | "post_marketable_itode" | "post_marketable_sports" | "post_resting" | "cancel" | "read";

/** One op of `astra_venue_rtt_seconds{venue="live"}` over the window: deltas of the cumulative buckets. */
export interface RttHistogram {
  /** Bucket upper bounds, seconds, ascending (without +Inf). */
  le: number[];
  /** Cumulative counts per `le` (same length); observations above the last bound are `count − counts.at(-1)`. */
  counts: number[];
  count: number;
  /** Σ seconds. */
  sum: number;
}

/** Sent every 5 min; ops with < 200 observations are omitted. */
export interface RttCalibration {
  /** Window the deltas cover, ms (24 h, shorter right after a start). */
  windowMs: number;
  ops: Partial<Record<RttOp, RttHistogram>>;
}

export interface PaperVenueHealth {
  /** The origin accepts requests (worker listening, keys loaded). */
  up: boolean;
  /** Worker restarts since `start()`. */
  restarts: number;
  /** Implementation details for logs / `/healthz` (lag, late prints, queue depth…). */
  details?: Record<string, unknown>;
}

export type PaperVenueErrorCode =
  /** Same `opId` with another payload. */
  | "conflict"
  /** Withdraw above `min(cash, cash − pending) − reserved`. */
  | "insufficient"
  /** No such wallet (or it is closed). */
  | "unknown_wallet"
  /** A wallet for this address / account exists already (another `opId`). */
  | "exists"
  /** Not ready, restarting, or the RPC timed out. */
  | "unavailable"
  | "invalid";

export class PaperVenueError extends Error {
  override readonly name = "PaperVenueError";
  constructor(
    readonly code: PaperVenueErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface PaperVenueEvents {
  /** The worker died: these accounts' keys are gone until `recovered` (gate: "Paper venue restarting"). */
  suspended(accountIds: readonly string[]): void;
  /**
   * The restarted worker listens again with every key loaded. `listenAt`: engine wall clock (epoch ms, the core's
   * `now`) when the host received the worker's `recovered`; the recovery reconciliation finalizes only orders
   * submitted before it.
   */
  recovered(e: { accountIds: readonly string[]; listenAt: number }): void;
  /** `astra_paper_venue_up` 1 → 0 / 0 → 1. */
  down(): void;
  up(): void;
}

export interface PaperVenue {
  /** `null` until the first bind. */
  readonly origin: PaperOrigin | null;

  /** Starts the venue (non-blocking beyond the bind; the kernel runs it in parallel with the catalog load). */
  start(): Promise<void>;
  /** Resolves `true` once the origin accepts requests, `false` after `timeoutMs` (one shared wait). */
  ready(timeoutMs: number): Promise<boolean>;
  /** Registers an account's L2 key (and its wallet's owner); resolves on the worker's ack. Idempotent. */
  registerKey(key: PaperKey): Promise<void>;

  /** Ledger `init`: a new wallet with `initialCash` (paper account creation). */
  createWallet(op: PaperOp, w: { accountId: string; wallet: Address; initialCash: bigint }): Promise<PaperLedgerResult>;
  deposit(op: PaperOp, wallet: Address, amount: bigint): Promise<PaperLedgerResult>;
  /** Atomic: fails with `insufficient` unless `min(cash, cash − pending) − reserved ≥ amount` (reserved = open BUYs). */
  withdraw(op: PaperOp, wallet: Address, amount: bigint): Promise<PaperLedgerResult>;
  /** Account deleted: cancels the wallet's open orders, drops its keys, sets `paper_wallets.closed_at`. */
  closeWallet(wallet: Address): Promise<void>;

  balances(wallet: Address): Promise<PaperBalances>;
  positions(wallet: Address): Promise<VenuePosition[]>;
  /** The resolved ones of `conditionIds`; the worker leaves out those where the wallet holds nothing that pays. */
  redeemable(wallet: Address, conditionIds: readonly string[]): Promise<Set<string>>;
  /** Instant redeem (ledger `redeem`): `txHash` is always `null`. */
  redeem(wallet: Address, markets: readonly RedeemMarket[]): Promise<RedeemOutcome>;
  tokenBalances(wallet: Address, tokenIds: readonly string[]): Promise<Map<string, bigint>>;

  /**
   * Market data interest (open paper orders / positions / running paper bots), ref-counted per condition id; each
   * `retain` also sets the market's parameters.
   */
  retain(params: readonly PaperMarketParams[]): void;
  release(conditionIds: readonly string[]): void;
  /** New parameters of markets already known (catalog refresh, tick change, calibrated `D_itode`); interest unchanged. */
  marketParams(params: readonly PaperMarketParams[]): void;
  rttCalibration(snapshot: RttCalibration): void;

  health(): PaperVenueHealth;
  /** Subscribes; returns the unsubscribe. */
  on<K extends keyof PaperVenueEvents>(event: K, cb: PaperVenueEvents[K]): () => void;
  stop(): Promise<void>;
}
