import type {
  Account,
  ActivityItem,
  Bot,
  BotLog,
  BotMetrics,
  BudgetLedgerEntry,
  EquityPoint,
  Market,
  Notification,
  Order,
  Position,
  SystemState,
  Trade,
} from "./entities.js";

/**
 * Real-time channels. A subscription to `bot:*` or `account:*` receives the events of every
 * bot / account channel (used by list pages).
 */
export type Channel =
  "prices" | "notifications" | "activity" | "system" | `bot:${string}` | `bot:${string}:logs` | `account:${string}`;

export type PricesEvent = { type: "markets"; markets: Market[] };

/**
 * Bot channel events. `positions` / `orders` / `trades` are deltas: each item is upserted by `id`
 * into the client cache. `metrics` is the frequent lightweight update (coalesced to 4/s).
 * `bot:*` receives only `bot` and `metrics`.
 */
export type BotEvent =
  | { type: "bot"; bot: Bot }
  | { type: "metrics"; botId: string; metrics: BotMetrics }
  | { type: "positions"; botId: string; upsert: Position[] }
  | { type: "orders"; botId: string; upsert: Order[] }
  | { type: "trades"; botId: string; upsert: Trade[] }
  | { type: "ledger"; botId: string; entry: BudgetLedgerEntry }
  | { type: "equity"; botId: string; point: EquityPoint };

export type BotLogsEvent = { type: "logs"; botId: string; logs: BotLog[] };
export type AccountEvent = { type: "account"; account: Account };
export type NotificationEvent = { type: "notification"; notification: Notification };
export type ActivityEvent = { type: "activity"; item: ActivityItem };
/** `groups`: bot groups or their members changed — refetch them; no payload. */
export type SystemEvent = { type: "system"; state: SystemState } | { type: "groups" };

export type ChannelEvent<C extends Channel> = C extends "prices"
  ? PricesEvent
  : C extends "notifications"
    ? NotificationEvent
    : C extends "activity"
      ? ActivityEvent
      : C extends "system"
        ? SystemEvent
        : C extends `bot:${string}:logs`
          ? BotLogsEvent
          : C extends `bot:${string}`
            ? BotEvent
            : C extends `account:${string}`
              ? AccountEvent
              : never;

export type Unsubscribe = () => void;

export interface RealtimeClient {
  subscribe<C extends Channel>(channel: C, handler: (event: ChannelEvent<C>) => void): Unsubscribe;
}

/* ---------------------------------------------------------------- socket.io wire protocol */

export const RT_NAMESPACE = "/rt";
export const RT_PATH = "/socket.io";
/** Socket.io event names. */
export const RT_EVENTS = { subscribe: "subscribe", unsubscribe: "unsubscribe", event: "event" } as const;

/**
 * Per-channel sequence. `epoch` changes when the engine restarts; `n` grows by 1 per event of the channel.
 * A client applies only events of the same epoch with `n` > ack; a gap or a new epoch → refetch.
 */
export interface RtSeq {
  epoch: string;
  n: number;
}
/** Ack of `subscribe`: the channel's current seq. */
export interface RtSubscribeAck {
  seq: RtSeq;
}
/** Server → client (`event`). */
export interface RtEvent<C extends Channel = Channel> {
  channel: C;
  seq: RtSeq;
  event: ChannelEvent<C>;
}
