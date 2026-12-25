import type {
  Account,
  ActivityItem,
  Bot,
  BotLog,
  BudgetLedgerEntry,
  Dec,
  EquityPoint,
  Market,
  Notification,
  Order,
  PaperLedgerEntry,
  Position,
  StrategyManifest,
  SystemState,
  Trade,
} from "@astra/shared";

/**
 * Exact cost basis of a bot's open positions: position id → Σ(BUY amount + fee) − Σ cost released by SELLs, as a
 * `Dec` (bigint micro-units inside). Not part of the public contracts — `Position.avgPrice` is derived from it for
 * display only.
 */
export type CostBook = Record<string, Dec>;

/** Everything the mock backend knows about one bot besides the Bot entity itself (arrays ascending by ts). */
export interface BotData {
  positions: Position[];
  orders: Order[];
  trades: Trade[];
  ledger: BudgetLedgerEntry[];
  equity: EquityPoint[];
  costs: CostBook;
}

/** Underlying asset of a crypto Up/Down series. */
export interface AssetState {
  symbol: string;
  price: number;
  /** Volatility per √second (log-returns). */
  vol: number;
}

/** Simulator bookkeeping that is not part of the public contracts. */
export interface SimState {
  assets: Record<string, AssetState>;
  /** Series id → asset symbol. */
  seriesAsset: Record<string, string>;
  /** Series window market id → underlying price at window open (reference price, float random walk). */
  windowOpen: Record<string, number>;
  /** Market id → scheduled resolution time (ms). */
  resolveAt: Record<string, number>;
  /** Bot id → ms timestamp since which the bot has been running. */
  runningSince: Record<string, number>;
  /** Bot id → runtime accumulated before `runningSince` (seconds). */
  runtimeBase: Record<string, number>;
  /** Account id → error message while the account is failed. */
  accountErrors: Record<string, string>;
  /** Last time the snapshot was written (ms). */
  lastPersistAt: number;
  /** The demo schedule was put on `btc-momo-paper` (once, so turning it off sticks). */
  scheduleSeeded?: boolean;
  /** The demo groups were created (once, so deleting them sticks). */
  groupsSeeded?: boolean;
}

/** A bot group; members live in `MockDb.groupMembers`. */
export interface MockGroup {
  id: string;
  name: string;
  createdAt: string;
}

export interface MockDb {
  /**
   * Bumped when the stored shape changes; an older snapshot is discarded and reseeded.
   * v2: `Dec` money. v3: exact per-position cost book (`BotData.costs`). v4: account `kind`, bot `mode`, paper ledger.
   */
  version: 4;
  seededAt: number;
  strategies: StrategyManifest[];
  markets: Market[];
  accounts: Account[];
  bots: Bot[];
  botData: Record<string, BotData>;
  /** Positions on accounts not opened by any bot. */
  unattributed: Position[];
  /** Virtual deposits / withdrawals per paper account (ascending by ts). */
  paperLedger: Record<string, PaperLedgerEntry[]>;
  /** Bot groups (added by `migrate` to older snapshots). */
  groups: MockGroup[];
  /** Bot id → its group id (a bot in no group has no entry). */
  groupMembers: Record<string, string>;
  notifications: Notification[];
  activity: ActivityItem[];
  system: SystemState;
  /** Logged-in user of the demo (`null` after logout). */
  session: { username: string } | null;
  sim: SimState;
}

/** Logs live outside the main snapshot (one IndexedDB key per bot). */
export type LogStore = Record<string, BotLog[]>;

export interface Snapshot {
  db: MockDb;
  logs: LogStore;
}

export const MAX_LOGS_PER_BOT = 5000;
/** Per bot, so that a busy market maker does not push the other bots out of the feed. */
export const MAX_ACTIVITY_PER_BOT = 50;
