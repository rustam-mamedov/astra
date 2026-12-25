/** Builders of engine state for the risk tests (micros everywhere). */
import type { BotRisk } from "@astra/shared";
import {
  emptyAccounting,
  type AccountRuntime,
  type BotState,
  type EngineOrder,
  type MarketRuntime,
  type PositionState,
  type TickSize,
} from "../../model.js";
import { TICK_MICROS } from "../../../venues/polymarket/amounts.js";
import type { LocationState } from "../../location-check.js";
import type { OrderIntent } from "../../strategy-sdk/types.js";
import { compileRiskLimits, type GateEnv, type RiskLimits } from "../gate.js";
import type { FeeParams } from "../reserves.js";

export const M = 1_000_000n;
export const NOW = 1_790_000_000_000;

export const CRYPTO_FEES: FeeParams = {
  feesEnabled: true,
  feeSchedule: { rate: 70_000n, exponent: 1, takerOnly: true, rebateRate: 200_000n },
};
export const NO_FEES: FeeParams = { feesEnabled: false, feeSchedule: null };

export function market(over: Partial<MarketRuntime> & { tick?: TickSize } = {}): MarketRuntime {
  const tick = over.tick ?? "0.01";
  return {
    id: "m1",
    seriesId: null,
    eventSlug: null,
    title: "Test market",
    category: "crypto",
    tokens: [
      { outcome: "Up", tokenId: "t-up" },
      { outcome: "Down", tokenId: "t-down" },
    ],
    negRisk: false,
    tickSize: TICK_MICROS[tick],
    minOrderSize: 5n * M,
    ...NO_FEES,
    takerDelayMs: 0,
    startDate: null,
    endDate: NOW + 3_600_000,
    status: "open",
    acceptingOrders: true,
    winningOutcome: null,
    ...over,
    tick,
  };
}

export const RISK: BotRisk = {
  stopLoss: { type: "percent", value: "20", action: "pause" },
  maxOrderUsd: "25",
  maxOpenPositions: 3,
  maxExposurePerMarket: { type: "usd", value: "50" },
};

export function bot(over: Partial<BotState> = {}): BotState {
  const acct = emptyAccounting();
  acct.cash = 100n * M;
  acct.capital = 100n * M;
  acct.peakCapital = 100n * M;
  return {
    id: "b1",
    name: "bot",
    accountId: "a1",
    strategyId: "s",
    strategyVersion: "1.0.0",
    status: "running",
    statusReason: null,
    errorMessage: null,
    archived: false,
    params: {},
    risk: RISK,
    marketSelection: ["m1"],
    halted: false,
    acct,
    positions: new Map(),
    orders: new Map(),
    reservedCash: 0n,
    reservedShares: new Map(),
    pendingCommand: 0n,
    nextClientSeq: 1,
    createdAt: NOW,
    startedAt: NOW,
    lastActiveAt: null,
    runtimeMs: 0,
    runningSince: NOW,
    ...over,
  };
}

let seq = 0;

export function order(over: Partial<EngineOrder> = {}): EngineOrder {
  seq++;
  return {
    id: `o${seq}`,
    clientSeq: seq,
    botId: "b1",
    accountId: "a1",
    marketId: "m1",
    tokenId: "t-up",
    outcome: "Up",
    side: "BUY",
    type: "LIMIT",
    tif: "GTC",
    postOnly: false,
    price: 500_000n,
    size: 10n * M,
    amount: null,
    negRisk: false,
    tick: "0.01",
    closing: false,
    expiration: 0,
    status: "open",
    statusBeforeCancel: null,
    rejectReason: null,
    exchangeOrderId: null,
    salt: null,
    signedTs: null,
    filled: 0n,
    filledAmount: 0n,
    filledFees: 0n,
    venueMatched: 0n,
    delayed: false,
    cancelQueued: false,
    reservedCash: 0n,
    reservedShares: 0n,
    createdAt: NOW,
    submittedAt: null,
    ackedAt: null,
    closedAt: null,
    tDecisionNs: 0n,
    tSentNs: null,
    tAckNs: null,
    ...over,
  };
}

export function position(over: Partial<PositionState> = {}): PositionState {
  return {
    id: `p-${over.tokenId ?? "t-up"}`,
    botId: "b1",
    accountId: "a1",
    marketId: "m1",
    tokenId: "t-up",
    outcome: "Up",
    shares: 10n * M,
    costBasis: 4n * M,
    realizedPnl: 0n,
    status: "open",
    payout: null,
    redeemStatus: "none",
    openedAt: NOW,
    closedAt: null,
    ...over,
  };
}

export function account(over: Partial<AccountRuntime> = {}): AccountRuntime {
  return {
    id: "a1",
    status: "connected",
    error: null,
    closedOnly: false,
    realCashEffective: 1_000n * M,
    apiKey: "k",
    wallet: "",
    kind: "live",
    suspended: false,
    ...over,
  };
}

export const limitBuy = (over: Partial<OrderIntent> = {}): OrderIntent =>
  ({ tokenId: "t-up", side: "BUY", type: "LIMIT", tif: "GTC", price: 500_000n, size: 10n * M, ...over }) as OrderIntent;
export const limitSell = (over: Partial<OrderIntent> = {}): OrderIntent => limitBuy({ side: "SELL", ...over });
export const marketBuy = (over: Partial<OrderIntent> = {}): OrderIntent =>
  ({ tokenId: "t-up", side: "BUY", type: "MARKET", tif: "FAK", price: 600_000n, amount: 5n * M, ...over }) as OrderIntent;
export const marketSell = (over: Partial<OrderIntent> = {}): OrderIntent =>
  ({ tokenId: "t-up", side: "SELL", type: "MARKET", tif: "FAK", price: 400_000n, size: 5n * M, ...over }) as OrderIntent;

/** A mutable gate environment: tests flip fields to fail one check at a time. */
export interface TestEnv extends GateEnv {
  bot: BotState;
  limits: RiskLimits;
  account: AccountRuntime | undefined;
  location: LocationState;
  markets: Map<string, MarketRuntime>;
  botMarkets: Set<string>;
  stale: Set<string>;
  marks: Map<string, bigint>;
  asks: Map<string, bigint>;
  backlogFull: boolean;
  /** Σ reserved of the other bots of the account. */
  otherBotsReserved: bigint;
  /** Calls per env method (to assert the gate stops at the first failure). */
  calls: Record<string, number>;
}

export function env(over: { bot?: BotState; market?: MarketRuntime } = {}): TestEnv {
  const m = over.market ?? market();
  const markets = new Map<string, MarketRuntime>();
  for (const t of m.tokens) markets.set(t.tokenId, m);
  const calls: Record<string, number> = {};
  const hit = (k: string) => {
    calls[k] = (calls[k] ?? 0) + 1;
  };
  const e: TestEnv = {
    bot: over.bot ?? bot(),
    limits: compileRiskLimits(RISK),
    account: account(),
    location: "allowed",
    markets,
    botMarkets: new Set([m.id]),
    stale: new Set(),
    marks: new Map(),
    asks: new Map(),
    backlogFull: false,
    otherBotsReserved: 0n,
    calls,
    now: () => NOW,
    market: (t) => (hit("market"), e.markets.get(t)),
    isBotMarket: (id) => (hit("isBotMarket"), e.botMarkets.has(id)),
    isStale: (t) => (hit("isStale"), e.stale.has(t)),
    mark: (t) => (hit("mark"), e.marks.get(t) ?? null),
    bestAsk: (t) => (hit("bestAsk"), e.asks.get(t) ?? null),
    persistBacklogFull: () => (hit("persistBacklogFull"), e.backlogFull),
    accountReservedCash: () => (hit("accountReservedCash"), e.bot.reservedCash + e.otherBotsReserved),
  };
  return e;
}
