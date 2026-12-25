import { randomBytes, randomUUID } from "node:crypto";
import { divRound, formatDec, min, mulDiv, ONE, pow10 } from "@astra/shared";
import { getAddress } from "viem";
import { maxFeeLimit, maxFeeMarketBuy } from "../../../engine/accounting/fees.js";
import { computeFill, type FillLeg } from "../../../engine/accounting/fills.js";
import { decOf } from "../../json.js";
import { CONTRACTS, ORDER_TYPE_STRING } from "../../polymarket/constants.js";
import type {
  LastTradePriceEvent,
  MarketResolvedEvent,
  PriceChangeEvent,
  TickSizeChangeEvent,
} from "../../polymarket/market-ws.js";
import { orderHash, typedDataSignDigest, type OrderStruct } from "../../polymarket/order-signing.js";
import type { ExchangeContracts } from "../../paper/domain.js";
import {
  SIGNATURE_TYPE,
  type Address,
  type Hex,
  type OrderBookSnapshot,
  type OrderType,
  type Side,
  type VenueMarket,
} from "../../types.js";
import {
  voidPayouts,
  winnerPayouts,
  type PositionMeta,
  type SimApiKey,
  type SimWallets,
  type SimWalletsSnapshot,
} from "../wallets.js";
import {
  BookMirror,
  Claims,
  LevelTape,
  levelKey,
  mirrorOf,
  opposite,
  type ClaimEntry,
  type PairedPortion,
  type TapeShrink,
} from "./book-model.js";
import type { MarketDataFactory, SimMarketData } from "./market-data.js";
import { OpenOrders } from "./open-orders.js";
import { SignerKeys } from "./sig-verify.js";

/**
 * Matching core of the sim exchange and of paper trading (DEC-047). Validates signed CLOB V2 orders like the venue,
 * matches marketable orders against the real book from market data and rests the remainder; resting orders fill from
 * the real book and trade flow. HTTP and WS framing live in `server.ts`, the book state (`R`, claims, `LevelTape`) in
 * `book-model.ts`.
 *
 * World of a wallet: the external book `R` and the real trades. External liquidity it took is claimed
 * per wallet (`A = max(0, R − C)`; taking `(t, s, p)` claims the complement's `(t̄, s̄, 1 − p)` too — the venue shows
 * one order in both books). Other wallets' orders: matched like the venue (the opposite side of the token, the same
 * side of the complement at 1 − q, mint / merge) unless `isolate` (paper); an order that would meet a resting order
 * of its own wallet is rejected whole: `order <hash> crosses the book`.
 *
 * Fill sources, disjoint:
 * 1. taker: the walk over `A` at the makers' prices (GTC / GTD rest the remainder, FAK kills it, FOK all or nothing,
 *    post-only never crosses); FOK / FAK BUY spend `makerAmount` USD;
 * 2. displayed crossing: an external level that crosses a resting order fills it at the order's price, from `A`;
 * 3. prints: a `last_trade_price` fills a resting order only when its taker side is opposite to the order (mirrored
 *    on the complement). Pool of the wallet = size − pre-trade depth better than the order − the queue ahead
 *    (`queueAhead`); at x = p the queue is eaten first, on a trade-through it is reset. Pre-trade depth = `R` + the
 *    unpaired shrinks of the `LevelTape`; the pool is shared by both token views and all orders of the wallet
 *    (price, then time). A print later than `W_pool` (by venue time) counts in `latePrints` and fills only through.
 *
 * Money: cash, fee and cost of every trade come from the engine's `computeFill` over the maker legs (rounded
 * once). Fills of sources 2 / 3 check `cash − reserved` like placement. A trade moves `cash` at once and sits in
 * `pending` until CONFIRMED (the CONFIRMED event goes first, then the pending cash is released).
 *
 * Taker delay: `itode` holds a marketable order before the match and answers after it; `sports` answers `delayed`
 * and matches later. Trades: MATCHED at once, MINED after `mineMs`, CONFIRMED after `confirmMs`; with
 * probability `failRate` RETRYING → FAILED instead, and the wallet deltas of the trade are reversed. Shares a trade
 * credits can be sold only once it is MINED (DEC-053: the venue checks the on-chain token balance, which the
 * settlement tx credits a block later); cash moves at the match.
 *
 * Persistence: every state change goes to the `SimObserver` of the wallets (one change-set per operation);
 * `snapshot()` / `restore()` carry the whole state.
 */

/** Taker delay of marketable orders: `itode` = a synchronous hold, `sports` = `delayed` (`secondsDelay`). */
export interface TakerDelay {
  kind: "itode" | "sports";
  ms: number;
}

export interface SimMarket extends VenueMarket {
  takerDelay: TakerDelay | null;
}

/** A market with its taker delay: `override`, else the market's own, else `secondsDelay` (sports), else none. */
export function simMarketOf(
  m: VenueMarket & { takerDelay?: TakerDelay | null },
  override?: TakerDelay | null,
): SimMarket {
  const own =
    m.takerDelay !== undefined
      ? m.takerDelay
      : m.secondsDelay > 0
        ? { kind: "sports" as const, ms: m.secondsDelay * 1000 }
        : null;
  return { ...m, takerDelay: override !== undefined ? override : own };
}

export type SimOrderStatus = "LIVE" | "DELAYED" | "MATCHED" | "CANCELED" | "CANCELED_MARKET_RESOLVED";

export interface SimOrder {
  id: Hex;
  owner: string;
  wallet: Address;
  market: SimMarket;
  tokenId: string;
  tokenIndex: number;
  side: Side;
  orderType: OrderType;
  postOnly: boolean;
  /** Limit price per share (FOK / FAK: the amounts' ratio, floored for BUY / ceiled for SELL). */
  price: bigint;
  makerAmount: bigint;
  takerAmount: bigint;
  /** Shares (a FOK / FAK BUY: the minimum `takerAmount`, raised to what it actually got). */
  originalSize: bigint;
  sizeMatched: bigint;
  status: SimOrderStatus;
  /** Unix ms. */
  createdAt: number;
  /** Unix seconds, 0 = none. */
  expiration: number;
  associateTrades: string[];
  /** External size ahead of the order at its price level (`qA`). */
  queueAhead: bigint;
  seq: number;
  /** When the order entered the book (core clock, ms); `null` before. Nothing fills it earlier. */
  tMatch: number | null;
  /** End of the taker delay of a DELAYED order (core clock, ms). */
  delayedUntil: number | null;
  /** Event stamp at `tMatch` (orders the order against `LevelTape` shrinks; 0 after a restore). */
  stamp: number;
}

export type SimTradeStatus = "MATCHED" | "MINED" | "CONFIRMED" | "RETRYING" | "FAILED";

export interface MakerFill {
  orderId: Hex;
  owner: string;
  wallet: Address;
  assetId: string;
  outcome: string;
  outcomeIndex: number;
  side: Side;
  amount: bigint;
  price: bigint;
}

export interface Delta {
  wallet: Address;
  tokenId: string;
  meta: PositionMeta;
  /** Taker fee in `d.cash`, micros (0 for makers). */
  fee: bigint;
  d: { shares: bigint; cost: bigint; cash: bigint };
}

export interface SimTrade {
  id: string;
  market: SimMarket;
  takerOrderId: Hex;
  /** `null` = an external taker (a resting fill). */
  takerOwner: string | null;
  takerWallet: Address;
  assetId: string;
  outcome: string;
  side: Side;
  size: bigint;
  /** Venue text: the volume-weighted price, up to 12 decimals. */
  price: string;
  status: SimTradeStatus;
  /** Unix ms. */
  matchTime: number;
  lastUpdate: number;
  makers: MakerFill[];
  transactionHash: Hex;
  deltas: Delta[];
}

/** Per-order outcome of `POST /order(s)`, in the venue shape. */
export interface SubmitBody {
  success: boolean;
  errorMsg: string;
  orderID: string;
  status: string;
  makingAmount: string;
  takingAmount: string;
  transactionsHashes: string[];
  tradeIDs: string[];
}

export interface CoreEvents {
  /** A user-channel message for the API key `owner`, scoped to `market` (condition id). */
  onUserEvent(owner: string, market: Hex, msg: Record<string, unknown>): void;
}

/** One fill of a sim order, by source (metrics, property tests). */
export interface SimFill {
  source: "taker" | "cross" | "print";
  order: SimOrder;
  shares: bigint;
  /** Taker / crossing: the external level taken (the order's token). */
  level?: { tokenId: string; bookSide: Side; price: bigint };
  print?: LastTradePriceEvent;
}

export interface SimCoreOptions {
  wallets: SimWallets;
  marketData: MarketDataFactory;
  markets?: readonly VenueMarket[];
  /** Resolves an unknown token (e.g. from the Gamma catalog); `null` → `the orderbook … does not exist`. */
  lookupMarket?: (tokenId: string) => Promise<VenueMarket | null>;
  /** Overrides the taker delay of every market (`null` = none). */
  takerDelay?: TakerDelay | null;
  /** Wallets see only the external book and trades, never each other (paper). */
  isolate?: boolean;
  /** EIP-712 `verifyingContract`s of order ids and signatures (default live `CONTRACTS`; paper: `PAPER_CONTRACTS`). */
  exchange?: Readonly<ExchangeContracts>;
  /** Share of trades that end FAILED (`SIM_FAIL_RATE`). */
  failRate?: number;
  /**
   * MATCHED → MINED, ms (default 3000: the settlement tx lands in a Polygon block ~2–4 s after the match).
   * Bought shares are not sellable before; 0 = at once.
   */
  mineMs?: number;
  /** MATCHED → CONFIRMED, ms (default 5000; never before MINED). */
  confirmMs?: number;
  /** How long a first order waits for the book snapshot of a newly subscribed token (default 2000 ms). */
  bookWaitMs?: number;
  /** Verify order signatures (default true). */
  verifySignatures?: boolean;
  /**
   * Bench mode: signatures are not verified and nothing matches — every valid order is accepted as
   * `live` and rests until cancelled; balances are not checked.
   */
  bench?: boolean;
  /** Bench mode: every n-th accepted order is filled in full `benchFillDelayMs` later (user-WS trade load). */
  benchFillEvery?: number;
  benchFillDelayMs?: number;
  random?: () => number;
  /** Clock of the model (ms): `tMatch`, trade times, the `LevelTape` windows, GTD expiry. */
  now?: () => number;
  /**
   * Timers of the model (settlement, holds, the book wait) — a virtual-time host (backtest) passes its
   * scheduler and calls `tick()` itself (no 1 s sweep then). Default: real unref'd timers.
   */
  timers?: SimTimers;
  /** `LevelTape` windows `W` / `W_pool`, ms (default 1000 / 5000). */
  tapeWindowMs?: number;
  tapePoolWindowMs?: number;
  onFill?: (f: SimFill) => void;
  /**
   * Paper: a reason to reject a marketable order before it takes liquidity (stale market data,
   * the up/down cutoff), `null` = none. Resting orders and resting fills are not affected.
   */
  takerGuard?: (m: SimMarket, tokenId: string) => string | null;
  events: CoreEvents;
}

/** One-shot timers (`set` returns a handle for `clear`). */
export interface SimTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const REAL_TIMERS: SimTimers = {
  set: (fn, ms) => setTimeout(fn, ms).unref(),
  clear: (h) => clearTimeout(h as NodeJS.Timeout),
};

/** Persisted order: the market by condition id. */
export type SimOrderState = Omit<SimOrder, "market" | "stamp"> & { conditionId: Hex };
export type SimTradeState = Omit<SimTrade, "market"> & { conditionId: Hex };

export interface SimCoreSnapshot {
  seq: number;
  markets: SimMarket[];
  wallets: SimWalletsSnapshot;
  orders: SimOrderState[];
  trades: SimTradeState[];
  claims: ClaimEntry[];
}

const EXTERNAL_WALLET = "0x0000000000000000000000000000000000e0e0e0" as Address;
const OUTCOME_ORDER_KEYS = [
  "salt",
  "maker",
  "signer",
  "tokenId",
  "makerAmount",
  "takerAmount",
  "side",
  "expiration",
  "timestamp",
  "signature",
  "signatureType",
];
/** GTD must live at least this long (the venue executes until `expiration − 60 s`, and wants ≥ now + 3 min). */
const GTD_MIN_SEC = 180;
const GTD_EARLY_SEC = 60;
const TYPE_LEN = ORDER_TYPE_STRING.length;
const TRADE_PRICE_SCALE = 12;
/** Printed trades remembered for the dedupe by `(transaction_hash, asset, price, size)`. */
const PRINT_DEDUPE = 10_000;

export const fmt = (v: bigint): string => formatDec(v);
const hex32 = (): Hex => `0x${randomBytes(32).toString("hex")}`;
const better = (side: Side, a: bigint, b: bigint) => (side === "BUY" ? a < b : a > b);
const pos = (v: bigint) => (v > 0n ? v : 0n);
const left = (o: SimOrder) => o.originalSize - o.sizeMatched;
const isMarketOrder = (o: SimOrder) => o.orderType === "FOK" || o.orderType === "FAK";
const creditKey = (wallet: Address, tokenId: string) => `${wallet.toLowerCase()}|${tokenId}`;

type Liquidity =
  | { kind: "ext"; price: bigint; size: bigint; token: string; bookSide: Side }
  | { kind: "sim"; price: bigint; size: bigint; order: SimOrder };

/** Thrown by validation: the order is rejected with the venue text. */
class Reject extends Error {}

export class SimExchangeCore {
  readonly orders = new Map<string, SimOrder>();
  readonly trades: SimTrade[] = [];
  /** Prints later than `W_pool` (`astra_paper_late_prints_total`). */
  latePrints = 0;
  private readonly byToken = new Map<string, SimMarket>();
  private readonly md: SimMarketData;
  private readonly subscribed = new Set<string>();
  /** LIVE and DELAYED orders. */
  private readonly open = new OpenOrders<SimOrder>();
  private readonly signers = new SignerKeys();
  private readonly mirror = new BookMirror();
  private readonly claims: Claims;
  private readonly tape: LevelTape;
  /** Latest venue timestamp per market (condition id), for late prints. */
  private readonly lastTs = new Map<string, number>();
  private readonly prints = new Set<string>();
  private readonly bookWaiters = new Map<string, (() => void)[]>();
  private readonly timers = new Set<unknown>();
  private readonly clock: SimTimers;
  private readonly holds = new Set<() => void>();
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly sweep: NodeJS.Timeout | null;
  private seq = 0;
  private stamps = 0;
  private restoring = false;
  private closed = false;
  /** DELAYED orders whose request is held (itode) and not announced yet → ends the hold early. */
  private readonly held = new Map<SimOrder, () => void>();
  /** Reject text for the held request of a force-cancelled DELAYED order (`cancelDelayed`). */
  private readonly forced = new WeakMap<SimOrder, string>();
  /** Shares credited by trades not MINED yet, by `wallet|token`: held, not sellable. */
  private readonly unmined = new Map<string, bigint>();

  constructor(private readonly o: SimCoreOptions) {
    this.random = o.random ?? Math.random;
    this.now = o.now ?? Date.now;
    this.clock = o.timers ?? REAL_TIMERS;
    this.claims = new Claims((c) => {
      if (!this.restoring)
        this.wallets.emit({
          kind: "claim",
          address: c.wallet,
          tokenId: c.tokenId,
          bookSide: c.bookSide,
          price: c.price,
          claimed: c.claimed,
        });
    });
    this.tape = new LevelTape(this.now, (key, s) => this.onTapeCancel(key, s), o.tapeWindowMs, o.tapePoolWindowMs);
    for (const m of o.markets ?? []) this.addMarket(m);
    this.md = o.marketData({
      onBook: (s) => this.wallets.op("book", () => this.onBook(s)),
      onPriceChange: (e) => this.wallets.op("price_change", () => this.onPriceChange(e)),
      onLastTradePrice: (e) => this.wallets.op("print", () => this.onTrade(e)),
      onMarketResolved: (e) => this.wallets.op("resolve", () => this.onResolved(e)),
      onTickSizeChange: (e) => this.onTickSize(e),
    });
    o.wallets.priceOf = (t) => this.midOf(t);
    this.sweep = o.timers ? null : setInterval(() => this.tick(), 1_000).unref();
  }

  get wallets(): SimWallets {
    return this.o.wallets;
  }

  addMarket(m: VenueMarket): SimMarket {
    const sm = simMarketOf(m, this.o.takerDelay);
    for (const t of m.tokens) this.byToken.set(t.tokenId, sm);
    return sm;
  }

  marketOfToken(tokenId: string): SimMarket | undefined {
    return this.byToken.get(tokenId);
  }

  marketById(conditionId: string): SimMarket | undefined {
    const c = conditionId.toLowerCase();
    for (const m of this.byToken.values()) if (m.conditionId.toLowerCase() === c) return m;
    return undefined;
  }

  /** Known market of a token, looked up once when unknown. */
  async resolveToken(tokenId: string): Promise<SimMarket | undefined> {
    const known = this.byToken.get(tokenId);
    if (known || !this.o.lookupMarket) return known;
    const m = await this.o.lookupMarket(tokenId);
    return m && m.tokens.some((t) => t.tokenId === tokenId)
      ? (this.byToken.get(tokenId) ?? this.addMarket(m))
      : undefined;
  }

  /** External book of a token (subscribes on first use). */
  async book(tokenId: string): Promise<OrderBookSnapshot | null> {
    const m = await this.resolveToken(tokenId);
    if (!m) return null;
    await this.ensureData(m, tokenId);
    return this.md.book(tokenId);
  }

  /** External size of a level as the model sees it (`R`). */
  levelSize(tokenId: string, bookSide: Side, price: bigint): bigint {
    return this.mirror.size(tokenId, bookSide, price);
  }

  /** External size of a level the wallet can still take: `A = max(0, R − C)`. */
  available(wallet: Address, tokenId: string, bookSide: Side, price: bigint): bigint {
    return pos(this.mirror.size(tokenId, bookSide, price) - this.claims.get(wallet, tokenId, bookSide, price));
  }

  claimOf(wallet: Address, tokenId: string, bookSide: Side, price: bigint): bigint {
    return this.claims.get(wallet, tokenId, bookSide, price);
  }

  /** Periodic work (every second; tests with a fake clock call it): tape windows, queue clamp, GTD expiry. */
  tick(): void {
    if (this.closed) return;
    this.wallets.op("tick", () => {
      this.tape.advance();
      for (const o of this.open) if (o.status === "LIVE") this.clampQueue(o);
      this.expireGtd();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.sweep) clearInterval(this.sweep);
    for (const t of this.timers) this.clock.clear(t);
    this.timers.clear();
    for (const h of this.holds) h();
    this.holds.clear();
    for (const ws of this.bookWaiters.values()) ws.forEach((w) => w());
    this.bookWaiters.clear();
    await this.md.close();
  }

  /* ------------------------------------------------------------ market data */

  private subscribeMarket(m: SimMarket): void {
    const ids = m.tokens.map((t) => t.tokenId).filter((id) => !this.subscribed.has(id));
    if (ids.length) {
      for (const id of ids) this.subscribed.add(id);
      this.md.subscribe(ids);
    }
    for (const t of m.tokens) {
      const b = this.mirror.seeded(t.tokenId) ? null : this.md.book(t.tokenId);
      if (b) this.wallets.op("book", () => this.seed(b));
    }
  }

  private ensureData(m: SimMarket, tokenId: string): Promise<void> {
    this.subscribeMarket(m);
    if (this.md.book(tokenId) || this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      const list = this.bookWaiters.get(tokenId) ?? [];
      const done = () => {
        this.clock.clear(t);
        this.timers.delete(t);
        resolve();
      };
      const t = this.clock.set(() => {
        const l = this.bookWaiters.get(tokenId);
        if (l) l.splice(l.indexOf(done), 1);
        done();
      }, this.o.bookWaitMs ?? 2_000);
      this.timers.add(t);
      list.push(done);
      this.bookWaiters.set(tokenId, list);
    });
  }

  private seenTs(m: SimMarket | undefined, ts: number | null): void {
    if (!m || ts === null) return;
    const k = m.conditionId.toLowerCase();
    if (ts > (this.lastTs.get(k) ?? 0)) this.lastTs.set(k, ts);
  }

  /** First book of a token (or after a restore): `R` as is, claims and queues clamped to it. */
  private seed(s: OrderBookSnapshot): void {
    this.mirror.seed(s);
    for (const c of this.claims.ofToken(s.assetId)) {
      const r = this.mirror.size(c.tokenId, c.bookSide, c.price);
      if (c.claimed > r) this.claims.set(c.wallet, c.tokenId, c.bookSide, c.price, r);
    }
    for (const o of this.open.ofToken(s.assetId)) if (o.status === "LIVE") this.clampQueue(o);
    this.cross(new Set([s.assetId]));
  }

  private onBook(s: OrderBookSnapshot): void {
    this.tape.advance();
    const m = this.byToken.get(s.assetId);
    this.seenTs(m, s.timestamp);
    if (m && s.tickSize) m.tickSize = s.tickSize;
    if (!this.mirror.seeded(s.assetId)) this.seed(s);
    else {
      // A snapshot is a per-level diff (a resync must not hand claimed liquidity back).
      for (const side of ["BUY", "SELL"] as const) {
        const next = new Map((side === "BUY" ? s.bids : s.asks).map((l) => [l.price, l.size]));
        for (const p of this.mirror.prices(s.assetId, side)) if (!next.has(p)) this.levelUpdate(s.assetId, side, p, 0n);
        for (const [p, size] of next) this.levelUpdate(s.assetId, side, p, size);
      }
      this.cross(new Set([s.assetId]));
    }
    const ws = this.bookWaiters.get(s.assetId);
    if (ws) {
      this.bookWaiters.delete(s.assetId);
      ws.forEach((w) => w());
    }
  }

  private onPriceChange(e: PriceChangeEvent): void {
    this.tape.advance();
    const touched = new Set<string>();
    for (const c of e.changes) {
      this.seenTs(this.byToken.get(c.assetId), e.timestamp);
      if (!this.mirror.seeded(c.assetId)) {
        // No snapshot seen yet: the market-data book (already updated) is the first `R`.
        const b = this.byToken.has(c.assetId) ? this.md.book(c.assetId) : null;
        if (b) this.seed(b);
        continue;
      }
      this.levelUpdate(c.assetId, c.side, c.price, c.size);
      touched.add(c.assetId);
    }
    if (touched.size) this.cross(touched);
  }

  private onTickSize(e: TickSizeChangeEvent): void {
    const m = this.byToken.get(e.assetId);
    if (m && e.newTickSize) m.tickSize = e.newTickSize;
  }

  /** One level of `R` changed: claim rule, tape shrink, queue clamp. */
  private levelUpdate(token: string, side: Side, price: bigint, size: bigint): void {
    const old = this.mirror.set(token, side, price, size);
    if (size >= old) return;
    const key = levelKey(token, side, price);
    this.tape.shrink(key, old - size, old, ++this.stamps);
    this.claims.clamp(token, side, price, size);
    for (const o of this.open.atLevel(key)) if (o.status === "LIVE") this.clampQueue(o);
  }

  /** `qA ≤ R + pending unpaired shrink` of the order's level. */
  private clampQueue(o: SimOrder): void {
    const cap = this.mirror.size(o.tokenId, o.side, o.price) + this.tape.pending(levelKey(o.tokenId, o.side, o.price));
    if (o.queueAhead > cap) {
      o.queueAhead = cap;
      this.touch(o);
    }
  }

  /** An unpaired shrink older than `W` was a cancel: the queue ahead of orders that saw it shrinks pro rata. */
  private onTapeCancel(key: string, s: TapeShrink): void {
    if (s.rBefore <= 0n) return;
    for (const o of this.open.atLevel(key)) {
      if (o.status !== "LIVE" || o.stamp >= s.stamp || o.queueAhead <= 0n) continue;
      o.queueAhead -= min(o.queueAhead, mulDiv(s.left, o.queueAhead, s.rBefore, "floor"));
      this.touch(o);
    }
  }

  private midOf(tokenId: string): bigint | null {
    const b = this.md.book(tokenId);
    const bid = b?.bids[0]?.price;
    const ask = b?.asks[0]?.price;
    if (bid === undefined || ask === undefined) return bid ?? ask ?? null;
    return divRound(bid + ask, 2n, "halfEven");
  }

  /** The wallet took `shares` of the external level: claim it and its complement mirror (not clamped to `R`). */
  private claim(wallet: Address, m: SimMarket, token: string, bookSide: Side, price: bigint, shares: bigint): void {
    this.claims.add(wallet, token, bookSide, price, shares);
    const comp = complementOf(m, token);
    if (comp) this.claims.add(wallet, ...mirrorOf(comp, bookSide, price), shares);
  }

  /* ------------------------------------------------------------ placement */

  /** Validates and places one `POST /order` item. */
  async place(key: SimApiKey, item: unknown): Promise<SubmitBody> {
    try {
      return await this.placeOrThrow(key, item);
    } catch (err) {
      if (err instanceof Reject) return rejectBody(err.message);
      throw err;
    }
  }

  private async placeOrThrow(key: SimApiKey, item: unknown): Promise<SubmitBody> {
    if (this.closed) throw new Reject("the exchange is closed");
    if (!isObj(item) || !isObj(item.order)) throw new Reject("Invalid order payload");
    if (item.owner !== key.apiKey) throw new Reject("the order owner has to be the owner of the API KEY");
    const orderType = String(item.orderType) as OrderType;
    if (!["GTC", "GTD", "FOK", "FAK"].includes(orderType)) throw new Reject("Invalid order payload: orderType");
    const postOnly = item.postOnly === true;
    if (postOnly && orderType !== "GTC" && orderType !== "GTD")
      throw new Reject("invalid post-only order: only GTC and GTD are supported");
    const w = item.order;
    for (const k of OUTCOME_ORDER_KEYS) if (w[k] === undefined) throw new Reject(`Invalid order payload: ${k}`);
    if (typeof w.salt !== "number" || !Number.isSafeInteger(w.salt) || w.salt < 0)
      throw new Reject("Invalid order payload: salt");
    if (w.signatureType !== SIGNATURE_TYPE.DEPOSIT_WALLET) throw new Reject("invalid signature type");
    for (const k of ["tokenId", "makerAmount", "takerAmount", "timestamp", "expiration"]) {
      if (typeof w[k] !== "string" || !/^\d{1,78}$/.test(w[k])) throw new Reject(`Invalid order payload: ${k}`);
    }
    const side = w.side;
    if (side !== "BUY" && side !== "SELL") throw new Reject("Invalid order payload: side");
    let maker: Address;
    let signer: Address;
    try {
      maker = getAddress(String(w.maker));
      signer = getAddress(String(w.signer));
    } catch {
      throw new Reject("Invalid order payload: maker");
    }
    if (maker !== key.wallet || signer !== key.wallet)
      throw new Reject("invalid signer: maker/signer must be the deposit wallet");
    const tokenId = String(w.tokenId);
    const makerAmount = BigInt(String(w.makerAmount));
    const takerAmount = BigInt(String(w.takerAmount));
    if (makerAmount <= 0n || takerAmount <= 0n) throw new Reject("Invalid order payload: amounts");
    const expiration = Number(w.expiration);
    if (orderType === "GTD") {
      if (!(expiration >= this.nowSec() + GTD_MIN_SEC)) throw new Reject("invalid expiration");
    } else if (w.expiration !== "0") throw new Reject("invalid expiration");

    const market = await this.resolveToken(tokenId);
    if (!market) throw new Reject(`the orderbook ${tokenId} does not exist`);
    const struct: OrderStruct = {
      salt: w.salt,
      maker,
      signer,
      tokenId: BigInt(tokenId),
      makerAmount,
      takerAmount,
      side,
      signatureType: SIGNATURE_TYPE.DEPOSIT_WALLET,
      timestamp: BigInt(String(w.timestamp)),
      metadata: String(w.metadata ?? "") as Hex,
      builder: String(w.builder ?? "") as Hex,
    };
    if (!/^0x[0-9a-fA-F]{64}$/.test(struct.metadata) || !/^0x[0-9a-fA-F]{64}$/.test(struct.builder))
      throw new Reject("Invalid order payload: metadata");
    const contracts = this.o.exchange ?? CONTRACTS;
    const exchange = market.negRisk ? contracts.negRiskExchange : contracts.exchange;
    const id = orderHash(struct, exchange);
    if (this.o.verifySignatures !== false && !this.o.bench)
      await this.verifySignature(String(w.signature), struct, exchange, key.signer);
    if (!this.o.bench) await this.ensureData(market, tokenId);

    // Everything below is synchronous up to the taker delay: no other request interleaves with the checks and the
    // match. The tick is read here, so a `tick_size_change` that arrived meanwhile applies.
    if (this.closed) throw new Reject("the exchange is closed");
    if (this.orders.has(id)) throw new Reject("Duplicated");
    if (market.closed || this.wallets.resolution(market.conditionId)) throw new Reject("the market is closed");
    if (!market.acceptingOrders) throw new Reject("the market is not accepting orders");
    const shares = side === "BUY" ? takerAmount : makerAmount;
    const usd = side === "BUY" ? makerAmount : takerAmount;
    const tick = decOf(market.tickSize);
    let price: bigint;
    if (orderType === "GTC" || orderType === "GTD") {
      if (shares % 10_000n !== 0n)
        throw new Reject(`order ${id} is invalid. Size (${fmt(shares)}) has more than 2 decimals`);
      if ((usd * ONE) % shares !== 0n)
        throw new Reject(`order ${id} is invalid. Price breaks minimum tick size rule: ${market.tickSize}`);
      price = (usd * ONE) / shares;
      if (price % tick !== 0n || price < tick || price > ONE - tick) {
        throw new Reject(
          `order ${id} is invalid. Price (${fmt(price)}) breaks minimum tick size rule: ${market.tickSize}`,
        );
      }
    } else {
      if (side === "BUY" && (makerAmount % 10_000n !== 0n || takerAmount % 10n !== 0n)) {
        throw new Reject(
          "invalid amounts, the market buy orders maker amount supports a max accuracy of 2 decimals, taker amount a max of 5 decimals",
        );
      }
      if (side === "SELL" && makerAmount % 10_000n !== 0n) {
        throw new Reject("invalid amounts, the market sell orders maker amount supports a max accuracy of 2 decimals");
      }
      price = side === "BUY" ? (usd * ONE) / shares : divRound(usd * ONE, shares, "ceil");
      if (price <= 0n || price > ONE)
        throw new Reject(
          `order ${id} is invalid. Price (${fmt(price)}) breaks minimum tick size rule: ${market.tickSize}`,
        );
    }
    // Min size is in shares and binds resting orders only: a market order (FOK / FAK) of either side below it is
    // accepted, a market BUY being bounded by the $1 marketable minimum instead.
    const resting = orderType === "GTC" || orderType === "GTD";
    if (resting && shares < market.minOrderSize)
      throw new Reject(
        `order ${id} is invalid. Size (${fmt(shares)}) lower than the minimum: ${fmt(market.minOrderSize)}`,
      );

    const index = market.tokens.findIndex((t) => t.tokenId === tokenId);
    const order: SimOrder = {
      id,
      owner: key.apiKey,
      wallet: key.wallet,
      market,
      tokenId,
      tokenIndex: index,
      side,
      orderType,
      postOnly,
      price,
      makerAmount,
      takerAmount,
      originalSize: shares,
      sizeMatched: 0n,
      status: "LIVE",
      createdAt: this.now(),
      expiration: orderType === "GTD" ? expiration : 0,
      associateTrades: [],
      queueAhead: 0n,
      seq: ++this.seq,
      tMatch: null,
      delayedUntil: null,
      stamp: 0,
    };
    if (this.o.bench) {
      const every = this.o.benchFillEvery ?? 0;
      if (every > 0 && order.seq % every === 0) {
        this.later(this.o.benchFillDelayMs ?? 50, () => {
          if (order.status === "LIVE")
            this.wallets.op("bench_fill", () => this.makerFill(order, left(order), { source: "print" }));
        });
      }
      return this.wallets.op("place", () => this.rest(order));
    }
    const plan = this.plan(order);
    if (plan.some((l) => l.kind === "sim" && l.order.wallet === order.wallet))
      throw new Reject(`order ${id} crosses the book`);
    if (postOnly && plan.length > 0) throw new Reject("invalid post-only order: order crosses book");
    if (plan.length > 0 && side === "BUY" && usd < ONE)
      throw new Reject(`invalid amount for a marketable BUY order ($${fmt(usd)}), min size: 1`);
    const guard = plan.length > 0 ? (this.o.takerGuard?.(market, tokenId) ?? null) : null;
    if (guard !== null) throw new Reject(guard);
    this.checkBalance(order, plan.length > 0);
    if (plan.length === 0) {
      if (orderType === "FOK") throw new Reject(FOK_KILLED);
      if (orderType === "FAK") throw new Reject(FAK_KILLED);
      return this.wallets.op("place", () => this.rest(order));
    }
    const delay = market.takerDelay;
    if (delay && delay.ms > 0) {
      this.wallets.op("place", () => {
        order.status = "DELAYED";
        order.delayedUntil = this.now() + delay.ms;
        this.orders.set(id, order);
        this.open.add(order);
        this.touch(order);
        if (delay.kind === "sports") this.orderEvent(order, "PLACEMENT");
      });
      if (delay.kind === "sports") {
        this.later(delay.ms, () => this.afterDelay(order));
        return acceptBody(id, "delayed");
      }
      // itode: the request is held, the answer is the match after the hold.
      try {
        await this.hold(delay.ms, order);
      } finally {
        this.held.delete(order);
      }
      const r = this.wallets.op("match", () => this.matchDelayed(order, true));
      if (typeof r === "string") throw new Reject(r);
      return r;
    }
    const r = this.wallets.op("place", () => this.execute(order, plan, false));
    if (typeof r === "string") throw new Reject(r);
    return r;
  }

  private async verifySignature(sigHex: string, o: OrderStruct, exchange: Address, expected: Address): Promise<void> {
    if (!/^0x[0-9a-fA-F]*$/.test(sigHex)) throw new Reject("invalid signature");
    const sig = Buffer.from(sigHex.slice(2), "hex");
    if (sig.length !== 65 + 64 + TYPE_LEN + 2 || sig.readUInt16BE(sig.length - 2) !== TYPE_LEN)
      throw new Reject("invalid signature");
    if (sig.subarray(129, 129 + TYPE_LEN).toString("utf8") !== ORDER_TYPE_STRING) throw new Reject("invalid signature");
    let ok: boolean;
    try {
      ok = await this.signers.recoversTo(typedDataSignDigest(o, exchange), sig.subarray(0, 65), expected);
    } catch {
      throw new Reject("invalid signature");
    }
    if (!ok) throw new Reject("invalid signature");
  }

  /** Cash / shares the wallet has committed to live and delayed orders. */
  private reserved(wallet: Address, tokenId: string | null, except?: SimOrder): bigint {
    let r = 0n;
    for (const o of this.open) {
      if (o === except || o.wallet !== wallet) continue;
      if (tokenId === null && o.side === "BUY")
        r += isMarketOrder(o) ? o.makerAmount : mulDiv(left(o), o.price, ONE, "ceil");
      if (tokenId !== null && o.side === "SELL" && o.tokenId === tokenId) r += left(o);
    }
    return r;
  }

  private checkBalance(o: SimOrder, marketable: boolean): void {
    const w = this.wallets.wallet(o.wallet);
    if (!w.approvalsOk) throw new Reject(NO_BALANCE);
    if (o.side === "SELL") {
      if (this.sellable(o.wallet, o.tokenId) - this.reserved(o.wallet, o.tokenId, o) < left(o))
        throw new Reject(NO_BALANCE);
      return;
    }
    const m = o.market;
    const need = isMarketOrder(o)
      ? o.makerAmount + maxFeeMarketBuy(o.makerAmount, m.feesEnabled, m.feeSchedule)
      : mulDiv(left(o), o.price, ONE, "ceil") +
        (marketable ? maxFeeLimit(left(o), o.price, m.feesEnabled, m.feeSchedule, o.postOnly) : 0n);
    if (w.cash - this.reserved(o.wallet, null, o) < need) throw new Reject(NO_BALANCE);
  }

  /** Shares of the wallet minus those of trades not MINED yet. */
  private sellable(wallet: Address, tokenId: string): bigint {
    return this.wallets.shares(wallet, tokenId) - (this.unmined.get(creditKey(wallet, tokenId)) ?? 0n);
  }

  /** Whether a resting fill of `shares` is covered: the same `cash − reserved` / shares path as placement. */
  private canPay(o: SimOrder, shares: bigint): boolean {
    const w = this.wallets.wallet(o.wallet);
    if (!w.approvalsOk) return false;
    if (o.side === "SELL") return this.sellable(o.wallet, o.tokenId) - this.reserved(o.wallet, o.tokenId, o) >= shares;
    return w.cash - this.reserved(o.wallet, null, o) >= mulDiv(shares, o.price, ONE, "ceil");
  }

  private rest(o: SimOrder, event: "PLACEMENT" | "UPDATE" = "PLACEMENT"): SubmitBody {
    this.enterBook(o);
    this.orders.set(o.id, o);
    this.orderEvent(o, event);
    return acceptBody(o.id, "live");
  }

  /** The order joins its level: behind the displayed size (`qA = R`), at `tMatch`. */
  private enterBook(o: SimOrder): void {
    o.status = "LIVE";
    o.queueAhead = this.mirror.size(o.tokenId, o.side, o.price);
    o.tMatch = this.now();
    o.stamp = ++this.stamps;
    o.delayedUntil = null;
    this.open.add(o);
    this.touch(o);
  }

  private close_(o: SimOrder, status: Exclude<SimOrderStatus, "LIVE" | "DELAYED">): void {
    o.status = status;
    this.open.delete(o);
    this.touch(o);
  }

  private afterDelay(o: SimOrder): void {
    this.wallets.op("match", () => this.matchDelayed(o, false));
  }

  /**
   * Match of a DELAYED order when its delay ends. `fresh` (itode hold): nothing was announced yet, a failure is
   * the reject text of the held request; else (sports) a failure cancels the announced order.
   */
  private matchDelayed(o: SimOrder, fresh: boolean): SubmitBody | string {
    if (o.status !== "DELAYED")
      return this.forced.get(o) ?? (this.closed ? "the exchange is closed" : "the market is closed");
    const fail = (why: string): string => {
      if (fresh) {
        this.orders.delete(o.id);
        this.open.delete(o);
        o.status = "CANCELED";
        this.touch(o);
      } else {
        this.close_(o, "CANCELED");
        this.orderEvent(o, "CANCELLATION");
      }
      return why;
    };
    if (this.closed) return fail("the exchange is closed");
    if (this.wallets.resolution(o.market.conditionId) || o.market.closed) return fail("the market is closed");
    const plan = this.plan(o);
    if (plan.some((l) => l.kind === "sim" && l.order.wallet === o.wallet))
      return fail(`order ${o.id} crosses the book`);
    try {
      this.checkBalance(o, plan.length > 0);
    } catch (err) {
      return fail(err instanceof Error ? err.message : NO_BALANCE);
    }
    if (plan.length === 0) {
      if (o.orderType === "FOK") return fail(FOK_KILLED);
      if (o.orderType === "FAK") return fail(FAK_KILLED);
      return this.rest(o, fresh ? "PLACEMENT" : "UPDATE");
    }
    const r = this.execute(o, plan, !fresh);
    return typeof r === "string" ? fail(r) : r;
  }

  /** Liquidity the order can take at its limit, best first. */
  private plan(o: SimOrder): Liquidity[] {
    const m = o.market;
    const comp = complementOf(m, o.tokenId);
    const ok = (p: bigint) => (o.side === "BUY" ? p <= o.price : p >= o.price);
    const out: Liquidity[] = [];
    const bookSide = opposite(o.side);
    for (const p of this.mirror.prices(o.tokenId, bookSide)) {
      if (!ok(p)) continue;
      const size = this.available(o.wallet, o.tokenId, bookSide, p);
      if (size > 0n) out.push({ kind: "ext", price: p, size, token: o.tokenId, bookSide });
    }
    for (const r of this.open) {
      if (r.status !== "LIVE" || r === o || (this.o.isolate && r.wallet !== o.wallet)) continue;
      const size = left(r);
      if (size <= 0n) continue;
      if (r.tokenId === o.tokenId && r.side !== o.side && ok(r.price))
        out.push({ kind: "sim", price: r.price, size, order: r });
      else if (comp !== null && r.tokenId === comp && r.side === o.side && ok(ONE - r.price))
        out.push({ kind: "sim", price: ONE - r.price, size, order: r });
    }
    return out.sort((a, b) => {
      if (a.price !== b.price) return better(o.side, a.price, b.price) ? -1 : 1;
      if (a.kind !== b.kind) return a.kind === "ext" ? -1 : 1;
      return a.kind === "sim" && b.kind === "sim" ? a.order.seq - b.order.seq : 0;
    });
  }

  /**
   * Fills the order against `plan` (source 1); a string is the kill / reject text (nothing changed). `announced`:
   * the order was already on the user channel (a sports-delayed order).
   */
  private execute(o: SimOrder, plan: Liquidity[], announced: boolean): SubmitBody | string {
    const m = o.market;
    const takes: { liq: Liquidity; shares: bigint }[] = [];
    const marketBuy = o.side === "BUY" && isMarketOrder(o);
    // A market BUY spends `makerAmount` exactly: the budget is kept in USD micros × ONE and the last level takes
    // round(rest / p) shares, so Σ shares × p rounds (half-even, `computeFill`) back to `makerAmount`.
    let budget = o.makerAmount * ONE;
    let leftShares = left(o);
    for (const liq of plan) {
      let shares: bigint;
      if (marketBuy) {
        if (budget <= 0n) break;
        if (liq.size * liq.price <= budget) {
          shares = liq.size;
          budget -= liq.size * liq.price;
        } else {
          shares = min(liq.size, divRound(budget, liq.price, "halfEven"));
          budget = 0n;
        }
      } else {
        if (leftShares <= 0n) break;
        shares = min(liq.size, leftShares);
        leftShares -= shares;
      }
      if (shares <= 0n) break;
      takes.push({ liq, shares });
    }
    const filled = takes.reduce((s, t) => s + t.shares, 0n);
    const full = marketBuy ? budget <= 0n : leftShares <= 0n;
    if (o.orderType === "FOK" && !full) return FOK_KILLED;
    if (o.orderType === "FAK" && filled === 0n) return FAK_KILLED;
    if (filled === 0n) return this.rest(o, announced ? "UPDATE" : "PLACEMENT");

    const legs: FillLeg[] = takes.map(({ liq, shares }) =>
      liq.kind === "ext"
        ? { assetId: o.tokenId, matchedAmount: shares, priceRaw: fmt(liq.price) }
        : { assetId: liq.order.tokenId, matchedAmount: shares, priceRaw: fmt(liq.order.price) },
    );
    const f = computeFill({ role: "taker", side: o.side, tokenId: o.tokenId, legs }, m);
    const w = this.wallets.wallet(o.wallet);
    if (
      o.side === "BUY"
        ? w.cash - this.reserved(o.wallet, null, o) < f.amount + f.fee
        : this.wallets.shares(o.wallet, o.tokenId) - this.reserved(o.wallet, o.tokenId, o) < filled
    ) {
      return NO_BALANCE;
    }

    const now = this.now();
    const trade: SimTrade = {
      id: randomUUID(),
      market: m,
      takerOrderId: o.id,
      takerOwner: o.owner,
      takerWallet: o.wallet,
      assetId: o.tokenId,
      outcome: outcomeOf(m, o.tokenId),
      side: o.side,
      size: filled,
      price: formatDec(divRound(f.amount * pow10(TRADE_PRICE_SCALE), filled, "halfEven"), TRADE_PRICE_SCALE),
      status: "MATCHED",
      matchTime: now,
      lastUpdate: now,
      makers: [],
      transactionHash: hex32(),
      deltas: [],
    };
    const makersTouched: SimOrder[] = [];
    for (const { liq: l, shares } of takes) {
      if (l.kind === "ext") {
        this.claim(o.wallet, m, l.token, l.bookSide, l.price, shares);
        trade.makers.push({
          orderId: hex32(),
          owner: randomUUID(),
          wallet: EXTERNAL_WALLET,
          assetId: l.token,
          outcome: outcomeOf(m, l.token),
          outcomeIndex: indexOf(m, l.token),
          side: l.bookSide,
          amount: shares,
          price: l.price,
        });
        this.o.onFill?.({
          source: "taker",
          order: o,
          shares,
          level: { tokenId: l.token, bookSide: l.bookSide, price: l.price },
        });
        continue;
      }
      const mo = l.order;
      mo.sizeMatched += shares;
      if (mo.sizeMatched >= mo.originalSize) this.close_(mo, "MATCHED");
      mo.associateTrades.push(trade.id);
      this.touch(mo);
      const mf = computeFill(
        {
          role: "maker",
          side: mo.side,
          tokenId: mo.tokenId,
          legs: [{ assetId: mo.tokenId, matchedAmount: shares, priceRaw: fmt(mo.price) }],
        },
        m,
      );
      trade.deltas.push(this.delta(mo.wallet, mo.tokenId, m, mo.side, shares, mf.amount, 0n));
      trade.makers.push({
        orderId: mo.id,
        owner: mo.owner,
        wallet: mo.wallet,
        assetId: mo.tokenId,
        outcome: outcomeOf(m, mo.tokenId),
        outcomeIndex: indexOf(m, mo.tokenId),
        side: mo.side,
        amount: shares,
        price: mo.price,
      });
      if (!makersTouched.includes(mo)) makersTouched.push(mo);
    }
    trade.deltas.unshift(this.delta(o.wallet, o.tokenId, m, o.side, filled, f.amount, f.fee));
    for (const d of trade.deltas) this.wallets.apply(d.wallet, d.tokenId, d.meta, d.d);

    o.sizeMatched += filled;
    if (o.sizeMatched > o.originalSize) o.originalSize = o.sizeMatched;
    o.associateTrades.push(trade.id);
    const rests = !full && (o.orderType === "GTC" || o.orderType === "GTD");
    if (rests) this.enterBook(o);
    else this.close_(o, "MATCHED");
    this.orders.set(o.id, o);
    this.trades.push(trade);
    this.wallets.emit({ kind: "trade", trade });
    this.orderEvent(o, announced ? "UPDATE" : rests ? "PLACEMENT" : "UPDATE");
    for (const mo of makersTouched) this.orderEvent(mo, "UPDATE");
    this.tradeEvents(trade);
    this.scheduleSettlement(trade);
    const buy = o.side === "BUY";
    return {
      success: true,
      errorMsg: "",
      orderID: o.id,
      status: rests ? "live" : "matched",
      makingAmount: fmt(buy ? f.amount : filled),
      takingAmount: fmt(buy ? filled : f.amount),
      transactionsHashes: isMarketOrder(o) ? [] : [trade.transactionHash],
      tradeIDs: [trade.id],
    };
  }

  /** Signed wallet deltas of one side of a fill: BUY pays `amount + fee`, SELL gets `amount − fee`. */
  private delta(
    wallet: Address,
    tokenId: string,
    m: SimMarket,
    side: Side,
    shares: bigint,
    amount: bigint,
    fee: bigint,
  ): Delta {
    const meta = metaOf(m, tokenId);
    if (side === "BUY") return { wallet, tokenId, meta, fee, d: { shares, cost: amount, cash: -(amount + fee) } };
    return {
      wallet,
      tokenId,
      meta,
      fee,
      d: { shares: -shares, cost: -this.wallets.basisOf(wallet, tokenId, shares), cash: amount - fee },
    };
  }

  /* ------------------------------------------------------------ resting fills */

  /** Source 2: external levels crossing resting orders of the touched tokens fill them at the order's price. */
  private cross(tokens: Set<string>): void {
    const list: SimOrder[] = [];
    for (const t of tokens) for (const o of this.open.ofToken(t)) if (o.status === "LIVE") list.push(o);
    if (list.length > 1) list.sort((a, b) => a.seq - b.seq);
    for (const o of list) {
      const opp = opposite(o.side);
      for (const p of this.mirror.crossing(o.tokenId, opp, o.price)) {
        if (o.status !== "LIVE" || left(o) <= 0n) break;
        const a = this.available(o.wallet, o.tokenId, opp, p);
        if (a <= 0n) continue;
        const f = min(left(o), a);
        if (!this.canPay(o, f)) break;
        this.claim(o.wallet, o.market, o.tokenId, opp, p, f);
        this.makerFill(o, f, { source: "cross", level: { tokenId: o.tokenId, bookSide: opp, price: p } });
      }
    }
  }

  /** Source 3: a real trade print (see the header). */
  private onTrade(e: LastTradePriceEvent): void {
    const m = this.byToken.get(e.assetId);
    if (!m || e.size === null || e.size <= 0n) return;
    if (e.transactionHash) {
      const k = `${e.transactionHash}|${e.assetId}|${e.price}|${e.size}`;
      if (this.prints.has(k)) return;
      this.prints.add(k);
      if (this.prints.size > PRINT_DEDUPE) this.prints.delete(this.prints.values().next().value!);
    }
    this.tape.advance();
    const t = e.assetId;
    const comp = complementOf(m, t);
    const x = e.price;
    // The frame of the print: the taker hit side `hit` of token t; complement orders are mirrored into it.
    const hit = opposite(e.side);
    const reach = (p: bigint) => (hit === "SELL" ? p <= x : p >= x);
    const takerFirst = (a: bigint, b: bigint) =>
      hit === "SELL" ? (a < b ? -1 : a > b ? 1 : 0) : a > b ? -1 : a < b ? 1 : 0;
    const lastTs = this.lastTs.get(m.conditionId.toLowerCase()) ?? 0;
    const late = e.timestamp !== null && lastTs - e.timestamp > this.tape.poolWindowMs;
    if (late) this.latePrints++;
    this.seenTs(m, e.timestamp);
    const key = (p: bigint) => levelKey(t, hit, p);

    interface Cand {
      o: SimOrder;
      /** Price in the frame. */
      p: bigint;
      /** The order's own level. */
      key: string;
      /** Unpaired shrinks at the level older than the order: ahead of it, not in `qA`. */
      before: bigint;
      eaten: bigint | null;
      reached: boolean;
    }
    const cands: Cand[] = [];
    for (const o of this.marketOrders(t, comp)) {
      if (o.status !== "LIVE" || o.market !== m || o.tMatch === null) continue;
      let p: bigint;
      if (o.tokenId === t && o.side === hit) p = o.price;
      else if (o.tokenId === comp && opposite(o.side) === hit) p = ONE - o.price;
      else continue; // a print whose taker side is the order's side never fills it
      if (!reach(p)) continue;
      const k = levelKey(o.tokenId, o.side, o.price);
      cands.push({ o, p, key: k, before: late ? 0n : this.tape.pending(k, o.stamp), eaten: null, reached: false });
    }
    // The per-token index yields the token's orders, then the complement's: back to creation order (the wallets' and
    // their events' order, as before the index).
    cands.sort((a, b) => a.o.seq - b.o.seq);

    // Pre-trade depth of the hit side up to x, best for the taker first: R + unpaired shrinks (not for a late print).
    const prices = new Set<bigint>([
      ...this.mirror.prices(t, hit),
      ...(late ? [] : this.tape.pendingPrices(t, hit)),
      ...cands.map((c) => c.p),
      x,
    ]);
    const levels = [...prices]
      .filter(reach)
      .sort(takerFirst)
      .map((p) => ({ p, depth: this.mirror.size(t, hit, p) + (late ? 0n : this.tape.pending(key(p))) }));

    // The real trade over those levels goes to the tape of each level and its mirror (a late print: nothing to pair).
    const paired = new Map<string, PairedPortion[]>();
    if (!late) {
      const record = (k: string, v: bigint) => paired.set(k, [...(paired.get(k) ?? []), ...this.tape.print(k, v)]);
      let real = e.size;
      for (const l of levels) {
        const v = l.p === x ? real : min(l.depth, real);
        if (v <= 0n) continue;
        real -= v;
        record(key(l.p), v);
        if (comp) record(levelKey(...mirrorOf(comp, hit, l.p)), v);
      }
    }

    // Each wallet's share: the taker volume walks the levels, eats the queue ahead of our orders, fills them, then
    // the external size behind them (our fills displace external volume, never add to it).
    const wallets = new Map<string, Cand[]>();
    for (const c of cands) wallets.set(c.o.wallet.toLowerCase(), [...(wallets.get(c.o.wallet.toLowerCase()) ?? []), c]);
    for (const own of wallets.values()) {
      let s = e.size;
      for (const l of levels) {
        if (s <= 0n) break;
        const here = own.filter((c) => c.p === l.p).sort((a, b) => a.o.stamp - b.o.stamp || a.o.seq - b.o.seq);
        let eaten = 0n;
        for (const c of here) {
          const e1 = min(pos(c.before + c.o.queueAhead - eaten), s);
          s -= e1;
          eaten += e1;
          c.eaten = eaten;
          c.reached = s > 0n;
          if (s <= 0n || (late && l.p === x) || c.o.status !== "LIVE") continue;
          const f = min(left(c.o), s);
          if (f <= 0n || !this.canPay(c.o, f)) continue;
          s -= f;
          this.makerFill(c.o, f, { source: "print", print: e });
        }
        s = pos(s - pos(l.depth - eaten));
      }
    }

    // Queue ahead: a trade-through that reached the order resets it; else it shrinks by the external volume eaten
    // ahead of the order (minus older shrinks, and minus shrinks already cut pro rata as cancels).
    for (const c of cands) {
      if (c.eaten === null || c.o.queueAhead <= 0n) continue;
      if (c.p !== x && c.reached) c.o.queueAhead = 0n;
      else {
        let credit = 0n;
        for (const pp of paired.get(c.key) ?? []) if (pp.cancelled && pp.stamp > c.o.stamp) credit += pp.amount;
        c.o.queueAhead -= min(c.o.queueAhead, pos(c.eaten - c.before - credit));
      }
      this.touch(c.o);
    }
  }

  /** The open orders of a token and of its complement. */
  private *marketOrders(t: string, comp: string | null): Iterable<SimOrder> {
    yield* this.open.ofToken(t);
    if (comp) yield* this.open.ofToken(comp);
  }

  /** A maker fill of a resting order at its own price (sources 2 / 3, bench). */
  private makerFill(o: SimOrder, shares: bigint, info: Omit<SimFill, "order" | "shares">): void {
    const m = o.market;
    const f = computeFill(
      {
        role: "maker",
        side: o.side,
        tokenId: o.tokenId,
        legs: [{ assetId: o.tokenId, matchedAmount: shares, priceRaw: fmt(o.price) }],
      },
      m,
    );
    const now = this.now();
    const trade: SimTrade = {
      id: randomUUID(),
      market: m,
      takerOrderId: hex32(),
      takerOwner: null,
      takerWallet: EXTERNAL_WALLET,
      assetId: o.tokenId,
      outcome: outcomeOf(m, o.tokenId),
      side: opposite(o.side),
      size: shares,
      price: fmt(o.price),
      status: "MATCHED",
      matchTime: now,
      lastUpdate: now,
      makers: [
        {
          orderId: o.id,
          owner: o.owner,
          wallet: o.wallet,
          assetId: o.tokenId,
          outcome: outcomeOf(m, o.tokenId),
          outcomeIndex: o.tokenIndex,
          side: o.side,
          amount: shares,
          price: o.price,
        },
      ],
      transactionHash: hex32(),
      deltas: [this.delta(o.wallet, o.tokenId, m, o.side, shares, f.amount, 0n)],
    };
    for (const d of trade.deltas) this.wallets.apply(d.wallet, d.tokenId, d.meta, d.d);
    o.sizeMatched += shares;
    o.associateTrades.push(trade.id);
    if (o.sizeMatched >= o.originalSize) this.close_(o, "MATCHED");
    else this.touch(o);
    this.trades.push(trade);
    this.wallets.emit({ kind: "trade", trade });
    this.orderEvent(o, "UPDATE");
    this.tradeEvents(trade);
    this.scheduleSettlement(trade);
    this.o.onFill?.({ ...info, order: o, shares });
  }

  /* ------------------------------------------------------------ settlement */

  /**
   * MINED at `mineMs`, CONFIRMED at `confirmMs` after the match (`elapsed` already passed, a restore). The shares the
   * trade credits are held until MINED; a RETRYING trade keeps them held until it FAILS.
   */
  private scheduleSettlement(t: SimTrade, elapsed = 0): void {
    const mine = this.o.mineMs ?? 3_000;
    const total = Math.max(mine, this.o.confirmMs ?? 5_000);
    // Decided once, when the trade matched: a trade restored as MINED has already passed.
    const fail = t.status === "RETRYING" || (t.status === "MATCHED" && this.random() < (this.o.failRate ?? 0));
    const held = mine > 0 && (t.status === "MATCHED" || t.status === "RETRYING");
    if (held) this.holdShares(t, 1n);
    if (t.status === "MATCHED")
      this.later(Math.max(0, mine - elapsed), () =>
        this.wallets.op("settle", () => {
          if (!fail && held) this.holdShares(t, -1n);
          this.setTradeStatus(t, fail ? "RETRYING" : "MINED");
        }),
      );
    this.later(Math.max(0, total - elapsed), () =>
      this.wallets.op("settle", () => {
        if (fail && held) this.holdShares(t, -1n);
        if (!fail) {
          // The event first, then the cash leaves `pending` (a repeated CONFIRMED after a reload is harmless).
          this.setTradeStatus(t, "CONFIRMED");
          for (const d of t.deltas) this.wallets.settle(d.wallet, d.d.cash);
          return;
        }
        for (const d of t.deltas) {
          this.wallets.apply(
            d.wallet,
            d.tokenId,
            d.meta,
            { shares: -d.d.shares, cost: -d.d.cost, cash: -d.d.cash },
            false,
          );
          this.wallets.settle(d.wallet, d.d.cash);
        }
        this.setTradeStatus(t, "FAILED");
      }),
    );
  }

  /** Adds (`1n`) or releases (`-1n`) the shares the trade credits to the not-yet-sellable ones. */
  private holdShares(t: SimTrade, sign: 1n | -1n): void {
    for (const d of t.deltas) {
      if (d.d.shares <= 0n) continue;
      const key = creditKey(d.wallet, d.tokenId);
      const v = (this.unmined.get(key) ?? 0n) + sign * d.d.shares;
      if (v > 0n) this.unmined.set(key, v);
      else this.unmined.delete(key);
    }
  }

  private setTradeStatus(t: SimTrade, s: SimTradeStatus): void {
    t.status = s;
    t.lastUpdate = this.now();
    this.wallets.emit({ kind: "trade", trade: t });
    this.tradeEvents(t);
  }

  private later(ms: number, fn: () => void): void {
    if (this.closed) return;
    const t = this.clock.set(() => {
      this.timers.delete(t);
      if (!this.closed) fn();
    }, ms);
    this.timers.add(t);
  }

  /** Taker-delay hold (itode); ends early on close (and on `cancelDelayed` of `order`). */
  private hold(ms: number, order?: SimOrder): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.holds.delete(done);
        resolve();
      };
      this.holds.add(done);
      if (order) this.held.set(order, done);
      this.later(ms, done);
    });
  }

  private nowSec(): number {
    return Math.floor(this.now() / 1000);
  }

  /* ------------------------------------------------------------ cancel, expiry, resolution, wallet ops */

  /**
   * Cancels one order of the wallet; the reason when it cannot. A partly filled order is cancelled with its
   * `size_matched`; a fully matched one is not (`already matched`, what the engine's `GONE_ON_VENUE` reads).
   */
  cancel(key: SimApiKey, id: string): string | null {
    const o = this.orders.get(id.toLowerCase());
    if (!o || o.wallet !== key.wallet) return "order not found";
    if (o.status === "DELAYED") return "Order is in matching delay, try again in a moment";
    if (o.status !== "LIVE") return "order can't be canceled, already matched or canceled";
    this.wallets.op("cancel", () => {
      this.close_(o, "CANCELED");
      this.orderEvent(o, "CANCELLATION");
    });
    return null;
  }

  /**
   * Paper: force-cancels a DELAYED order the way the venue does when the wallet is closed or the market
   * closes — unlike `cancel`, whose answer for a delayed order stays "in matching delay". An announced (sports)
   * order is cancelled with a CANCELLATION event; one whose request is still held (itode) is dropped unannounced and
   * the held request is rejected with `reason` at once. `false` when the order is not DELAYED.
   */
  cancelDelayed(id: string, reason = "the market is closed"): boolean {
    const o = this.orders.get(id.toLowerCase());
    if (!o || o.status !== "DELAYED") return false;
    this.forced.set(o, reason);
    this.wallets.op("cancel", () => {
      const release = this.held.get(o);
      if (release) {
        this.orders.delete(o.id);
        this.open.delete(o);
        o.status = "CANCELED";
        this.touch(o);
        release();
      } else {
        this.close_(o, "CANCELED");
        this.orderEvent(o, "CANCELLATION");
      }
    });
    return true;
  }

  /**
   * Paper: stops the market data of a market that has no LIVE / DELAYED orders (`false` = it has, nothing
   * changes). Its mirrored books are dropped; the next use subscribes again and seeds them from a fresh snapshot.
   */
  unsubscribeMarket(conditionId: string): boolean {
    const m = this.marketById(conditionId);
    if (!m) return false;
    for (const o of this.open) if (o.market === m) return false;
    const ids = m.tokens.map((t) => t.tokenId).filter((id) => this.subscribed.has(id));
    for (const id of ids) {
      this.subscribed.delete(id);
      this.mirror.drop(id);
    }
    if (ids.length) this.md.unsubscribe?.(ids);
    return true;
  }

  /** Whether the token's market data is subscribed. */
  isSubscribed(tokenId: string): boolean {
    return this.subscribed.has(tokenId);
  }

  /** Dead-man switch: cancels every live order of the API key. */
  cancelOwner(apiKey: string): string[] {
    const out: string[] = [];
    this.wallets.op("cancel", () => {
      for (const o of [...this.open]) {
        if (o.owner !== apiKey || o.status !== "LIVE") continue;
        this.close_(o, "CANCELED");
        this.orderEvent(o, "CANCELLATION");
        out.push(o.id);
      }
    });
    return out;
  }

  private expireGtd(): void {
    const cutoff = this.nowSec() + GTD_EARLY_SEC;
    for (const o of [...this.open]) {
      if (o.status === "LIVE" && o.orderType === "GTD" && o.expiration > 0 && o.expiration <= cutoff) {
        this.close_(o, "CANCELED");
        this.orderEvent(o, "CANCELLATION");
      }
    }
  }

  private onResolved(e: MarketResolvedEvent): void {
    if (e.winningAssetId) this.resolveMarket(e.market, e.winningAssetId);
  }

  /**
   * Resolves a market: open orders are cancelled, positions become redeemable. `outcome`: the winning token
   * (1 / 0), a payout vector per token (micros per share, e.g. 0.5 / 0.5) or `"voided"` (even split).
   */
  resolveMarket(conditionId: string, outcome: string | readonly bigint[] | "voided"): void {
    const m = this.marketById(conditionId);
    if (!m || this.wallets.resolution(m.conditionId)) return;
    const tokenIds = m.tokens.map((t) => t.tokenId);
    const payouts =
      outcome === "voided"
        ? voidPayouts(tokenIds)
        : typeof outcome === "string"
          ? winnerPayouts(tokenIds, outcome)
          : [...outcome];
    if (payouts.length !== tokenIds.length)
      throw new Error(`payouts of ${m.conditionId}: ${payouts.length} for ${tokenIds.length} tokens`);
    this.wallets.op("resolve", () => {
      m.closed = true;
      m.acceptingOrders = false;
      this.wallets.resolve({ conditionId: m.conditionId, tokenIds, payouts, voided: outcome === "voided" });
      for (const o of [...this.open]) {
        if (o.market !== m) continue;
        this.close_(o, "CANCELED_MARKET_RESOLVED");
        this.orderEvent(o, "CANCELLATION");
      }
    });
  }

  /** Instant redeem: pays each share its payout; returns the payout. */
  redeem(wallet: Address, conditionId: string): bigint {
    return this.wallets.redeem(wallet, conditionId);
  }

  deposit(wallet: Address, amount: bigint): void {
    this.wallets.deposit(wallet, amount);
  }

  /** What the wallet may withdraw: `min(cash, cash − pending) − reserved`. */
  withdrawable(wallet: Address): bigint {
    const w = this.wallets.peek(wallet);
    if (!w) return 0n;
    return pos(min(w.cash, w.cash - w.pending) - this.reserved(w.address, null));
  }

  /** Withdraws `amount` when it is withdrawable; `false` otherwise (nothing changes). */
  withdraw(wallet: Address, amount: bigint): boolean {
    if (amount <= 0n || this.withdrawable(wallet) < amount) return false;
    this.wallets.withdraw(wallet, amount);
    return true;
  }

  /* ------------------------------------------------------------ persistence */

  snapshot(): SimCoreSnapshot {
    const markets = new Map<string, SimMarket>();
    for (const m of this.byToken.values()) markets.set(m.conditionId, m);
    return {
      seq: this.seq,
      markets: [...markets.values()].map((m) => structuredClone(m)),
      wallets: this.wallets.snapshot(),
      orders: [...this.orders.values()].map(({ market, stamp: _stamp, ...o }) => ({
        ...o,
        associateTrades: [...o.associateTrades],
        conditionId: market.conditionId,
      })),
      trades: this.trades.map(({ market, ...t }) => ({ ...structuredClone(t), conditionId: market.conditionId })),
      claims: this.claims.all(),
    };
  }

  /**
   * Loads a snapshot into a fresh core (no changes are reported). Claims and queues are clamped to `R` when each
   * token's first book arrives; DELAYED orders match when their delay ends (at once when it passed); unsettled
   * trades settle at `matchTime + mineMs / confirmMs` (the shares of the unmined ones are held again).
   */
  restore(s: SimCoreSnapshot): void {
    if (this.orders.size > 0 || this.trades.length > 0) throw new Error("restore into a used exchange core");
    this.restoring = true;
    try {
      for (const m of s.markets) this.addMarket(m);
      const market = (id: Hex): SimMarket => {
        const m = this.marketById(id);
        if (!m) throw new Error(`restore: unknown market ${id}`);
        return m;
      };
      this.wallets.restore(s.wallets);
      for (const { conditionId, ...st } of s.orders) {
        const o: SimOrder = { ...st, associateTrades: [...st.associateTrades], market: market(conditionId), stamp: 0 };
        this.orders.set(o.id, o);
        if (o.status === "LIVE" || o.status === "DELAYED") this.open.add(o);
      }
      for (const { conditionId, ...st } of s.trades)
        this.trades.push({ ...structuredClone(st), market: market(conditionId) });
      for (const c of s.claims) this.claims.set(c.wallet, c.tokenId, c.bookSide, c.price, c.claimed);
      this.seq = Math.max(this.seq, s.seq);
    } finally {
      this.restoring = false;
    }
    const now = this.now();
    const touched = new Set<SimMarket>();
    for (const o of this.open) touched.add(o.market);
    for (const c of s.claims) {
      const m = this.byToken.get(c.tokenId);
      if (m) touched.add(m);
    }
    for (const m of touched) this.subscribeMarket(m);
    for (const o of this.open)
      if (o.status === "DELAYED") this.later(Math.max(0, (o.delayedUntil ?? now) - now), () => this.afterDelay(o));
    for (const t of this.trades) {
      if (t.status === "MATCHED" || t.status === "MINED" || t.status === "RETRYING")
        this.scheduleSettlement(t, now - t.matchTime);
    }
  }

  /* ------------------------------------------------------------ wire shapes */

  orderJson(o: SimOrder): Record<string, unknown> {
    return {
      id: o.id,
      status: o.status,
      owner: o.owner,
      maker_address: o.wallet,
      market: o.market.conditionId,
      asset_id: o.tokenId,
      side: o.side,
      original_size: fmt(o.originalSize),
      size_matched: fmt(o.sizeMatched),
      price: fmt(o.price),
      associate_trades: [...o.associateTrades],
      outcome: outcomeOf(o.market, o.tokenId),
      created_at: Math.floor(o.createdAt / 1000),
      expiration: String(o.expiration),
      order_type: o.orderType,
    };
  }

  /** The trade as seen by the API key `viewer` of `wallet`: TAKER when the wallet placed the taker order, else MAKER. */
  tradeJson(t: SimTrade, viewer: string, wallet: Address): Record<string, unknown> {
    const taker = t.takerWallet === wallet;
    return {
      id: t.id,
      taker_order_id: t.takerOrderId,
      market: t.market.conditionId,
      asset_id: t.assetId,
      side: t.side,
      size: fmt(t.size),
      price: t.price,
      fee_rate_bps: "0",
      status: t.status,
      match_time: String(Math.floor(t.matchTime / 1000)),
      last_update: String(Math.floor(t.lastUpdate / 1000)),
      outcome: t.outcome,
      owner: viewer,
      maker_address: wallet,
      trader_side: taker ? "TAKER" : "MAKER",
      bucket_index: 0,
      transaction_hash: t.transactionHash,
      maker_orders: t.makers.map((mk) => ({
        order_id: mk.orderId,
        owner: mk.owner,
        maker_address: mk.wallet,
        matched_amount: fmt(mk.amount),
        price: fmt(mk.price),
        fee_rate_bps: "",
        asset_id: mk.assetId,
        outcome: mk.outcome,
        outcome_index: mk.outcomeIndex,
        side: mk.side,
      })),
    };
  }

  /** Whether the wallet took part in the trade (taker or a maker). */
  involves(t: SimTrade, wallet: Address): boolean {
    return t.takerWallet === wallet || t.makers.some((mk) => mk.wallet === wallet);
  }

  /** API keys (with their wallets) that see the trade on the user channel. */
  private tradeViewers(t: SimTrade): [string, Address][] {
    const out = new Map<string, Address>();
    if (t.takerOwner) out.set(t.takerOwner, t.takerWallet);
    for (const mk of t.makers) if (mk.wallet !== EXTERNAL_WALLET) out.set(mk.owner, mk.wallet);
    return [...out];
  }

  private touch(o: SimOrder): void {
    if (!this.restoring) this.wallets.emit({ kind: "order", order: o });
  }

  private orderEvent(o: SimOrder, type: "PLACEMENT" | "UPDATE" | "CANCELLATION"): void {
    this.o.events.onUserEvent(o.owner, o.market.conditionId, {
      event_type: "order",
      type,
      ...this.orderJson(o),
      timestamp: String(this.now()),
    });
  }

  private tradeEvents(t: SimTrade): void {
    for (const [key, wallet] of this.tradeViewers(t)) {
      this.o.events.onUserEvent(key, t.market.conditionId, {
        event_type: "trade",
        type: "TRADE",
        ...this.tradeJson(t, key, wallet),
        timestamp: String(this.now()),
      });
    }
  }
}

export const FOK_KILLED = "order couldn't be fully filled. FOK orders are fully filled or killed.";
export const FAK_KILLED =
  "no orders found to match with FAK order. FAK orders are partially filled or killed if no match is found.";
export const NO_BALANCE = "not enough balance / allowance";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function complementOf(m: SimMarket, tokenId: string): string | null {
  if (m.tokens.length !== 2) return null;
  return m.tokens[0]!.tokenId === tokenId ? m.tokens[1]!.tokenId : m.tokens[0]!.tokenId;
}

const indexOf = (m: SimMarket, tokenId: string) => m.tokens.findIndex((t) => t.tokenId === tokenId);
const outcomeOf = (m: SimMarket, tokenId: string) => m.tokens[indexOf(m, tokenId)]?.outcome ?? "";

function metaOf(m: SimMarket, tokenId: string): PositionMeta {
  return {
    conditionId: m.conditionId,
    outcome: outcomeOf(m, tokenId),
    outcomeIndex: indexOf(m, tokenId),
    negRisk: m.negRisk,
    slug: m.slug,
    endDate: m.endDate === null ? null : new Date(m.endDate).toISOString(),
  };
}

function rejectBody(msg: string): SubmitBody {
  return {
    success: false,
    errorMsg: msg,
    orderID: "",
    status: "",
    makingAmount: "",
    takingAmount: "",
    transactionsHashes: [],
    tradeIDs: [],
  };
}

function acceptBody(id: string, status: "live" | "delayed" | "matched"): SubmitBody {
  return {
    success: true,
    errorMsg: "",
    orderID: id,
    status,
    makingAmount: "",
    takingAmount: "",
    transactionsHashes: [],
    tradeIDs: [],
  };
}
