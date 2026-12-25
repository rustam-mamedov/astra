import { z } from "zod";
import { DEC_RE, inInt8, OUT_OF_RANGE, parseDec, type Dec } from "./decimal.js";
import type {
  Account,
  ActivityItem,
  Bot,
  BotLog,
  BotRisk,
  DefaultRisk,
  BudgetLedgerEntry,
  EquityPoint,
  Market,
  Notification,
  Order,
  Position,
  SystemState,
  Trade,
} from "./entities.js";
import { BotRiskSchema, PositiveDec } from "./entities.js";
import type {
  BotLogEvent,
  LogCategory,
  LogLevel,
  OrderStatus,
  Period,
  PositionStatus,
  Scope,
  StatusReason,
  WalletType,
} from "./enums.js";
import type { BotGroup, GroupParam } from "./groups.js";
import type { Page } from "./http.js";
import type { StrategyManifest } from "./strategy.js";

/* ---------------------------------------------------------------- common */

/**
 * Money mutations (create bot, top up, withdraw, archive, close position) carry an idempotency key:
 * one uuid per dialog opening, sent as `Idempotency-Key`. Retries reuse the same key.
 */
export interface IdempotentOpts {
  idempotencyKey: string;
}

/* ---------------------------------------------------------------- auth */

export interface Session {
  username: string;
}
export interface AuthApi {
  /** `timezone` — IANA name of the browser, saved into settings. */
  login(username: string, password: string, timezone: string): Promise<Session>;
  logout(): Promise<void>;
  /** Current session or `null` when not logged in. */
  me(): Promise<Session | null>;
}

/* ---------------------------------------------------------------- accounts */

export const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const PRIVATE_KEY_RE = /^(0x)?[0-9a-fA-F]{64}$/;

export const AccountCredentialsInputSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(40),
  platform: z.literal("polymarket"),
  walletAddress: z.string().trim().regex(EVM_ADDRESS_RE, "Must be 0x followed by 40 hex characters"),
  privateKey: z.string().trim().min(1, "Signer private key is required").max(200),
  relayerApiKey: z.string().trim().min(1, "Relayer API key is required").max(200),
});
export type AccountCredentialsInput = z.infer<typeof AccountCredentialsInputSchema>;

export const CONNECTION_STEPS = ["signer", "wallet", "clob", "relayer", "approvals"] as const;
export type ConnectionStep = (typeof CONNECTION_STEPS)[number];
export const CONNECTION_STEP_LABELS: Record<ConnectionStep, string> = {
  signer: "Signer key",
  wallet: "Wallet",
  clob: "CLOB API",
  relayer: "Relayer API",
  approvals: "Trading approvals",
};
export type ConnectionStepState = "pending" | "running" | "ok" | "warning" | "error";
export interface ConnectionProgress {
  step: ConnectionStep;
  state: ConnectionStepState;
  message?: string;
}
export interface TestConnectionResult {
  ok: boolean;
  /** Token that must be passed to create/updateCredentials; proves the check succeeded (10 min, single use). */
  verificationId?: string;
  failedStep?: ConnectionStep;
  error?: string;
  walletAddress?: string;
  walletType?: WalletType;
  signerAddress?: string;
  cash?: Dec;
  positionsValue?: Dec;
  approvalsOk?: boolean;
}

/* Paper accounts. Amounts are USD decimal strings (`Dec`); both the api and the engine check the ranges. */
export const PAPER_INITIAL_DEFAULT = "10000";
export const PAPER_INITIAL_MIN = "1";
export const PAPER_INITIAL_MAX = "10000000";
export const PAPER_TRANSFER_MIN = "0.01";
export const PAPER_TRANSFER_MAX = "10000000";
export const PAPER_ACCOUNTS_MAX = 20;

export const CreatePaperAccountInputSchema = z.object({
  name: z.string().trim().min(1).max(40),
  initialBalance: PositiveDec,
});
export type CreatePaperAccountInput = z.infer<typeof CreatePaperAccountInputSchema>;

export const PaperTransferInputSchema = z.object({ amount: PositiveDec });
export type PaperTransferInput = z.infer<typeof PaperTransferInputSchema>;

const usdLabel = (v: string) => `$${Number(v).toLocaleString("en-US")}`;
/** Range check of a paper amount (api, engine and forms share the text); `undefined` = ok or not a `Dec`. */
export function paperAmountError(amount: string, what: "initial" | "transfer"): string | undefined {
  if (!DEC_RE.test(amount.trim())) return undefined;
  const [lo, hi] =
    what === "initial" ? [PAPER_INITIAL_MIN, PAPER_INITIAL_MAX] : [PAPER_TRANSFER_MIN, PAPER_TRANSFER_MAX];
  const v = parseDec(amount.trim());
  if (v >= parseDec(lo) && v <= parseDec(hi)) return undefined;
  const label = what === "initial" ? "Starting balance" : "Amount";
  return `${label} must be between ${usdLabel(lo)} and ${usdLabel(hi)}`;
}

export const PAPER_LEDGER_LIMIT_DEFAULT = 50;
export const PAPER_LEDGER_LIMIT_MAX = 100;
export const PAPER_LEDGER_KINDS = ["init", "deposit", "withdraw", "redeem"] as const;
export type PaperLedgerKind = (typeof PAPER_LEDGER_KINDS)[number];
export interface PaperLedgerEntry {
  id: string;
  kind: PaperLedgerKind;
  /** Signed: + init/deposit/redeem, − withdraw. */
  amount: Dec;
  ts: string;
}

export interface PaperAccountsApi {
  /** Idempotent by key (a retry with another payload is a 409). */
  create(input: CreatePaperAccountInput, opts: IdempotentOpts): Promise<Account>;
  deposit(id: string, input: PaperTransferInput, opts: IdempotentOpts): Promise<Account>;
  /** At most the account's `unallocated`. */
  withdraw(id: string, input: PaperTransferInput, opts: IdempotentOpts): Promise<Account>;
  ledger(id: string, cursor?: string, limit?: number): Promise<Page<PaperLedgerEntry>>;
}

export interface AccountsApi {
  list(): Promise<Account[]>;
  get(id: string): Promise<Account>;
  isNameAvailable(name: string, excludeId?: string): Promise<boolean>;
  /** Runs the `CONNECTION_STEPS` check. Progress is streamed through `onProgress` (NDJSON over HTTP). */
  testConnection(
    input: AccountCredentialsInput,
    onProgress: (p: ConnectionProgress) => void,
    opts?: { accountId?: string },
  ): Promise<TestConnectionResult>;
  create(input: AccountCredentialsInput, verificationId: string): Promise<Account>;
  updateCredentials(id: string, input: AccountCredentialsInput, verificationId: string): Promise<Account>;
  setupApprovals(id: string): Promise<Account>;
  rename(id: string, name: string): Promise<Account>;
  sync(id: string): Promise<Account>;
  delete(id: string): Promise<void>;
  unattributedPositions(id: string): Promise<Position[]>;
}

/* ---------------------------------------------------------------- strategies & markets */

export interface StrategySummary {
  strategy: StrategyManifest;
  activeBots: number;
  totalBots: number;
  totalPnl: Dec;
  /** Fraction. */
  roi: Dec;
}
export interface StrategiesApi {
  /** Bot counts and P&L over the bots of `scope` (default `live`). */
  list(scope?: Scope): Promise<StrategySummary[]>;
  get(id: string, scope?: Scope): Promise<StrategySummary>;
}
export interface MarketsQuery {
  /** Market ids or series ids (a bot selects series; a series id matches all its markets). */
  ids?: string[];
  strategyId?: string;
}
export interface MarketsApi {
  list(q?: MarketsQuery): Promise<Market[]>;
}

/* ---------------------------------------------------------------- bots */

/** A positive money amount typed by the user (budget, top up, withdraw): a `Dec` string > 0. */
export const AmountInputSchema = z
  .string({ error: "Enter an amount" })
  .trim()
  .min(1, "Enter an amount")
  .regex(DEC_RE, "Enter an amount with at most 6 decimals")
  .refine((v) => !DEC_RE.test(v) || parseDec(v) > 0n, "Must be greater than $0")
  .refine(inInt8(DEC_RE, 6), OUT_OF_RANGE);

export const CreateBotInputSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(48),
  accountId: z.string().min(1, "Select an account"),
  initialBudget: AmountInputSchema,
  strategyId: z.string().min(1, "Select a strategy"),
  marketIds: z.array(z.string()),
  params: z.record(z.string(), z.unknown()),
  risk: BotRiskSchema,
  /** "Promote to live": id of the paper bot the wizard cloned (stored, not validated by the manifest). */
  promotedFrom: z.string().min(1).max(128).optional(),
});
export type CreateBotInput = z.infer<typeof CreateBotInputSchema>;

export interface BotSettingsInput {
  params: Record<string, unknown>;
  marketIds: string[];
  risk: BotRisk;
}

export type StopMode = "pause" | "close";

/** Start / resume while the kill switch is active require explicit confirmation. */
export interface KillSwitchConfirmOpts {
  confirmKillSwitch?: boolean;
}

export interface BotLogsQuery {
  levels?: LogLevel[];
  categories?: LogCategory[];
  /** Case-insensitive substring over the message AND the JSON of `context` (see `logMatchesSearch`). */
  search?: string;
  period?: Period;
  cursor?: string;
  limit?: number;
}
/** `fill` = fills only; `settlement` = resolutions and redeems. Omitted = every kind. */
export type TradeKindFilter = "fill" | "settlement";
export const TRADE_KIND_FILTERS: readonly TradeKindFilter[] = ["fill", "settlement"];

export interface BotTradesQuery {
  cursor?: string;
  limit?: number;
  period?: Period;
  /** Server-side: `total`, `summary` and the export cover only trades of this kind. */
  kind?: TradeKindFilter;
}

/** The trades `kind` filter rule, shared by the server, the mock and live-event patching. */
export function tradeMatchesKind(t: Pick<Trade, "kind">, kind: TradeKindFilter | undefined): boolean {
  if (!kind) return true;
  return kind === "fill" ? t.kind === "fill" : t.kind !== "fill";
}

/** The logs `search` rule: case-insensitive substring of the message or of `JSON.stringify(context)`. */
export function logMatchesSearch(l: Pick<BotLog, "message" | "context">, search: string | undefined): boolean {
  const q = search?.trim().toLowerCase();
  if (!q) return true;
  if (l.message.toLowerCase().includes(q)) return true;
  return l.context ? JSON.stringify(l.context).toLowerCase().includes(q) : false;
}
/** Totals over ALL trades matching the query (not just the returned page). */
export interface TradesSummary {
  count: number;
  volume: Dec;
  fees: Dec;
  realizedPnl: Dec;
}
export interface TradesPage extends Page<Trade> {
  summary: TradesSummary;
}
export interface BotOrdersQuery {
  /** `open` = `open` | `partially_filled`; `history` = every other status (filled, cancelled, rejected, expired). */
  scope: "open" | "history";
  statuses?: OrderStatus[];
  cursor?: string;
  limit?: number;
}
export type BotExportKind = "trades.csv" | "logs.json" | "logs.csv";
/** Filters of an export: the logs filters without paging (logs.*) and the trade kind (trades.csv). */
export type BotExportQuery = Omit<BotLogsQuery, "cursor" | "limit"> & { tradeKind?: TradeKindFilter };

export interface BotsApi {
  list(opts?: { includeArchived?: boolean }): Promise<Bot[]>;
  get(id: string): Promise<Bot>;
  isNameAvailable(name: string, excludeId?: string): Promise<boolean>;
  /** `groupId`: the group the new bot joins — beside `input`, which the engine owns. */
  create(
    input: CreateBotInput,
    opts: { start: boolean; groupId?: string | undefined } & IdempotentOpts & KillSwitchConfirmOpts,
  ): Promise<Bot>;
  start(id: string, opts?: KillSwitchConfirmOpts): Promise<Bot>;
  pause(id: string): Promise<Bot>;
  resume(id: string, opts?: KillSwitchConfirmOpts): Promise<Bot>;
  stop(id: string, mode: StopMode): Promise<Bot>;
  rename(id: string, name: string): Promise<Bot>;
  updateSettings(id: string, input: BotSettingsInput): Promise<Bot>;
  topUp(id: string, amount: Dec, opts: IdempotentOpts): Promise<Bot>;
  withdraw(id: string, amount: Dec, opts: IdempotentOpts): Promise<Bot>;
  /** Withdraws the remaining free cash (optionally) and archives — one atomic command. */
  archive(id: string, opts: { withdrawRemaining: boolean } & IdempotentOpts): Promise<Bot>;
  unarchive(id: string): Promise<Bot>;
  closePosition(botId: string, positionId: string, opts: IdempotentOpts): Promise<void>;
  cancelOrder(botId: string, orderId: string): Promise<void>;
  positions(id: string, q?: { status?: PositionStatus }): Promise<Position[]>;
  orders(id: string, q: BotOrdersQuery): Promise<Page<Order>>;
  trades(id: string, q: BotTradesQuery): Promise<TradesPage>;
  logs(id: string, q: BotLogsQuery): Promise<Page<BotLog>>;
  ledger(id: string): Promise<BudgetLedgerEntry[]>;
  equity(id: string, period: Period): Promise<EquityPoint[]>;
  /** URL of a server-side streamed export. Synchronous: only builds the URL. */
  exportUrl(id: string, kind: BotExportKind, q?: BotExportQuery): string;
}

/* ---------------------------------------------------------------- overview & leaderboard */

export interface AggregatedEquityPoint {
  ts: string;
  equity: Dec;
  capital: Dec;
}

/** Chart marker built from the structured `bot_logs.event` field, not from log text. */
export interface BotMarker {
  /** Id of the underlying `bot_logs` row. */
  id: string;
  botId: string;
  ts: string;
  kind: BotLogEvent;
  reason?: StatusReason;
  amount?: Dec;
}

/**
 * Every aggregate covers the bots of one `scope` (default `live`); equity and activity also of one `group`
 * (omitted = every group). Markers take the bots themselves (`botIds`).
 */
export interface OverviewApi {
  equity(period: Period, scope?: Scope, group?: GroupParam): Promise<AggregatedEquityPoint[]>;
  activity(q?: { limit?: number; cursor?: string; scope?: Scope; group?: GroupParam }): Promise<Page<ActivityItem>>;
  markers(q: { period: Period; botIds?: string[]; scope?: Scope }): Promise<BotMarker[]>;
}

/** Bot metrics recomputed for a period. */
export interface PeriodMetrics {
  botId: string;
  pnl: Dec;
  /** Fraction. */
  roi: Dec;
  maxDrawdownUsd: Dec;
  /** Fraction. */
  maxDrawdownPct: Dec;
}
export interface RoiPoint {
  ts: string;
  /** Fraction. */
  roi: Dec;
}
export interface LeaderboardApi {
  periodMetrics(period: Period, scope?: Scope): Promise<PeriodMetrics[]>;
  /** Ids outside `scope` are skipped. */
  roiSeries(botIds: string[], period: Period, scope?: Scope): Promise<Record<string, RoiPoint[]>>;
}

/* ---------------------------------------------------------------- notifications & system */

export interface NotificationsApi {
  list(): Promise<Notification[]>;
  markRead(id: string): Promise<void>;
  markAllRead(): Promise<void>;
}
export interface KillSwitchResult {
  paused: number;
  stopped: number;
  /** Halted bots whose orders could not be cancelled or whose positions could not be closed: the account cannot trade. */
  skipped: number;
}
export interface SettingsInput {
  /** Default risk limits for new bots. Existing bots are not changed. */
  defaultRisk?: DefaultRisk;
  /** IANA timezone. */
  timezone?: string;
}
export interface SystemApi {
  state(): Promise<SystemState>;
  activateKillSwitch(opts: { closePositions: boolean }): Promise<KillSwitchResult>;
  dismissKillSwitch(): Promise<void>;
  updateSettings(input: SettingsInput): Promise<SystemState>;
}

/* ---------------------------------------------------------------- bot groups */

export interface GroupsApi {
  /** Natural name order. */
  list(): Promise<BotGroup[]>;
  create(name: string): Promise<BotGroup>;
  rename(id: string, name: string): Promise<BotGroup>;
  /** Its bots move to no group. */
  remove(id: string): Promise<void>;
  /** Moves `botIds` (1..GROUP_MOVE_MAX) into `groupId`, or out of any group (`null`); all or nothing. */
  move(botIds: string[], groupId: string | null): Promise<BotGroup[]>;
}

export interface AstraApi {
  auth: AuthApi;
  accounts: AccountsApi;
  paperAccounts: PaperAccountsApi;
  strategies: StrategiesApi;
  markets: MarketsApi;
  bots: BotsApi;
  groups: GroupsApi;
  overview: OverviewApi;
  leaderboard: LeaderboardApi;
  notifications: NotificationsApi;
  system: SystemApi;
}
