import { decOrNull, fillPriceOrNull, toMs } from "../json.js";
import type { Address, ClobCredentials, Hex, OrderType, Side, VenueOrderStatus, VenueTradeStatus } from "../types.js";
import { CLOB_KEEPALIVE, DropReporter, ResilientWs, type WsState, type WsTuning } from "../ws/resilient-ws.js";
import { orderStatusOf, tradeStatusOf } from "./clob.js";

/**
 * CLOB user channel: own orders and trades for a set of markets (condition ids).
 *
 * The first frame authenticates: `{"auth":{apiKey,secret,passphrase},"type":"user","markets":[...]}`.
 * Market changes afterwards use the dynamic `{"operation":"subscribe"|"unsubscribe","markets":[...]}`
 * frames on the open connection (what the official client does) instead of a reconnect with a new auth
 * frame, so no order/trade event is lost to a reconnect gap; after a real reconnect the initial frame
 * carries the whole current set and `onReconnected` tells the owner to reconcile over REST.
 *
 * An empty set is sent as `"markets": []`. The official client omits the key for "all markets"; whether
 * `[]` means "none" or "all" is not documented, so callers should subscribe to explicit markets.
 *
 * Credentials live in a private field only: they never reach a log line, an error message or `inspect`
 * output (the auth frame is built at send time and `ResilientWs` never logs frames).
 */

export type UserOrderEventType = "PLACEMENT" | "UPDATE" | "CANCELLATION";

/** A `VenueOrder` as seen on the user channel; fields the event may omit are nullable. */
export interface UserOrderEvent {
  id: Hex;
  /** PLACEMENT / UPDATE / CANCELLATION (`null` if absent or unknown). */
  type: UserOrderEventType | null;
  status: VenueOrderStatus;
  rawStatus: string;
  market: Hex | null;
  assetId: string | null;
  side: Side | null;
  price: bigint | null;
  originalSize: bigint | null;
  sizeMatched: bigint | null;
  /** `null` also for types this codebase does not place (e.g. IOC). */
  orderType: OrderType | null;
  owner: string | null;
  makerAddress: Address | null;
  outcome: string | null;
  /** Unix ms. */
  createdAt: number | null;
  /** Unix seconds, 0 = none. */
  expiration: number | null;
  associateTrades: string[];
  /** Event time, unix ms. */
  timestamp: number | null;
}

export interface UserMakerOrder {
  orderId: Hex | null;
  owner: string | null;
  makerAddress: Address | null;
  assetId: string | null;
  matchedAmount: bigint | null;
  /** Execution price, half-even to micros (a ratio of the maker's amounts); `priceRaw` is the venue text. */
  price: bigint | null;
  priceRaw: string | null;
  side: Side | null;
  outcome: string | null;
  outcomeIndex: number | null;
  feeRateBps: number | null;
}

/** A `VenueTrade` as seen on the user channel; fields the event may omit are nullable. */
export interface UserTradeEvent {
  id: string;
  takerOrderId: Hex | null;
  market: Hex | null;
  assetId: string | null;
  side: Side | null;
  size: bigint | null;
  /** Half-even to micros; `priceRaw` is the venue text. */
  price: bigint | null;
  priceRaw: string | null;
  feeRateBps: number | null;
  status: VenueTradeStatus | null;
  rawStatus: string;
  /** Unix ms. */
  matchTime: number | null;
  lastUpdate: number | null;
  outcome: string | null;
  owner: string | null;
  makerAddress: Address | null;
  traderSide: "TAKER" | "MAKER" | null;
  makerOrders: UserMakerOrder[];
  transactionHash: Hex | null;
  bucketIndex: number | null;
  timestamp: number | null;
}

export interface UserWsOptions extends WsTuning {
  url: string;
  credentials: ClobCredentials;
  /** Condition ids. */
  markets?: Iterable<string>;
  onOrder?: (ev: UserOrderEvent) => void;
  onTrade?: (ev: UserTradeEvent) => void;
  /** Every open after the first: events may have been missed, reconcile over REST. */
  onReconnected?: () => void;
  onStateChange?: (state: WsState, prev: WsState) => void;
}

type Obj = Record<string, unknown>;
type Handlers = Omit<UserWsOptions, "credentials" | "url" | "markets" | keyof WsTuning>;

export class UserWs {
  readonly #creds: ClobCredentials;
  private readonly ws: ResilientWs;
  private readonly markets = new Set<string>();
  private readonly handlers: Handlers;
  private readonly drops: DropReporter;
  private pending: { resolve: () => void; reject: (e: Error) => void }[] = [];
  private closed = false;

  constructor(opts: UserWsOptions) {
    const { credentials, url, markets, onOrder, onTrade, onReconnected, onStateChange, ...tuning } = opts;
    this.#creds = { apiKey: credentials.apiKey, secret: credentials.secret, passphrase: credentials.passphrase };
    this.handlers = { onOrder, onTrade, onReconnected, onStateChange };
    for (const m of markets ?? []) this.markets.add(normMarket(m));
    const logger = tuning.logger;
    this.drops = new DropReporter("user", logger, tuning.metrics);
    this.ws = new ResilientWs({
      ...tuning,
      name: "user",
      url,
      keepalive: tuning.keepalive ?? CLOB_KEEPALIVE,
      onOpen: () => this.onOpen(),
      onStateChange: (s, p) => {
        if (s === "stopped") this.flushPending(new Error("user ws stopped"));
        this.handlers.onStateChange?.(s, p);
      },
      onMessage: (text) => {
        const c = text.charCodeAt(0);
        if (c !== 123 && c !== 91)
          logger?.warn({ ws: "user", text: this.redact(text.slice(0, 200)) }, "user ws text message");
      },
      onJson: (v) => this.onJson(v),
    });
  }

  get state(): WsState {
    return this.ws.state;
  }

  start(): void {
    if (this.closed) throw new Error("UserWs is closed");
    this.ws.start();
  }

  subscribedMarkets(): string[] {
    return [...this.markets];
  }

  /**
   * Adds markets; resolves once the subscribe frame was written (or, while disconnected, once the auth
   * frame of the next connection that includes them was written).
   */
  addMarkets(conditionIds: Iterable<string>): Promise<void> {
    const added = [...new Set([...conditionIds].map(normMarket))].filter((m) => !this.markets.has(m));
    for (const m of added) this.markets.add(m);
    if (added.length === 0) return Promise.resolve();
    return this.sendOrDefer({ operation: "subscribe", markets: added });
  }

  removeMarkets(conditionIds: Iterable<string>): Promise<void> {
    const removed = [...new Set([...conditionIds].map(normMarket))].filter((m) => this.markets.has(m));
    for (const m of removed) this.markets.delete(m);
    if (removed.length === 0) return Promise.resolve();
    return this.sendOrDefer({ operation: "unsubscribe", markets: removed });
  }

  /** Replaces the market set (diffed into subscribe / unsubscribe frames). */
  async setMarkets(conditionIds: Iterable<string>): Promise<void> {
    const next = new Set([...conditionIds].map(normMarket));
    const drop = [...this.markets].filter((m) => !next.has(m));
    await Promise.all([this.removeMarkets(drop), this.addMarkets(next)]);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.flushPending(new Error("user ws closed"));
    await this.ws.close();
  }

  /** Keeps credentials out of `util.inspect` / `JSON.stringify` of the client. */
  toJSON(): object {
    return { ws: "user", state: this.ws.state, markets: this.markets.size };
  }

  private sendOrDefer(frame: { operation: string; markets: string[] }): Promise<void> {
    if (this.closed) return Promise.reject(new Error("user ws closed"));
    if (this.ws.isOpen) return this.ws.sendAsync(JSON.stringify(frame));
    // Not open: the next auth frame carries the whole set.
    return new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
  }

  private onOpen(): void {
    const { apiKey, secret, passphrase } = this.#creds;
    const frame = JSON.stringify({ auth: { apiKey, secret, passphrase }, type: "user", markets: [...this.markets] });
    const waiters = this.pending.splice(0);
    const reconnected = this.ws.connectionCount > 1;
    // Reconcile only once the auth frame is out: events from here on arrive on this connection.
    this.ws.sendAsync(frame).then(
      () => {
        waiters.forEach((w) => w.resolve());
        if (reconnected) this.handlers.onReconnected?.();
      },
      (err: Error) => {
        // The next auth frame serves them, unless there will be none.
        if (this.closed || this.ws.state === "stopped") waiters.forEach((w) => w.reject(err));
        else this.pending.unshift(...waiters);
      },
    );
  }

  private flushPending(err: Error): void {
    for (const w of this.pending.splice(0)) w.reject(err);
  }

  private onJson(v: unknown): void {
    for (const m of Array.isArray(v) ? v : [v]) {
      if (typeof m !== "object" || m === null) continue;
      const o = m as Obj;
      const kind = String(o.event_type ?? "").toLowerCase();
      try {
        if (kind === "order") this.handlers.onOrder?.(parseUserOrder(o));
        else if (kind === "trade") this.handlers.onTrade?.(parseUserTrade(o));
      } catch (err) {
        // Only the id and the error text: the payload itself is not logged.
        this.drops.drop(
          { event: kind, id: typeof o.id === "string" ? o.id : null, err: (err as Error).message },
          "user ws event dropped",
        );
      }
    }
  }

  private redact(text: string): string {
    let out = text;
    for (const s of [this.#creds.apiKey, this.#creds.secret, this.#creds.passphrase]) {
      if (s) out = out.split(s).join("[REDACTED]");
    }
    return out;
  }
}

/* ---------------------------------------------------------------- parsing */

const normMarket = (m: string) => m.trim().toLowerCase();
const str = (v: unknown): string | null =>
  typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : null;
const hex = (v: unknown): Hex | null => (typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v) ? (v as Hex) : null);
const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function side(v: unknown): Side | null {
  const s = typeof v === "string" ? v.toUpperCase() : "";
  return s === "BUY" || s === "SELL" ? s : null;
}

/** The REST vocabulary, but `null` for a status it does not know: the event still carries `rawStatus`. */
function tradeStatus(raw: string): VenueTradeStatus | null {
  try {
    return tradeStatusOf(raw);
  } catch {
    return null;
  }
}

const ORDER_TYPES = new Set<OrderType>(["GTC", "GTD", "FOK", "FAK"]);
const ORDER_EVENT_TYPES = new Set<UserOrderEventType>(["PLACEMENT", "UPDATE", "CANCELLATION"]);

/** User-channel `order` event → `UserOrderEvent` (prices / sizes in micros). */
export function parseUserOrder(o: Obj): UserOrderEvent {
  const id = hex(o.id);
  if (!id) throw new TypeError("order event without id");
  const type = str(o.type)?.toUpperCase() ?? null;
  const rawStatus = str(o.status) ?? "";
  const known = orderStatusOf(rawStatus);
  const status = known === "unknown" && type === "CANCELLATION" ? "cancelled" : known;
  const orderType = str(o.order_type)?.toUpperCase() ?? null;
  return {
    id,
    type: type !== null && ORDER_EVENT_TYPES.has(type as UserOrderEventType) ? (type as UserOrderEventType) : null,
    status,
    rawStatus,
    market: hex(o.market),
    assetId: str(o.asset_id),
    side: side(o.side),
    price: decOrNull(o.price),
    originalSize: decOrNull(o.original_size),
    sizeMatched: decOrNull(o.size_matched),
    orderType: orderType !== null && ORDER_TYPES.has(orderType as OrderType) ? (orderType as OrderType) : null,
    owner: str(o.owner ?? o.order_owner),
    makerAddress: hex(o.maker_address),
    outcome: str(o.outcome),
    createdAt: toMs(o.created_at),
    expiration: num(o.expiration),
    associateTrades: Array.isArray(o.associate_trades) ? o.associate_trades.map(String) : [],
    timestamp: toMs(o.timestamp),
  };
}

function parseMaker(m: Obj): UserMakerOrder {
  return {
    orderId: hex(m.order_id),
    owner: str(m.owner),
    makerAddress: hex(m.maker_address),
    assetId: str(m.asset_id),
    matchedAmount: decOrNull(m.matched_amount),
    price: fillPriceOrNull(m.price),
    priceRaw: str(m.price),
    side: side(m.side),
    outcome: str(m.outcome),
    outcomeIndex: num(m.outcome_index),
    feeRateBps: num(m.fee_rate_bps),
  };
}

/** User-channel `trade` event → `UserTradeEvent` (prices / sizes in micros, times in ms). */
export function parseUserTrade(o: Obj): UserTradeEvent {
  const id = str(o.id);
  if (!id) throw new TypeError("trade event without id");
  const rawStatus = str(o.status) ?? "";
  const traderSide = str(o.trader_side)?.toUpperCase();
  return {
    id,
    takerOrderId: hex(o.taker_order_id),
    market: hex(o.market),
    assetId: str(o.asset_id),
    side: side(o.side),
    size: decOrNull(o.size),
    price: fillPriceOrNull(o.price),
    priceRaw: str(o.price),
    feeRateBps: num(o.fee_rate_bps),
    status: tradeStatus(rawStatus),
    rawStatus,
    matchTime: toMs(o.match_time ?? o.matchtime),
    lastUpdate: toMs(o.last_update),
    outcome: str(o.outcome),
    owner: str(o.owner ?? o.trade_owner),
    makerAddress: hex(o.maker_address),
    traderSide: traderSide === "TAKER" || traderSide === "MAKER" ? traderSide : null,
    makerOrders: Array.isArray(o.maker_orders)
      ? o.maker_orders.filter((x): x is Obj => typeof x === "object" && x !== null).map(parseMaker)
      : [],
    transactionHash: hex(o.transaction_hash),
    bucketIndex: num(o.bucket_index),
    timestamp: toMs(o.timestamp),
  };
}
