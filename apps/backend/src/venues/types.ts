import type { VenueError } from "./errors.js";

/**
 * Venue domain types. Internal to the backend — not in `@astra/shared`.
 * Every money / size / price field is a `bigint` in micros (scale 6, `ONE = 1_000_000n`); prices are
 * per-share in micros (0.52 → `520_000n`). Reference prices (feeds) use `REF_SCALE` (8).
 */

export type Hex = `0x${string}`;
export type Address = Hex;

export type Side = "BUY" | "SELL";
export type OrderType = "GTC" | "GTD" | "FOK" | "FAK";
export type TickSize = "0.1" | "0.01" | "0.005" | "0.0025" | "0.001" | "0.0001";
export const TICK_SIZES: readonly TickSize[] = ["0.1", "0.01", "0.005", "0.0025", "0.001", "0.0001"];

/** CLOB `signatureType`. Only `DEPOSIT_WALLET` is supported; the rest are recognised and rejected. */
export const SIGNATURE_TYPE = { EOA: 0, POLY_PROXY: 1, GNOSIS_SAFE: 2, DEPOSIT_WALLET: 3 } as const;
export type SignatureType = (typeof SIGNATURE_TYPE)[keyof typeof SIGNATURE_TYPE];

/** Fee exponents the fee formula accepts: a small non-negative integer (the venue uses 1). */
export function isFeeExponent(e: number): boolean {
  return Number.isInteger(e) && e >= 0 && e <= 8;
}

export interface FeeSchedule {
  /** Taker fee rate, micros (0.07 → 70_000n). */
  rate: bigint;
  exponent: number;
  takerOnly: boolean;
  /** Maker rebate share of taker fees, micros. */
  rebateRate: bigint;
}

export interface VenueToken {
  tokenId: string;
  outcome: string;
}

export interface VenueMarket {
  conditionId: Hex;
  question: string;
  slug: string;
  eventSlug: string | null;
  seriesSlug: string | null;
  /** Index 0 = Yes / Up (Gamma order). */
  tokens: VenueToken[];
  negRisk: boolean;
  tickSize: TickSize;
  /** `orderMinSize` as reported, micros of shares. */
  minOrderSize: bigint;
  acceptingOrders: boolean;
  closed: boolean;
  /** Unix ms; `null` when the venue did not report it. */
  startDate: number | null;
  endDate: number | null;
  feesEnabled: boolean;
  feeSchedule: FeeSchedule | null;
  /** Taker delay (sports), seconds. */
  secondsDelay: number;
}

export interface MarketQuery {
  slugs?: string[];
  conditionIds?: string[];
  eventSlug?: string;
  /** Omitted = open and closed markets alike. */
  closed?: boolean;
  limit?: number;
}

export interface SeriesRef {
  seriesId: string;
  eventSlugPrefix: string;
  intervalSec: number;
}

export interface BookLevel {
  price: bigint;
  size: bigint;
}

export interface OrderBookSnapshot {
  assetId: string;
  market: Hex;
  /** Best first: bids descending, asks ascending. */
  bids: BookLevel[];
  asks: BookLevel[];
  hash: string | null;
  /** Venue timestamp, ms. */
  timestamp: number;
  tickSize: TickSize | null;
  minOrderSize: bigint | null;
}

export type VenueOrderStatus = "live" | "matched" | "delayed" | "unmatched" | "cancelled" | "unknown";

export interface VenueOrder {
  id: Hex;
  status: VenueOrderStatus;
  rawStatus: string;
  market: Hex;
  assetId: string;
  side: Side;
  price: bigint;
  originalSize: bigint;
  sizeMatched: bigint;
  orderType: OrderType | null;
  /** CLOB api key that placed the order. */
  owner: string;
  makerAddress: Address;
  outcome: string | null;
  /** Unix ms. */
  createdAt: number;
  /** Unix seconds, 0 = none. */
  expiration: number;
  associateTrades: string[];
}

export type VenueTradeStatus = "MATCHED" | "MINED" | "CONFIRMED" | "RETRYING" | "FAILED";

export interface VenueMakerOrder {
  orderId: Hex;
  owner: string;
  makerAddress: Address;
  assetId: string;
  matchedAmount: bigint;
  /** Execution price, half-even to micros; `priceRaw` is the venue text (may carry more decimals). */
  price: bigint;
  priceRaw: string;
  side: Side | null;
  outcome: string | null;
  feeRateBps: number | null;
}

export interface VenueTrade {
  id: string;
  takerOrderId: Hex;
  market: Hex;
  assetId: string;
  side: Side;
  size: bigint;
  /** Half-even to micros; `priceRaw` is the venue text. */
  price: bigint;
  priceRaw: string;
  feeRateBps: number;
  status: VenueTradeStatus;
  /** Unix ms. */
  matchTime: number;
  lastUpdate: number | null;
  outcome: string | null;
  owner: string;
  makerAddress: Address;
  traderSide: "TAKER" | "MAKER";
  makerOrders: VenueMakerOrder[];
  transactionHash: Hex | null;
  bucketIndex: number | null;
}

/** The wire object under `order` in `POST /order`; key order matches the reference client. */
export interface OrderWire {
  builder: Hex;
  expiration: string;
  maker: Address;
  makerAmount: string;
  metadata: Hex;
  salt: number;
  side: Side;
  signature: Hex;
  signatureType: SignatureType;
  signer: Address;
  takerAmount: string;
  timestamp: string;
  tokenId: string;
}

export interface SignedOrder {
  /** EIP-712 hash of the order = the venue `orderID`, known before submit. */
  orderHash: Hex;
  order: OrderWire;
  orderType: OrderType;
  postOnly: boolean;
  makerAmount: bigint;
  takerAmount: bigint;
}

export interface SubmitResult {
  ok: boolean;
  orderId: Hex | null;
  status: "live" | "matched" | "delayed" | "unmatched" | null;
  makingAmount: bigint | null;
  takingAmount: bigint | null;
  tradeIds: string[];
  transactionHashes: Hex[];
  errorMsg: string;
  /** Normalised venue error when `ok` is false. */
  error: VenueError | null;
}

export interface CancelResult {
  canceled: string[];
  notCanceled: Record<string, string>;
}

export interface ClobCredentials {
  apiKey: string;
  secret: string;
  passphrase: string;
}

export interface VenueBalances {
  /** pUSD on the wallet, micros. */
  cash: bigint;
}

export interface VenuePosition {
  assetId: string;
  conditionId: Hex;
  size: bigint;
  avgPrice: bigint;
  curPrice: bigint;
  currentValue: bigint;
  outcome: string;
  outcomeIndex: number;
  redeemable: boolean;
  negRisk: boolean;
  slug: string | null;
  endDate: string | null;
}

export interface ApprovalsState {
  /** `pUSD.allowance(wallet, exchange) > 0` per exchange. */
  collateral: Record<"exchange" | "negRiskExchange", bigint>;
  /** `CTF.isApprovedForAll(wallet, X)`. */
  ctf: Record<"exchange" | "negRiskExchange" | "ctfAdapter" | "negRiskAdapter", boolean>;
  ok: boolean;
}

/* ---------------------------------------------------------------- accounts */

/** What the owner enters (test connection, create, update credentials). */
export interface AccountSecrets {
  walletAddress: string;
  /** With or without `0x`. */
  privateKey: string;
  relayerApiKey: string;
}

export type ConnectionStepName = "signer" | "wallet" | "clob" | "relayer" | "approvals";
export type ConnectionStepState = "running" | "ok" | "warning" | "error";
export type StepCb = (step: ConnectionStepName, state: ConnectionStepState, message?: string) => void;

/** Everything a successful test connection proved; the CLOB credentials are secret. */
export interface VerifiedAccount {
  walletAddress: Address;
  walletType: "DEPOSIT_WALLET";
  signerAddress: Address;
  clobCreds: ClobCredentials;
  cash: bigint;
  positionsValue: bigint;
  approvalsOk: boolean;
}

export type VerifyOutcome =
  { ok: true; account: VerifiedAccount } | { ok: false; failedStep: ConnectionStepName; error: string };

export interface VerifyOptions {
  /**
   * Extra check of the wallet step (existing account, wallet already connected): returns the error text or `null`.
   * Runs after the wallet type is known, before the CLOB step.
   */
  checkWallet?: (wallet: Address) => Promise<string | null>;
  signal?: AbortSignal;
}

/** Decrypted credentials of a stored account (live only in the engine memory). */
export interface AccountCredentials {
  walletAddress: Address;
  signerAddress: Address;
  privateKey: Hex;
  relayerApiKey: string;
  clobCreds: ClobCredentials;
}

/**
 * An opened account. Implementations keep the signer and the keys in private fields: `toJSON` / inspection
 * show only the account id and the wallet.
 */
export interface AccountHandle {
  readonly accountId: string;
  readonly walletAddress: Address;
  readonly signerAddress: Address;
  /** CLOB api key id (not secret: it is the `owner` of the account's orders). */
  readonly apiKey: string;
}

export interface HeartbeatReply {
  /** `false` when the venue answered 400 with the id it expects instead. */
  accepted: boolean;
  heartbeatId: string;
}

/**
 * The account part of `VenueAdapter`. `heartbeat` takes the chain id explicitly: the chain itself
 * (interval, retries, back-off) is engine logic, identical for every venue.
 */
export interface AccountVenue {
  readonly venue: "polymarket" | "sim" | "paper";
  verifyAccount(input: AccountSecrets, onStep: StepCb, opts?: VerifyOptions): Promise<VerifyOutcome>;
  /** `approvalsOk` seeds the sim venue after a restart; the live venue reads the chain. */
  open(accountId: string, creds: AccountCredentials, state: { approvalsOk: boolean }): AccountHandle;
  close(handle: AccountHandle): void;
  balances(handle: AccountHandle): Promise<VenueBalances>;
  positions(handle: AccountHandle): Promise<VenuePosition[]>;
  approvals(handle: AccountHandle): Promise<ApprovalsState>;
  /** `true` when the CLOB put the account into close-only mode. */
  closedOnly(handle: AccountHandle): Promise<boolean>;
  setupApprovals(handle: AccountHandle): Promise<void>;
  heartbeat(handle: AccountHandle, heartbeatId: string): Promise<HeartbeatReply>;
  /** Derives the CLOB credentials again (after an L2 `401`). */
  deriveCreds(handle: AccountHandle): Promise<ClobCredentials>;
  /** Markets among `conditionIds` whose payouts are final (live: `CTF.payoutDenominator > 0`). */
  redeemable(handle: AccountHandle, conditionIds: readonly string[]): Promise<Set<string>>;
  /**
   * Redeems the wallet's positions of resolved markets in one transaction (live: one Relayer batch of
   * `redeemPositions` calls; waits `RELAYER_WAIT.redeem`). `onSubmitted` gets the Relayer transaction id as soon
   * as it is known. Throws when the transaction failed or its outcome is unknown.
   */
  redeem(
    handle: AccountHandle,
    markets: readonly RedeemMarket[],
    onSubmitted: (txId: string) => void,
  ): Promise<RedeemOutcome>;
  /** Outcome token balances of the wallet (shares, micros). */
  tokenBalances(handle: AccountHandle, tokenIds: readonly string[]): Promise<Map<string, bigint>>;
  /** Waits for a redeem submitted before a restart (its Relayer transaction id); throws when it failed. */
  redeemWait(handle: AccountHandle, txId: string): Promise<RedeemOutcome>;
}

export interface RedeemMarket {
  conditionId: string;
  negRisk: boolean;
}

export interface RedeemOutcome {
  txHash: string | null;
  /** pUSD the wallet received (live: `Transfer` logs of the receipt); `null` when unknown. */
  payout: bigint | null;
}
