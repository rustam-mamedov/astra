import { z } from "zod";
import { DEC_RE, Dec, PERCENT_RE, parseDec, tryParseDec } from "./decimal.js";
import {
  AccountKindSchema,
  AccountStatusSchema,
  BotLogEventSchema,
  BotModeSchema,
  BotStatusSchema,
  LedgerTypeSchema,
  LogCategorySchema,
  LogLevelSchema,
  MarketStatusSchema,
  OrderSideSchema,
  OrderStatusSchema,
  OrderTypeSchema,
  PlatformSchema,
  PositionStatusSchema,
  SeveritySchema,
  StatusReasonSchema,
  TimeInForceSchema,
  TradeKindSchema,
  WalletTypeSchema,
} from "./enums.js";
import { TradingScheduleSchema } from "./schedule.js";

const iso = z.string(); // ISO-8601 timestamp

/** `Dec` that must be > 0. */
export const PositiveDec = Dec.refine((v) => (tryParseDec(v) ?? 0n) > 0n, "Must be greater than 0");

/**
 * Risk amount that is either USD (`Dec`) or a user-entered percent (`"20"` = 20%, at most 4 decimals).
 * Always > 0.
 */
function refineRiskAmount(v: { type: "percent" | "usd"; value: string }, ctx: z.RefinementCtx) {
  if (v.type === "percent" && !PERCENT_RE.test(v.value)) {
    ctx.addIssue({ code: "custom", path: ["value"], message: "At most 4 decimals" });
    return;
  }
  if (v.type === "usd" && !DEC_RE.test(v.value)) return; // reported by the `Dec` field itself
  if (DEC_RE.test(v.value) && parseDec(v.value) <= 0n) {
    ctx.addIssue({ code: "custom", path: ["value"], message: "Must be greater than 0" });
  }
  if (v.type === "percent" && parseDec(v.value, 4) > 1_000_000n) {
    ctx.addIssue({ code: "custom", path: ["value"], message: "Max 100%" });
  }
}

/** Fields of both account kinds. `realCash` is the on-chain USDC (live) or the virtual cash (paper). */
const accountBase = {
  id: z.string(),
  name: z.string(),
  platform: PlatformSchema,
  status: AccountStatusSchema,
  statusMessage: z.string().optional(),
  realCash: Dec,
  positionsValue: Dec,
  /** `realCash − Σ unsettled BUY fills + Σ unsettled SELL fills` (MATCHED/MINED; server-computed). */
  realCashEffective: Dec,
  /** `realCashEffective − Σ bot.cash` of the account's non-archived bots (server-computed). */
  unallocated: Dec,
  lastSyncedAt: iso,
  createdAt: iso,
  deleted: z.boolean().optional(),
};

export const LiveAccountSchema = z.object({
  ...accountBase,
  kind: z.literal(AccountKindSchema.enum.live),
  walletAddress: z.string(),
  walletType: WalletTypeSchema,
  signerAddress: z.string(),
  credentialsMasked: z.object({ privateKey: z.string(), relayerApiKey: z.string() }),
  approvalsOk: z.boolean(),
});
export type LiveAccount = z.infer<typeof LiveAccountSchema>;

/** Virtual money on the paper venue (DEC-047); its wallet, signer, credentials and approvals are never exposed. */
export const PaperAccountSchema = z.object({
  ...accountBase,
  kind: z.literal(AccountKindSchema.enum.paper),
  /** Σ virtual deposits, the starting balance included. */
  deposited: Dec,
  /** Σ virtual withdrawals. */
  withdrawn: Dec,
});
export type PaperAccount = z.infer<typeof PaperAccountSchema>;

export const AccountSchema = z.discriminatedUnion("kind", [LiveAccountSchema, PaperAccountSchema]);
export type Account = z.infer<typeof AccountSchema>;

export const isPaperAccount = (a: Pick<Account, "kind"> | null | undefined): a is PaperAccount => a?.kind === "paper";
export const isLiveAccount = (a: Pick<Account, "kind"> | null | undefined): a is LiveAccount => a?.kind === "live";

export const MarketSchema = z.object({
  id: z.string(),
  seriesId: z.string().optional(),
  /** The venue's event slug: the market's page is `polymarket.com/event/<eventSlug>`. */
  eventSlug: z.string().optional(),
  title: z.string(),
  category: z.string(),
  outcomes: z.array(z.string()),
  prices: z.record(z.string(), Dec),
  endDate: iso,
  status: MarketStatusSchema,
  winningOutcome: z.string().optional(),
  liquidity: Dec.optional(),
  volume24h: Dec.optional(),
  tickSize: Dec,
  minOrderSize: Dec,
  /**
   * How long the venue holds a marketable order on this market (paper fills simulate it): the current
   * `itode` delay, or a sports market's `seconds_delay` × 1000. Absent: no delay (or unknown).
   */
  takerDelayMs: z.number().int().nonnegative().optional(),
});
export type Market = z.infer<typeof MarketSchema>;

/** `value`: percent string for `type: "percent"` (`"20"` = 20%), USD `Dec` for `type: "usd"`. */
export const StopLossSchema = z
  .object({
    type: z.enum(["percent", "usd"]),
    value: Dec,
    action: z.enum(["pause", "stop_close"]),
  })
  .superRefine(refineRiskAmount);
export const ExposureLimitSchema = z
  .object({ type: z.enum(["percent", "usd"]), value: Dec })
  .superRefine(refineRiskAmount);
export type StopLoss = z.infer<typeof StopLossSchema>;
export const BotRiskSchema = z.object({
  /** `null` = no stop-loss (the bot trades until its budget runs out). Required: absent is invalid. */
  stopLoss: StopLossSchema.nullable(),
  maxOrderUsd: PositiveDec,
  maxOpenPositions: z.number().int().positive(),
  maxExposurePerMarket: ExposureLimitSchema,
  /**
   * Trading schedule: when the bot may open new positions. Stored / returned only when set. In a create
   * or settings input `null` turns it off and absent keeps the current one (a client that doesn't know the field
   * can't wipe it).
   */
  schedule: TradingScheduleSchema.nullable().optional(),
});
export type BotRisk = z.infer<typeof BotRiskSchema>;
/** Settings › default risk limits: never a schedule — schedules are per bot. */
export const DefaultRiskSchema = BotRiskSchema.omit({ schedule: true });
export type DefaultRisk = z.infer<typeof DefaultRiskSchema>;

export const BotMetricsSchema = z.object({
  capital: Dec,
  peakCapital: Dec,
  cash: Dec,
  /** Cash reserved by open BUY orders. */
  reserved: Dec,
  /** `cash − reserved`: what can be withdrawn or spent (Withdraw "Max"). */
  freeCash: Dec,
  /** Payout of resolved winning positions not yet redeemed on-chain. */
  pendingRedemption: Dec,
  positionsValue: Dec,
  equity: Dec,
  realizedPnl: Dec,
  unrealizedPnl: Dec,
  totalPnl: Dec,
  /** Fraction, not percent: `"0.123456"` = 12.35%. */
  roi: Dec,
  maxDrawdownUsd: Dec,
  /** Fraction. */
  maxDrawdownPct: Dec,
  /** Fraction. */
  winRate: Dec,
  tradesCount: z.number().int(),
  closedPositionsCount: z.number().int(),
  avgTradePnl: Dec,
  feesPaid: Dec,
  pnlToday: Dec,
  /** Open positions of the bot (status `open`), incl. those awaiting resolution. */
  openPositions: z.number().int(),
  /** Open positions whose market is `closed` (trading halted, awaiting resolution). */
  awaitingResolution: z.number().int(),
  /** Open orders (status `open` / `partially_filled`). */
  openOrders: z.number().int(),
});
export type BotMetrics = z.infer<typeof BotMetricsSchema>;

export const BotSchema = z.object({
  id: z.string(),
  name: z.string(),
  accountId: z.string(),
  strategyId: z.string(),
  strategyVersion: z.string(),
  mode: BotModeSchema,
  /** "Promote to live": the paper bot this one was cloned from (`bots.promoted_from`). */
  promotedFrom: z.object({ id: z.string(), name: z.string() }).optional(),
  marketIds: z.array(z.string()),
  params: z.record(z.string(), z.unknown()),
  risk: BotRiskSchema,
  status: BotStatusSchema,
  statusReason: StatusReasonSchema.optional(),
  errorMessage: z.string().optional(),
  archived: z.boolean(),
  metrics: BotMetricsSchema,
  createdAt: iso,
  startedAt: iso.optional(),
  lastActiveAt: iso.optional(),
  runtimeSec: z.number(),
});
export type Bot = z.infer<typeof BotSchema>;

export const PositionSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  botId: z.string().nullable(),
  marketId: z.string(),
  outcome: z.string(),
  shares: Dec,
  avgPrice: Dec,
  /** Exact cost of the open shares, fees included (`avgPrice` is it divided by `shares`, rounded). Server only. */
  costBasis: Dec.optional(),
  currentPrice: Dec,
  status: PositionStatusSchema,
  realizedPnl: Dec,
  unrealizedPnl: Dec,
  openedAt: iso,
  closedAt: iso.optional(),
});
export type Position = z.infer<typeof PositionSchema>;

export const OrderSchema = z.object({
  id: z.string(),
  botId: z.string(),
  marketId: z.string(),
  outcome: z.string(),
  side: OrderSideSchema,
  type: OrderTypeSchema,
  timeInForce: TimeInForceSchema,
  price: Dec,
  size: Dec,
  filled: Dec,
  /** USD amount of a MARKET BUY. */
  amount: Dec.optional(),
  status: OrderStatusSchema,
  rejectReason: z.string().optional(),
  createdAt: iso,
});
export type Order = z.infer<typeof OrderSchema>;

/**
 * A fill or a settlement. The money fields (`amount`, `fee`, `realizedPnl`), `kind` and `ts` never change after
 * the row is written, so a repeated `trade` event does not change the trades `summary` (clients dedupe by id).
 */
export const TradeSchema = z.object({
  id: z.string(),
  botId: z.string(),
  orderId: z.string().optional(),
  marketId: z.string(),
  outcome: z.string(),
  kind: TradeKindSchema,
  side: OrderSideSchema.optional(),
  price: Dec,
  shares: Dec,
  amount: Dec,
  fee: Dec,
  realizedPnl: Dec.optional(),
  ts: iso,
});
export type Trade = z.infer<typeof TradeSchema>;

export const BudgetLedgerEntrySchema = z.object({
  id: z.string(),
  botId: z.string(),
  type: LedgerTypeSchema,
  amount: Dec,
  capitalAfter: Dec,
  ts: iso,
});
export type BudgetLedgerEntry = z.infer<typeof BudgetLedgerEntrySchema>;

export const EquityPointSchema = z.object({
  botId: z.string(),
  ts: iso,
  equity: Dec,
  capital: Dec,
});
export type EquityPoint = z.infer<typeof EquityPointSchema>;

export const BotLogSchema = z.object({
  id: z.string(),
  botId: z.string(),
  ts: iso,
  level: LogLevelSchema,
  category: LogCategorySchema,
  message: z.string(),
  context: z.record(z.string(), z.unknown()).optional(),
  /** Structured marker type (`bot_logs.event`); reason / amount live in `context`. */
  event: BotLogEventSchema.optional(),
});
export type BotLog = z.infer<typeof BotLogSchema>;

export const SystemStateSchema = z.object({
  killSwitch: z.object({ activatedAt: iso, closePositions: z.boolean() }).nullable(),
  /** Default risk limits prefilled into the new-bot wizard. */
  defaultRisk: DefaultRiskSchema,
  /** IANA timezone of the user (`settings.timezone`): "today" boundaries, notification dedupe. */
  timezone: z.string(),
  /** Paper venue enabled on the engine (`PAPER_ENABLED`). */
  paperEnabled: z.boolean().optional(),
  /** Taker delay of `itode` markets and where the value comes from. */
  takerDelayMs: z.number().int().nonnegative().optional(),
  takerDelaySource: z.enum(["config", "calibrated"]).optional(),
});
export type SystemState = z.infer<typeof SystemStateSchema>;

export const NotificationSchema = z.object({
  id: z.string(),
  ts: iso,
  severity: SeveritySchema,
  title: z.string(),
  message: z.string(),
  link: z.string().optional(),
  read: z.boolean(),
});
export type Notification = z.infer<typeof NotificationSchema>;

/** Activity feed item: derived from bot logs (INFO+ of SYSTEM/TRADE/RISK/CONFIG/BALANCE) and the ledger. */
export const ActivityItemSchema = z.object({
  id: z.string(),
  ts: iso,
  botId: z.string(),
  kind: z.enum(["system", "trade", "risk", "config", "balance", "ledger", "error"]),
  message: z.string(),
  /** Mode of the bot; the client routes the item to its scope. Absent means `live`. */
  mode: BotModeSchema.optional(),
});
export type ActivityItem = z.infer<typeof ActivityItemSchema>;
