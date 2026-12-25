/**
 * TradeBook: the venue's trades become fills of our orders.
 *
 * - A trade is booked into the bot's cash and position once per (trade, bucket, our order), whatever delivers it: the
 *   user channel, a replay by the reconciliation, or both.
 * - Its settlement status then follows the trade: MINED, CONFIRMED, or FAILED, which reverses the fill.
 * - A trade can arrive before its order is known here (the signed hash or the HTTP answer is still on its way): it
 *   waits, and becomes an unattributed fill with a warning when no order claims it. While an order of the account is
 *   searched for because its id was lost, the trade may be its fill and waits longer.
 * - Trades the operator made by hand with the same wallet are written without a bot.
 */
import { price as asPrice, shares, max, usd, type BotLogEvent, type LogCategory, type LogLevel } from "@astra/shared";
import type { Scheduler } from "../core/clock.js";
import {
  bookFill,
  bookedFillOf,
  mergePosition,
  openPosition,
  reverseFill,
  type BookedFill,
} from "../accounting/book.js";
import { AccountingError } from "../accounting/errors.js";
import { computeFill, type FillLeg, type LiquidityRole } from "../accounting/fills.js";
import type { EngineOrder, MarketRuntime, PositionState } from "../model.js";
import type { NotificationInput } from "../notifier.js";
import type { PersistWriter } from "../ports.js";
import { isFinalStatus } from "../risk/reserves.js";
import type { UserTradeEvent } from "../../venues/polymarket/user-ws.js";
import type { VenueTrade, VenueTradeStatus } from "../../venues/types.js";
import { botSet, positionRow, tradeDto, tradeRow, type TradeRecord } from "./dto.js";
import { fmtShares, shortHash, tradeText } from "./format.js";
import { NO_FEES } from "./order-record.js";
import type { UiPublisher } from "./publisher.js";
import type { BotRuntime } from "./runtime.js";

/** Final orders and closed positions stay addressable by their ids for late events. */
export const RETAIN_FINAL_MS = 300_000;
/** Booked fills (once settled) and unattributed trades are remembered for this long. */
const RETAIN_BOOKED_MS = 4 * RETAIN_FINAL_MS;

/** What booking needs from the engine; the router's host is one. */
export interface TradeHost {
  readonly scheduler: Scheduler;
  readonly persist: PersistWriter;
  readonly ui: UiPublisher;
  /** `pendingAttributionMs`: how long a trade of our API key waits for its order to be signed / indexed. */
  readonly config: { readonly pendingAttributionMs: number };
  now(): number;
  newId(): string;
  market(tokenId: string): MarketRuntime | undefined;
  runtime(botId: string): BotRuntime | undefined;
  /** The account's CLOB API key (the `owner` of its orders / trades on the user channel). */
  accountApiKey(accountId: string): string | undefined;
  /** The account's wallet (the `maker_address` of its orders), lower-case; manual fills are recognised by it. */
  accountWallet?(accountId: string): string | undefined;
  /** An account-level problem without a bot (unattributed fills of our API key). */
  warn?(accountId: string, message: string, context: Record<string, unknown>): void;
  log(
    botId: string,
    level: LogLevel,
    category: LogCategory,
    message: string,
    context?: Record<string, unknown>,
    event?: BotLogEvent,
  ): void;
  /** A fill or a reversal changed the bot's money: metrics, drawdown, stop-loss. */
  afterFill(rt: BotRuntime): void;
  /** Accounting could not book a fill of the bot: the bot goes to `error`. */
  botError(rt: BotRuntime, message: string): void;
  /** Something only the operator can put right. */
  notify(n: NotificationInput): void;
  /**
   * A fill was booked or its settlement status moved: the core keeps the account's real cash effective
   * (`real cash − Σ unsettled BUY + Σ unsettled SELL`) from it.
   */
  settlement?(rec: TradeRecord): void;
}

/** An order the book can fill, with the bot that owns it. */
export interface BookableOrder {
  readonly o: EngineOrder;
  readonly rt: BotRuntime;
}

/** The order side of a fill: the router keeps the status, the reserve and the strategy's updates. */
export interface OrderLedger<T extends BookableOrder> {
  /** By exchange order id (lower-case). */
  find(exchangeOrderId: string): T | undefined;
  /** An order of the account may be live without a known id. */
  searching(accountId: string): boolean;
  /** A trade proves that the order reached the venue. */
  reached(t: T): void;
  /** The filled quantities of the order grew. */
  matched(t: T): void;
  /** The fill is booked and delivered. */
  booked(t: T): void;
}

interface BookedTrade {
  rec: TradeRecord;
  pos: PositionState;
  booked: BookedFill;
  rt: BotRuntime;
}

interface PendingTrade {
  accountId: string;
  ev: UserTradeEvent;
}

/** A fill already in Postgres: the reconciliation replays the venue's trades and must not book it again. */
export interface SeedBooked {
  tradeId: string;
  exchangeOrderId: string;
  /** A bot's unsettled fill: its settlement still moves on (FAILED reverses it); `null` = only the key matters. */
  rec: TradeRecord | null;
  /** The position it was booked into (open in memory or loaded closed). */
  pos: PositionState | null;
}

const SETTLEMENT: Record<VenueTradeStatus, NonNullable<TradeRecord["settlementStatus"]>> = {
  MATCHED: "matched",
  RETRYING: "matched",
  MINED: "mined",
  CONFIRMED: "confirmed",
  FAILED: "failed",
};

/** One venue trade can settle in several buckets (transactions), each with its own status. */
function tradeIdOf(ev: UserTradeEvent): string {
  return ev.bucketIndex !== null && ev.bucketIndex > 0 ? `${ev.id}#${ev.bucketIndex}` : ev.id;
}

type MakerOrder = UserTradeEvent["makerOrders"][number];

function legOf(mo: MakerOrder): FillLeg | null {
  if (!mo.assetId || mo.matchedAmount === null || !mo.priceRaw) return null;
  return { assetId: mo.assetId, matchedAmount: mo.matchedAmount, priceRaw: mo.priceRaw };
}

/** The maker orders a taker met: the taker's fill is their sum. */
function takerLegs(ev: Pick<UserTradeEvent, "makerOrders">): FillLeg[] {
  return ev.makerOrders.map(legOf).filter((l): l is FillLeg => l !== null && l.matchedAmount > 0n);
}

export class TradeBook<T extends BookableOrder> {
  /** Booked fills by `<tradeId>:<exchangeOrderId>`. */
  private readonly fills = new Map<string, BookedTrade>();
  /** Trades of our API key whose order is not indexed yet, by exchange order id. */
  private readonly pendingTrades = new Map<string, PendingTrade[]>();
  /** Positions closed recently (UI reads them by id after they left `bot.positions`). */
  private readonly closed = new Map<string, PositionState>();
  /** Per account, fills known in Postgres since the reconciliation's `T` (`<tradeId>:<exchangeOrderId>`, skipped on replay). */
  private readonly settledKeys = new Map<string, Set<string>>();
  /** Unattributed fills (manual trading / our key without an order): key → row id and settlement. */
  private readonly unattributed = new Map<string, { id: string; status: string | null }>();

  constructor(
    private readonly host: TradeHost,
    private readonly orders: OrderLedger<T>,
  ) {}

  /** A trade of the user channel: fills our taker order, our maker orders, or both. */
  onTrade(accountId: string, ev: UserTradeEvent): void {
    const apiKey = this.host.accountApiKey(accountId);
    const tradeId = tradeIdOf(ev);
    const legs = takerLegs(ev);
    const wallet = this.host.accountWallet?.(accountId);
    const taker = ev.takerOrderId?.toLowerCase();
    if (taker) {
      const t = this.orders.find(taker);
      if (t) this.fill(t, "taker", legs, ev, tradeId);
      else if (ev.traderSide === "TAKER") {
        if (apiKey && ev.owner === apiKey) this.defer(taker, accountId, ev, "taker");
        else if (ev.owner) this.manualFill(accountId, "taker", taker, legs, ev, tradeId, false);
      }
    }
    for (const mo of ev.makerOrders) {
      const id = mo.orderId?.toLowerCase();
      const leg = legOf(mo);
      if (!id || !leg) continue;
      const t = this.orders.find(id);
      if (t) this.fill(t, "maker", [leg], ev, tradeId);
      else if (apiKey && mo.owner === apiKey) this.defer(id, accountId, ev, "maker");
      else if (wallet && mo.makerAddress?.toLowerCase() === wallet)
        this.manualFill(accountId, "maker", id, [leg], ev, tradeId, false, mo.side);
    }
  }

  private defer(exchangeOrderId: string, accountId: string, ev: UserTradeEvent, role: LiquidityRole): void {
    const h = this.host;
    let list = this.pendingTrades.get(exchangeOrderId);
    if (!list) this.pendingTrades.set(exchangeOrderId, (list = []));
    const entry = { accountId, ev };
    list.push(entry);
    const expire = (): void => {
      const l = this.pendingTrades.get(exchangeOrderId);
      if (!l) return;
      const i = l.indexOf(entry);
      if (i < 0) return;
      if (this.orders.searching(accountId)) {
        h.scheduler.after(h.config.pendingAttributionMs, expire);
        return;
      }
      l.splice(i, 1);
      if (l.length === 0) this.pendingTrades.delete(exchangeOrderId);
      // Still no order of ours: written unattributed with a warning.
      if (this.orders.find(exchangeOrderId)) return;
      if (role === "taker") {
        this.manualFill(accountId, role, exchangeOrderId, takerLegs(ev), ev, tradeIdOf(ev), true);
        return;
      }
      const ours = ev.makerOrders.filter((mo) => mo.orderId?.toLowerCase() === exchangeOrderId);
      const legs = takerLegs({ makerOrders: ours });
      this.manualFill(accountId, role, exchangeOrderId, legs, ev, tradeIdOf(ev), true, ours[0]?.side);
    };
    h.scheduler.after(h.config.pendingAttributionMs, expire);
  }

  /**
   * A fill of the account's wallet without a bot: manual trading, or an order of our API key that is not
   * attributed (`ours`, WARN). Written with `bot_id = null`; it only affects the unattributed positions.
   */
  private manualFill(
    accountId: string,
    role: LiquidityRole,
    exchangeOrderId: string,
    legs: FillLeg[],
    ev: UserTradeEvent,
    tradeId: string,
    ours: boolean,
    side: UserTradeEvent["side"] = ev.side,
  ): void {
    const h = this.host;
    const key = `${tradeId}:${exchangeOrderId}`;
    if (this.fills.has(key) || this.settledKeys.get(accountId)?.has(key)) return;
    const status = ev.status ? SETTLEMENT[ev.status] : "matched";
    const prev = this.unattributed.get(key);
    if (prev && prev.status === status) return;
    const tokenId = role === "taker" ? ev.assetId : legs[0]?.assetId;
    if (!side || !tokenId || legs.length === 0) return;
    const market = h.market(tokenId);
    let amounts;
    try {
      amounts = computeFill({ role, side, tokenId, legs }, market ?? NO_FEES);
    } catch {
      return;
    }
    const id = prev?.id ?? h.newId();
    this.unattributed.set(key, { id, status });
    if (!prev) h.scheduler.after(RETAIN_BOOKED_MS, () => this.unattributed.delete(key));
    const outcome = market?.tokens.find((x) => x.tokenId === tokenId)?.outcome ?? ev.outcome ?? "";
    h.persist.enqueue({
      kind: "trade",
      row: {
        id,
        botId: null,
        accountId,
        orderId: null,
        marketId: market?.id ?? ev.market ?? "",
        tokenId,
        outcome,
        exchangeTradeId: tradeId,
        exchangeOrderId,
        positionId: null,
        kind: "fill",
        side,
        liquidityRole: role,
        priceMicros: amounts.price,
        sharesMicros: amounts.shares,
        amountMicros: amounts.amount,
        feeMicros: amounts.fee,
        realizedPnlMicros: null,
        settlementStatus: status,
        txHash: ev.transactionHash,
        ts: ev.matchTime ?? ev.timestamp ?? h.now(),
      },
    });
    if (ours && !prev) {
      h.warn?.(
        accountId,
        `Unattributed fill of an Astra order ${shortHash(exchangeOrderId)}: ${side} ${fmtShares(amounts.shares)} shares ${outcome}`,
        {
          tradeId,
          exchangeOrderId,
        },
      );
    }
  }

  /** A trade of `GET /data/trades` replayed like a user-channel event (booked once per key). */
  replay(accountId: string, v: VenueTrade): void {
    this.onTrade(accountId, {
      id: v.id,
      takerOrderId: v.takerOrderId,
      market: v.market,
      assetId: v.assetId,
      side: v.side,
      size: v.size,
      price: v.price,
      priceRaw: v.priceRaw,
      feeRateBps: v.feeRateBps,
      status: v.status,
      rawStatus: v.status,
      matchTime: v.matchTime,
      lastUpdate: v.lastUpdate,
      outcome: v.outcome,
      owner: v.owner,
      makerAddress: v.makerAddress,
      traderSide: v.traderSide,
      makerOrders: v.makerOrders.map((m) => ({
        orderId: m.orderId,
        owner: m.owner,
        makerAddress: m.makerAddress,
        assetId: m.assetId,
        matchedAmount: m.matchedAmount,
        price: m.price,
        priceRaw: m.priceRaw,
        side: m.side,
        outcome: m.outcome,
        outcomeIndex: null,
        feeRateBps: m.feeRateBps,
      })),
      transactionHash: v.transactionHash,
      bucketIndex: v.bucketIndex,
      timestamp: v.lastUpdate ?? v.matchTime,
    });
  }

  /** The order is known now: books the trades that waited for it. */
  retryPending(exchangeOrderId: string): void {
    const list = this.pendingTrades.get(exchangeOrderId);
    if (!list) return;
    this.pendingTrades.delete(exchangeOrderId);
    for (const p of list) this.onTrade(p.accountId, p.ev);
  }

  private fill(t: T, role: LiquidityRole, legs: FillLeg[], ev: UserTradeEvent, tradeId: string): void {
    const h = this.host;
    const o = t.o;
    const key = `${tradeId}:${o.exchangeOrderId?.toLowerCase()}`;
    const status = ev.status;
    const prev = this.fills.get(key);
    if (prev) {
      if (status) this.settle(prev, status, ev.transactionHash);
      return;
    }
    if (this.settledKeys.get(t.o.accountId)?.has(key)) return;
    // A fill that never settles is never booked.
    if (status === "FAILED") return;
    // A trade on the user channel can beat the HTTP answer: it proves the order reached the venue, so the
    // `accepted` update and the `Placed` log come before the fill.
    if (!isFinalStatus(o.status)) this.orders.reached(t);
    const rt = t.rt;
    const bot = rt.state;
    const market = h.market(o.tokenId);
    const ts = ev.matchTime ?? ev.timestamp ?? h.now();
    let amounts;
    try {
      amounts = computeFill({ role, side: o.side, tokenId: o.tokenId, legs }, market ?? NO_FEES);
    } catch (err) {
      h.log(bot.id, "ERROR", "TRADE", `Cannot book trade ${shortHash(tradeId)}: ${(err as Error).message}`, {
        tradeId,
        clientOrderId: o.id,
      });
      return;
    }
    let pos = bot.positions.get(o.tokenId);
    if (!pos || pos.status !== "open") {
      pos = openPosition(
        {
          id: h.newId(),
          botId: bot.id,
          accountId: bot.accountId,
          marketId: o.marketId,
          tokenId: o.tokenId,
          outcome: o.outcome,
        },
        ts,
      );
    }
    let eff;
    try {
      eff = bookFill(bot.acct, pos, amounts, ts);
    } catch (err) {
      const msg = err instanceof AccountingError ? err.message : String(err);
      h.log(bot.id, "ERROR", "TRADE", `Cannot book trade ${shortHash(tradeId)}: ${msg}`, {
        tradeId,
        clientOrderId: o.id,
      });
      h.botError(rt, `Accounting error: ${msg}`);
      return;
    }
    if (pos.status === "open") bot.positions.set(o.tokenId, pos);
    else {
      if (bot.positions.get(o.tokenId) === pos) bot.positions.delete(o.tokenId);
      this.keepClosed(pos);
    }
    o.filled += amounts.shares;
    o.filledAmount += amounts.amount;
    o.filledFees += amounts.fee;
    o.venueMatched = max(o.venueMatched, o.filled);
    this.orders.matched(t);

    const now = h.now();
    const rec: TradeRecord = {
      id: h.newId(),
      botId: bot.id,
      accountId: bot.accountId,
      orderId: o.id,
      marketId: o.marketId,
      tokenId: o.tokenId,
      outcome: o.outcome,
      exchangeTradeId: tradeId,
      exchangeOrderId: o.exchangeOrderId,
      positionId: pos.id,
      kind: "fill",
      side: o.side,
      liquidityRole: role,
      price: amounts.price,
      shares: amounts.shares,
      amount: amounts.amount,
      fee: amounts.fee,
      realizedPnl: o.side === "SELL" ? eff.booked.realized : null,
      settlementStatus: status ? SETTLEMENT[status] : "matched",
      txHash: ev.transactionHash,
      ts,
    };
    this.remember(key, { rec, pos, booked: eff.booked, rt });
    h.settlement?.(rec);
    h.persist.enqueue({ kind: "trade", row: tradeRow(rec) });
    h.persist.enqueue({ kind: "position", row: positionRow(pos, now) });
    h.persist.enqueue({ kind: "bot.update", id: bot.id, set: botSet(bot, now) });
    h.ui.trade(bot.id, tradeDto(rec));
    h.ui.position(bot.id, pos.id);
    h.ui.metrics(bot.id);
    h.ui.account(bot.accountId);
    h.log(
      bot.id,
      "INFO",
      "TRADE",
      tradeText(o.side, amounts.shares, o.outcome, amounts.price, amounts.fee, rec.realizedPnl),
      {
        clientOrderId: o.id,
        tradeId,
        role,
      },
    );
    rt.deliver("onFill", (i) =>
      i.onFill?.({
        clientOrderId: o.id,
        tokenId: o.tokenId,
        marketId: o.marketId,
        side: o.side,
        price: asPrice(amounts.price),
        shares: shares(amounts.shares),
        amount: usd(amounts.amount),
        fee: usd(amounts.fee),
        role,
        ts,
      }),
    );
    this.orders.booked(t);
    h.afterFill(rt);
  }

  /**
   * Keeps a booked fill for the later events of its trade. It is forgotten only after the trade has settled: without
   * it a late MINED would book the same trade again and a late FAILED would not reverse it.
   */
  private remember(key: string, b: BookedTrade): void {
    this.fills.set(key, b);
    const evict = (): void => {
      const s = b.rec.settlementStatus;
      if (s === "matched" || s === "mined") this.host.scheduler.after(RETAIN_BOOKED_MS, evict);
      else this.fills.delete(key);
    };
    this.host.scheduler.after(RETAIN_BOOKED_MS, evict);
  }

  /** Settlement progress of a booked fill; FAILED reverses it. */
  private settle(b: BookedTrade, status: VenueTradeStatus, txHash: string | null): void {
    const h = this.host;
    const next = SETTLEMENT[status];
    const rec = b.rec;
    if (rec.settlementStatus === "failed" || rec.settlementStatus === next) return;
    if (txHash) rec.txHash = txHash;
    const bot = b.rt.state;
    const now = h.now();
    if (status !== "FAILED") {
      // Never back from mined / confirmed to matched (RETRYING).
      if (next === "matched") return;
      if (rec.settlementStatus === "confirmed") return;
      rec.settlementStatus = next;
      h.settlement?.(rec);
      h.persist.enqueue({ kind: "trade", row: tradeRow(rec) });
      h.ui.trade(bot.id, tradeDto(rec));
      return;
    }
    rec.settlementStatus = "failed";
    h.settlement?.(rec);
    const pos = b.pos;
    try {
      const eff = reverseFill(bot.acct, pos, b.booked, now);
      const open = bot.positions.get(pos.tokenId);
      if (eff.reopened) {
        this.closed.delete(pos.id);
        if (open && open !== pos) {
          mergePosition(bot.acct, open, pos, now);
          // Nothing is left in `pos`: it is closed without counting as a closed trade.
          pos.status = "closed";
          pos.closedAt = now;
          h.persist.enqueue({ kind: "position", row: positionRow(open, now) });
          h.ui.position(bot.id, open.id);
          if (open.status !== "open") {
            bot.positions.delete(open.tokenId);
            this.keepClosed(open);
          }
        } else {
          bot.positions.set(pos.tokenId, pos);
        }
      }
      if (eff.empty && pos.status === "open") {
        // Nothing of the position remains: closed without counting as a closed trade.
        pos.status = "closed";
        pos.closedAt = now;
      }
      if (pos.status !== "open") {
        if (bot.positions.get(pos.tokenId) === pos) bot.positions.delete(pos.tokenId);
        this.keepClosed(pos);
      }
    } catch (err) {
      h.log(
        bot.id,
        "ERROR",
        "TRADE",
        `Cannot reverse failed trade ${shortHash(rec.exchangeTradeId ?? rec.id)}: ${(err as Error).message}`,
        {
          tradeId: rec.exchangeTradeId,
        },
      );
      // Its market is resolved and the payout is booked on shares that never arrived: the money of the bot is wrong.
      h.notify({
        severity: "error",
        title: `${bot.name}: a failed trade is still in the books`,
        message:
          `${rec.side === "BUY" ? "A buy" : "A sell"} of ${fmtShares(rec.shares)} shares ${rec.outcome} failed to settle ` +
          "after its market was resolved. The cash and PnL of the bot still include it. Compare them with the account.",
        link: `/bots/${bot.id}`,
        dedupeKey: `unreversed:${rec.id}`,
      });
      h.persist.enqueue({ kind: "trade", row: tradeRow(rec) });
      return;
    }
    h.persist.enqueue({ kind: "trade", row: tradeRow(rec) });
    h.persist.enqueue({ kind: "position", row: positionRow(pos, now) });
    h.persist.enqueue({ kind: "bot.update", id: bot.id, set: botSet(bot, now) });
    h.ui.trade(bot.id, tradeDto(rec));
    h.ui.position(bot.id, pos.id);
    h.ui.metrics(bot.id);
    h.ui.account(bot.accountId);
    h.log(
      bot.id,
      "ERROR",
      "TRADE",
      `Trade ${shortHash(rec.exchangeTradeId ?? rec.id)} failed on-chain: ${rec.side === "BUY" ? "buy" : "sale"} of ${fmtShares(rec.shares)} shares ${rec.outcome} reversed`,
      { tradeId: rec.exchangeTradeId, txHash: rec.txHash },
    );
    h.afterFill(b.rt);
  }

  /**
   * Fills persisted before a restart: an unsettled one is registered as booked (its settlement moves on, FAILED
   * reverses it); a settled one only blocks a second booking of a replayed trade.
   */
  seed(accountId: string, entries: readonly SeedBooked[]): void {
    const keys = new Set<string>();
    this.settledKeys.set(accountId, keys);
    for (const { tradeId, exchangeOrderId, rec, pos } of entries) {
      const key = `${tradeId}:${exchangeOrderId.toLowerCase()}`;
      const rt = rec ? this.host.runtime(rec.botId) : undefined;
      const unsettled = rec?.settlementStatus === "matched" || rec?.settlementStatus === "mined";
      if (!rec || !unsettled || !pos || !rt || rec.side === null || this.fills.has(key)) {
        keys.add(key);
        continue;
      }
      const booked = bookedFillOf(pos.id, rec.side, rec.shares, rec.amount, rec.fee, rec.realizedPnl);
      this.remember(key, { rec, pos, booked, rt });
    }
  }

  /** A booked or seeded fill (tests / reconciliation). */
  isBooked(accountId: string, tradeId: string, exchangeOrderId: string): boolean {
    const key = `${tradeId}:${exchangeOrderId.toLowerCase()}`;
    return this.fills.has(key) || (this.settledKeys.get(accountId)?.has(key) ?? false);
  }

  /** An open position of the bot, or one closed recently. */
  position(botId: string, positionId: string): PositionState | undefined {
    const p = this.closed.get(positionId);
    return p && p.botId === botId ? p : undefined;
  }

  private keepClosed(pos: PositionState): void {
    this.closed.set(pos.id, pos);
    this.host.scheduler.after(RETAIN_FINAL_MS, () => {
      if (this.closed.get(pos.id) === pos && pos.status !== "open") this.closed.delete(pos.id);
    });
  }
}
