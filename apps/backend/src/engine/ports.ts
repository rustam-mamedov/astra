/**
 * Contracts between the trading-core modules. Each module implements its port in its own
 * directory; `bots/` (BotRuntime / BotManager) and `kernel.ts` wire them. Everything on the engine thread is
 * synchronous on the hot path: no `await` on PG / Redis between a market event and an order write.
 */
import type { AccountKind } from "@astra/shared";
import type { RateLimitInfo } from "../venues/transport.js";
import type {
  Address,
  CancelResult,
  ClobCredentials,
  Hex,
  OrderBookSnapshot,
  OrderType,
  Side,
  SubmitResult,
  TickSize,
} from "../venues/types.js";
import type { VenueError } from "../venues/errors.js";
import type { MarketRuntime } from "./model.js";
import type { BookView } from "./strategy-sdk/types.js";

/* ================================================================ persistence */

/** Rows are full snapshots at enqueue time; money columns are bigint micros, times epoch ms. */
export type PersistRecord =
  | { kind: "bot.insert"; row: Record<string, unknown> }
  /** Partial update of `bots`; coalesced per id (later `set` keys win). */
  | { kind: "bot.update"; id: string; set: Record<string, unknown> }
  /** Upsert of an `orders` row by id (full row). */
  | { kind: "order"; row: Record<string, unknown> }
  /** Upsert of a `positions` row by id (full row). */
  | { kind: "position"; row: Record<string, unknown> }
  /** Insert of a `trades` row; on the fill unique index → update `settlement_status` / `tx_hash` only. */
  | { kind: "trade"; row: Record<string, unknown> }
  /** Insert of a `budget_ledger` row (`command_id` unique → no-op on conflict). */
  | { kind: "ledger"; row: Record<string, unknown> }
  /** Removes a `budget_ledger` row by id: a money command reverted after a dead letter (its row may have committed). */
  | { kind: "ledger.delete"; id: string }
  | { kind: "configVersion"; row: Record<string, unknown> }
  /** Upsert of `equity_points` by (bot_id, ts, resolution); `droppable` for intermediate 5 s points. */
  | { kind: "equity"; row: Record<string, unknown>; droppable?: boolean }
  /** `bot_logs` insert; DEBUG logs are droppable. */
  | { kind: "log"; row: Record<string, unknown>; droppable?: boolean }
  | { kind: "activity"; row: Record<string, unknown> }
  | { kind: "market"; row: Record<string, unknown> }
  | { kind: "series"; row: Record<string, unknown> }
  | { kind: "commandLog"; row: Record<string, unknown> }
  /** Upsert of the `system_state` singleton (`id = 1`): the kill switch. */
  | { kind: "systemState"; row: Record<string, unknown> }
  /** Upsert of a `redemptions` row by id. */
  | { kind: "redemption"; row: Record<string, unknown> }
  /** Insert of an `account_reconciliations` row. */
  | { kind: "reconciliation"; row: Record<string, unknown> };

export type PersistRecordKind = PersistRecord["kind"];

export type GroupOutcome = "committed" | "timeout" | "deadletter";

/**
 * Batching writer (io worker thread, own PG pool). `enqueue` never blocks and never throws on the hot path.
 * Records of one `group` (a command id) are committed in the same PG transaction (every batch takes all critical
 * records, `persist/buffer.ts`) unless one of them is dead-lettered;
 * `waitGroup` resolves when every record of the group is committed or dead-lettered.
 */
export interface PersistWriter {
  enqueue(rec: PersistRecord, group?: string): void;
  waitGroup(group: string, timeoutMs: number): Promise<GroupOutcome>;
  /** Critical (non-droppable) records not yet committed; > 100k → the risk gate refuses BUYs. */
  criticalBacklog(): number;
  /** Resolves when everything enqueued so far is committed (tests, shutdown). */
  flush(): Promise<void>;
  close(): Promise<void>;
}

/* ================================================================ rate limiter */

export type RateBucket = "order" | "cancel";
export type RateLane = "priority" | "normal";

export interface RateRequest {
  botId: string;
  bucket: RateBucket;
  /** Tokens: 1 per order / cancel id; a batch costs N. */
  cost: number;
  /** Cancels and closing SELLs go to the priority lane. */
  lane: RateLane;
  /** Epoch ms after which a queued request expires (`ORDER_QUEUE_TIMEOUT_MS`); `null` = never (cancels). */
  deadlineMs: number | null;
  /** Called synchronously when tokens are granted. */
  run(): void;
  /** Called when the request expired in the queue → the caller rejects with "rate limited". */
  expire(): void;
}

/** Per-account token buckets with weighted-fair round-robin between bots (one limiter per account). */
export interface AccountRateLimiter {
  /** Runs `req.run` now when tokens are available and nothing of the lane is queued, otherwise queues it. */
  request(req: RateRequest): void;
  /** Non-queuing take (e.g. risk-gate check 14 dry run). */
  tryAcquire(botId: string, bucket: RateBucket, cost: number): boolean;
  /** Venue `Poly-RateLimit-*` headers of a response of that bucket. */
  observe(bucket: RateBucket, info: RateLimitInfo): void;
  /** 429 with `Retry-After`: pauses every bucket for `ms`. */
  retryAfter(ms: number): void;
  /** Queued requests of a bot: cancels stay, the rest expire. */
  removeBot(botId: string): void;
  queued(bucket?: RateBucket): number;
  stop(): void;
}

/* ================================================================ execution */

export interface ExecutionAccountKeys {
  accountId: string;
  /** Signing key; sim accounts with non-hex fake keys pass a derived one. */
  privateKey: Hex;
  walletAddress: Address;
  signerAddress: Address;
  creds: ClobCredentials;
  /**
   * `paper` signs under `PAPER_CONTRACTS` and sends to `origin` (the paper venue on loopback); absent =
   * `live` (the pool's CLOB URL). An account never changes venue.
   */
  venue?: AccountKind;
  /** Paper only: the paper venue's CLOB URL. */
  origin?: string;
}

export interface SubmitIntent {
  clientOrderId: string;
  botId: string;
  accountId: string;
  tokenId: string;
  side: Side;
  /** "limit": price + size (shares); "market": price (worst) + amount (BUY USD / SELL shares). */
  kind: "limit" | "market";
  priceMicros: bigint;
  /** limit: shares; market: BUY USD / SELL shares. */
  sizeMicros: bigint;
  tif: OrderType;
  postOnly: boolean;
  negRisk: boolean;
  tick: TickSize;
  /** GTD unix seconds, 0 otherwise. */
  expiration: number;
  /** Monotonic ns of the decision (for the latency segments). */
  tDecisionNs: bigint;
}

/** Posted by the worker after signing + the journal `writeSync`, before the HTTP request. */
export interface SignedMsg {
  clientOrderId: string;
  orderHash: Hex;
  salt: number;
  /** Order `timestamp` field, ms. */
  signedTs: number;
  makerAmount: bigint;
  takerAmount: bigint;
}

export interface ExecTimings {
  tSignedNs: bigint;
  /** Request bytes handed to the socket. */
  tSentNs: bigint;
  tRespNs: bigint;
}

export type SubmitOutcome =
  | { clientOrderId: string; ok: true; result: SubmitResult }
  /**
   * The request failed as a whole, or the second copy of an order that was sent twice was refused.
   * `lost`: the order was sent and its outcome is unknown, so only the venue can tell (by order hash).
   */
  | { clientOrderId: string; ok: false; error: VenueError; lost: boolean };

export interface SubmitCallbacks {
  onSigned(msg: SignedMsg): void;
  onResult(outcomes: SubmitOutcome[], timings: ExecTimings, rateLimit: RateLimitInfo | null): void;
}

export interface CancelOutcome {
  ok: boolean;
  result: CancelResult | null;
  error: VenueError | null;
  rateLimit: RateLimitInfo | null;
  timings: ExecTimings;
}

export interface PrepareCallbacks {
  onPrepared(handle: string, msg: SignedMsg): void;
  onError(handle: string, error: Error): void;
}

/** Worker pool (or inline executor, `EXECUTION_MODE=inline`). Callbacks run on the engine thread. */
export interface ExecutionPool {
  setAccount(keys: ExecutionAccountKeys): void;
  removeAccount(accountId: string): void;
  /** One bot, ≤ 15 intents (a batch is one `POST /orders`). */
  submit(intents: readonly SubmitIntent[], cb: SubmitCallbacks): void;
  /** Cancel by exchange order ids (chunks of 60 are the caller's job). */
  cancel(accountId: string, botId: string, orderIds: readonly string[], cb: (o: CancelOutcome) => void): void;
  /** Re-sends the journaled signed body of `clientOrderId` (the outcome of the first send is unknown). */
  resend(accountId: string, botId: string, clientOrderId: string, cb: SubmitCallbacks): void;
  /** Pre-sign: the handle is valid ≤ 10 min; `submitPrepared` sends it (journaled at send time). */
  prepare(handle: string, intent: SubmitIntent, cb: PrepareCallbacks): void;
  submitPrepared(handle: string, intent: SubmitIntent, cb: SubmitCallbacks): boolean;
  /** Worker crash → recreated; in-flight clientOrderIds of the dead worker go `unknown`. */
  onWorkerLost(cb: (clientOrderIds: string[]) => void): void;
  inFlight(): number;
  close(): Promise<void>;
}

/* ================================================================ market data */

export interface BookListener {
  /** A token's book changed (book snapshot or price_change); `book` is a live view. */
  onBook(tokenId: string, marketId: string, book: BookView): void;
  onTrade(tokenId: string, marketId: string, price: bigint, size: bigint, side: Side, ts: number): void;
  onTickSize(tokenId: string, marketId: string, tick: TickSize): void;
  onMarketResolved(marketId: string, winningTokenId: string | null, ts: number): void;
  /** The feed of the token's shard went stale (`STALE_FEED_MS`) or recovered. */
  onStale(tokenId: string, stale: boolean): void;
  /** The token's mark price changed; called after `onBook` / `onTrade` of the same event. */
  onMark?(tokenId: string, marketId: string, mark: bigint): void;
}

/** One market WS subscription per token for all bots; ref-counted interest. */
export interface MarketDataHub {
  addListener(l: BookListener): void;
  /** Reference-counted: the first `retain` subscribes, the last `release` lingers then unsubscribes. */
  retain(tokenIds: readonly string[]): void;
  release(tokenIds: readonly string[]): void;
  book(tokenId: string): BookView | undefined;
  /** Mark price: mid if spread ≤ 0.10, else last trade, else previous mark. */
  mark(tokenId: string): bigint | null;
  isStale(tokenId: string): boolean;
  /** REST snapshot (`GET /book`) for tokens without a WS book. */
  fetchBook(tokenId: string): Promise<OrderBookSnapshot>;
  start(): void;
  stop(): Promise<void>;
}

export interface FeedValue {
  source: string;
  symbol: string;
  value: bigint;
  ts: number;
  receivedAt: number;
  stale: boolean;
}

export interface FeedListener {
  onFeed(v: FeedValue): void;
  onStale(source: string, symbol: string, stale: boolean): void;
}

/** PolyBolt + Binance, keyed by `"<source>/<channel>"` + symbol. */
export interface FeedHub {
  addListener(l: FeedListener): void;
  retain(source: string, symbol: string): void;
  release(source: string, symbol: string): void;
  get(source: string, symbol: string): FeedValue | undefined;
  start(): void;
  stop(): Promise<void>;
}

/** Markets and series the engine trades. */
export interface MarketCatalog {
  get(marketId: string): MarketRuntime | undefined;
  byToken(tokenId: string): MarketRuntime | undefined;
  /** Loads / refreshes a market from Gamma + CLOB (`/clob-markets`), upserting the DB row. */
  ensure(marketId: string): Promise<MarketRuntime>;
  /** The open market of the current window of a series, loading it when needed. */
  currentOfSeries(seriesId: string): Promise<MarketRuntime | null>;
}
