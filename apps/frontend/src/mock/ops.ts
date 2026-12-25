import type {
  ActionNotAllowedDetails,
  Account,
  ActivityItem,
  Bot,
  BotLog,
  BotLogEvent,
  BudgetLedgerEntry,
  EquityPoint,
  LedgerType,
  LogCategory,
  LogLevel,
  Market,
  Notification,
  Order,
  OrderSide,
  Position,
  Severity,
  StatusReason,
  StrategyManifest,
  Trade,
} from "@astra/shared";
import {
  abs,
  ACCOUNT_STATUS_LABELS,
  ApiError,
  fromDec,
  isStopLossBreached,
  max,
  min,
  mulDiv,
  notional,
  ONE,
  percentToRatio,
  roundSize,
  stopLossThreshold,
  toDec,
  TRADABLE_ACCOUNT_STATUSES,
} from "@astra/shared";
import { publish } from "@/realtime/mock";
import { activityFromLedger, activityFromLog } from "./activity";
import { addMarket, db, logsOf, market, marketsMap, markDirty, markLogsDirty, nextLogId } from "./db";
import {
  accountPositionsValue,
  allocatedCash,
  bookBuy,
  bookSell,
  computeBotMetrics,
  costBasis,
  deriveAccountStatus,
  emptyBotData,
  feeOf,
  isOpenOrder,
  markPositions,
  MAX_FEE_RATE,
  releaseAll,
  reservedOf,
  reservedOfOrders,
  tradeCashFlow,
  unrealizedOf,
  withMaxFee,
} from "./metrics";
import { Rng } from "./rng";
import { MM_MARKETS, newWindowMarket, SERIES, windowMarketId } from "./seed/markets";
import type { BotData } from "./types";
import { MAX_ACTIVITY_PER_BOT, MAX_LOGS_PER_BOT } from "./types";
import {
  CENT,
  fmtCents,
  fmtShares,
  fmtSignedUsd,
  fmtUsd,
  iso,
  ms,
  priceMicro,
  QUARTER,
  SEC,
  shortHash,
  snapPrice,
  utcHM,
} from "./util";

export { isOpenOrder, reservedOf } from "./metrics";

/* ================================================================ basics */

export const rng = Rng.live();
export const now = (): number => Date.now();
export const newId = (prefix: string): string => `${prefix}_${rng.hex(12)}`;
export const newOrderId = (): string => `0x${rng.hex(64)}`;

const MAX_NOTIFICATIONS = 200;
const MM_IDS = new Set(MM_MARKETS.map((m) => m.id));

export function findBot(id: string): Bot | undefined {
  return db().bots.find((b) => b.id === id);
}

export function findAccount(id: string): Account | undefined {
  return db().accounts.find((a) => a.id === id);
}

export function findStrategy(id: string): StrategyManifest | undefined {
  return db().strategies.find((s) => s.id === id);
}

export function dataOf(botId: string): BotData {
  const all = db().botData;
  let d = all[botId];
  if (!d) {
    d = emptyBotData();
    all[botId] = d;
  }
  return d;
}

/**
 * Fee rate (micro-units) by market kind: 15-min series 0.6% (`MAX_FEE_RATE`, the rate open BUYs reserve for),
 * market-maker markets 0%, everything else 0.2%.
 */
export function feeRate(m: Market | undefined): bigint {
  if (!m) return 2_000n;
  if (m.seriesId) return MAX_FEE_RATE;
  if (MM_IDS.has(m.id)) return 0n;
  return 2_000n;
}

export function openPositionsOf(botId: string): Position[] {
  return dataOf(botId).positions.filter((p) => p.status === "open");
}

export function openOrdersOf(botId: string): Order[] {
  return dataOf(botId).orders.filter(isOpenOrder);
}

/** Cash reserved by the bot's open BUY orders (micro-units). */
export function reservedCash(botId: string): bigint {
  return reservedOfOrders(dataOf(botId).orders);
}

/** `cash − reserved` of a bot (micro-units). */
export function freeCashOf(bot: Bot): bigint {
  return fromDec(bot.metrics.cash) - reservedCash(bot.id);
}

/** Adds a cash flow to the account's real cash (the derived fields are refreshed on flush). */
export function addRealCash(a: Account | undefined, delta: bigint): void {
  if (!a || delta === 0n) return;
  a.realCash = toDec(fromDec(a.realCash) + delta);
  a.realCashEffective = a.realCash;
}

export function isAccountTradable(a: Account | undefined): boolean {
  return !!a && !a.deleted && TRADABLE_ACCOUNT_STATUSES.includes(a.status);
}

/* ================================================================ publishing (batched per microtask) */

interface Touched {
  positions: Set<string> | "all";
  orders: Set<string> | "all";
}

/** What changed on a bot: the positions / orders to upsert (`true` = every one of the bot's). */
export interface TouchWhat {
  positions?: readonly Position[] | true;
  orders?: readonly Order[] | true;
}

const touchedBots = new Map<string, Touched>();
/** Last published bot entity without metrics / runtime (a `bot` event goes out only when it changes). */
const lastBotJson = new Map<string, string>();
const touchedAccounts = new Set<string>();
const pendingTrades = new Map<string, Trade[]>();
const pendingLogs = new Map<string, BotLog[]>();
const changedMarkets = new Map<string, Market>();
const lastAccountJson = new Map<string, string>();
let flushQueued = false;

function queueFlush(): void {
  if (flushQueued) return;
  flushQueued = true;
  queueMicrotask(flushTouched);
}

function mergeTouched(
  cur: Set<string> | "all",
  add: readonly { id: string }[] | true | undefined,
): Set<string> | "all" {
  if (cur === "all" || add === undefined) return cur;
  if (add === true) return "all";
  for (const x of add) cur.add(x.id);
  return cur;
}

export function touchBot(botId: string, what: TouchWhat = {}): void {
  const t = touchedBots.get(botId) ?? { positions: new Set<string>(), orders: new Set<string>() };
  t.positions = mergeTouched(t.positions, what.positions);
  t.orders = mergeTouched(t.orders, what.orders);
  touchedBots.set(botId, t);
  markDirty();
  queueFlush();
}

export function touchAccount(accountId: string, force = false): void {
  touchedAccounts.add(accountId);
  if (force) lastAccountJson.delete(accountId);
  markDirty();
  queueFlush();
}

export function marketChanged(m: Market): void {
  changedMarkets.set(m.id, m);
  markDirty();
  queueFlush();
}

export function runtimeOf(bot: Bot, t = now()): number {
  const sim = db().sim;
  const base = sim.runtimeBase[bot.id] ?? 0;
  const since = bot.status === "running" ? sim.runningSince[bot.id] : undefined;
  return Math.round(base + (since !== undefined ? Math.max(0, t - since) / 1000 : 0)); // seconds, not money
}

/** Recomputes a bot's metrics and runtime from its data. */
export function refreshBot(bot: Bot, t = now()): void {
  bot.metrics = computeBotMetrics(dataOf(bot.id), marketsMap(), t);
  bot.runtimeSec = runtimeOf(bot, t);
}

/** Recomputes positions value and status of an account. Returns true if the status changed. */
export function refreshAccount(a: Account): boolean {
  const d = db();
  const before = a.status;
  a.positionsValue = toDec(accountPositionsValue(d, a.id));
  // Fills settle instantly in the mock, so there are no unsettled fills: effective = real cash.
  a.realCashEffective = a.realCash;
  a.unallocated = toDec(fromDec(a.realCash) - allocatedCash(d, a.id));
  const st = deriveAccountStatus(d, a);
  a.status = st.status;
  if (st.statusMessage) a.statusMessage = st.statusMessage;
  else delete a.statusMessage;
  return before !== a.status;
}

const newestFirst = <T>(list: T[], ts: (x: T) => string): T[] =>
  list
    .map((x, i) => ({ x, i }))
    .sort((a, b) => ms(ts(b.x)) - ms(ts(a.x)) || b.i - a.i)
    .map((e) => e.x);

export const positionsNewestFirst = (botId: string): Position[] =>
  newestFirst(dataOf(botId).positions, (p) => p.openedAt);
export const ordersNewestFirst = (botId: string): Order[] => newestFirst(dataOf(botId).orders, (o) => o.createdAt);

function pick<T extends { id: string }>(list: readonly T[], ids: Set<string> | "all"): T[] {
  if (ids === "all") return [...list];
  return list.filter((x) => ids.has(x.id));
}

const botSignature = (bot: Bot): string => JSON.stringify({ ...bot, metrics: null, runtimeSec: null });

/** Publishes everything touched since the last flush. The API calls it before resolving a mutation. */
export function flushTouched(): void {
  flushQueued = false;
  const t = now();

  if (changedMarkets.size) {
    const markets = [...changedMarkets.values()];
    changedMarkets.clear();
    publish("prices", { type: "markets", markets });
  }

  for (const [botId, trades] of pendingTrades) {
    publish(`bot:${botId}`, { type: "trades", botId, upsert: trades });
  }
  pendingTrades.clear();

  const bots = [...touchedBots];
  touchedBots.clear();
  for (const [botId, what] of bots) {
    const bot = findBot(botId);
    if (!bot) continue;
    refreshBot(bot, t);
    const data = dataOf(botId);
    const positions = pick(data.positions, what.positions);
    const orders = pick(data.orders, what.orders);
    if (positions.length) publish(`bot:${botId}`, { type: "positions", botId, upsert: positions });
    if (orders.length) publish(`bot:${botId}`, { type: "orders", botId, upsert: orders });
    // Status / config / activity changes go out as the whole entity; otherwise only the metrics.
    const sig = botSignature(bot);
    if (lastBotJson.get(botId) !== sig) {
      lastBotJson.set(botId, sig);
      publish(`bot:${botId}`, { type: "bot", bot });
    } else {
      publish(`bot:${botId}`, { type: "metrics", botId, metrics: bot.metrics });
    }
    touchedAccounts.add(bot.accountId);
  }

  for (const [botId, logs] of pendingLogs) {
    publish(`bot:${botId}:logs`, { type: "logs", botId, logs });
  }
  pendingLogs.clear();

  const accounts = [...touchedAccounts];
  touchedAccounts.clear();
  for (const id of accounts) {
    const a = findAccount(id);
    if (!a) continue;
    refreshAccount(a);
    const json = JSON.stringify(a);
    if (lastAccountJson.get(id) === json) continue;
    lastAccountJson.set(id, json);
    publish(`account:${id}`, { type: "account", account: a });
  }
}

/** Forgets publish bookkeeping (Reset demo data). */
export function resetPublishState(): void {
  touchedBots.clear();
  touchedAccounts.clear();
  pendingTrades.clear();
  pendingLogs.clear();
  changedMarkets.clear();
  lastAccountJson.clear();
  lastBotJson.clear();
  flushQueued = false;
}

/* ================================================================ logs, activity, notifications */

export function addActivity(item: ActivityItem): void {
  // The item carries its bot's mode; the client routes it to that scope's feed.
  item.mode = findBot(item.botId)?.mode ?? "live";
  const list = db().activity;
  list.push(item);
  const own = (a: ActivityItem) => a.botId === item.botId;
  if (list.filter(own).length > MAX_ACTIVITY_PER_BOT) list.splice(list.findIndex(own), 1);
  markDirty();
  publish("activity", { type: "activity", item });
}

export function addLog(
  botId: string,
  level: LogLevel,
  category: LogCategory,
  message: string,
  context?: Record<string, unknown>,
  ts = now(),
  event?: BotLogEvent,
): BotLog {
  const log: BotLog = { id: nextLogId(botId), botId, ts: iso(ts), level, category, message };
  if (context) log.context = context;
  if (event) log.event = event;
  const list = logsOf(botId);
  list.push(log);
  if (list.length > MAX_LOGS_PER_BOT) list.splice(0, list.length - MAX_LOGS_PER_BOT);
  markLogsDirty(botId);
  const pending = pendingLogs.get(botId) ?? [];
  pending.push(log);
  pendingLogs.set(botId, pending);
  queueFlush();
  const bot = findBot(botId);
  if (bot && level !== "DEBUG") bot.lastActiveAt = log.ts;
  const item = activityFromLog(log);
  if (item) addActivity(item);
  return log;
}

export function notify(severity: Severity, title: string, message: string, link?: string): Notification {
  const n: Notification = { id: newId("ntf"), ts: iso(now()), severity, title, message, read: false };
  if (link) n.link = link;
  const list = db().notifications;
  list.push(n);
  if (list.length > MAX_NOTIFICATIONS) list.splice(0, list.length - MAX_NOTIFICATIONS);
  markDirty();
  publish("notifications", { type: "notification", notification: n });
  return n;
}

export function publishSystem(): void {
  markDirty();
  publish("system", { type: "system", state: db().system });
}

/* ================================================================ ledger & equity */

export function addLedger(bot: Bot, type: LedgerType, amount: bigint): BudgetLedgerEntry {
  const d = dataOf(bot.id);
  const prev = d.ledger.length ? fromDec(d.ledger[d.ledger.length - 1]!.capitalAfter) : 0n;
  const capitalAfter = prev + (type === "withdraw" ? -amount : amount);
  const t = now();
  const entry: BudgetLedgerEntry = {
    id: newId("led"),
    botId: bot.id,
    type,
    amount: toDec(amount),
    capitalAfter: toDec(capitalAfter),
    ts: iso(t),
  };
  d.ledger.push(entry);
  const ctx = { ledgerId: entry.id, amount: entry.amount, capitalAfter: entry.capitalAfter };
  if (type === "initial") addLog(bot.id, "INFO", "BALANCE", `Initial budget ${fmtUsd(amount)} allocated`, ctx, t);
  else if (type === "top_up")
    addLog(
      bot.id,
      "INFO",
      "BALANCE",
      `Budget topped up +${fmtUsd(amount)} (capital ${fmtUsd(capitalAfter)})`,
      ctx,
      t,
      "top_up",
    );
  else
    addLog(
      bot.id,
      "INFO",
      "BALANCE",
      `Withdrew ${fmtUsd(amount)} to account (capital ${fmtUsd(capitalAfter)})`,
      ctx,
      t,
      "withdraw",
    );
  addActivity(activityFromLedger(entry));
  publish(`bot:${bot.id}`, { type: "ledger", botId: bot.id, entry });
  touchBot(bot.id);
  return entry;
}

/** Appends a live equity point (and publishes it). */
export function pushEquity(bot: Bot, t = now()): EquityPoint {
  refreshBot(bot, t);
  const point: EquityPoint = { botId: bot.id, ts: iso(t), equity: bot.metrics.equity, capital: bot.metrics.capital };
  dataOf(bot.id).equity.push(point);
  markDirty();
  publish(`bot:${bot.id}`, { type: "equity", botId: bot.id, point });
  return point;
}

/* ================================================================ orders & fills */

export interface OrderRequest {
  marketId: string;
  outcome: string;
  side: OrderSide;
  type: "LIMIT" | "MARKET";
  /** Micro-units. */
  price: bigint;
  /** Shares, micro-units. */
  size: bigint;
}

function lcFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

/** Pre-trade risk checks. Returns the reject reason or null. */
export function riskCheck(bot: Bot, req: OrderRequest): string | null {
  if (req.side !== "BUY") return null;
  const risk = bot.risk;
  const value = notional(req.size, req.price, "ceil");
  const maxOrder = fromDec(risk.maxOrderUsd);
  if (value > maxOrder) return `Exceeds max order size (${fmtUsd(maxOrder)})`;

  const d = dataOf(bot.id);
  const keys = new Set<string>();
  for (const p of d.positions) if (p.status === "open") keys.add(`${p.marketId}|${p.outcome}`);
  for (const o of d.orders) if (isOpenOrder(o) && o.side === "BUY") keys.add(`${o.marketId}|${o.outcome}`);
  if (!keys.has(`${req.marketId}|${req.outcome}`) && keys.size >= risk.maxOpenPositions) {
    return `Exceeds max open positions (${risk.maxOpenPositions})`;
  }

  refreshBot(bot);
  const cap = risk.maxExposurePerMarket;
  const limit =
    cap.type === "usd"
      ? fromDec(cap.value)
      : mulDiv(percentToRatio(cap.value), fromDec(bot.metrics.peakCapital), ONE, "floor");
  // What the order would reserve once placed: `ceil(price × size) + ceil(maxFee)` — the same term every
  // open BUY already counts in `reservedOf`, so exposure and free cash compare like with like.
  const cost = withMaxFee(value);
  let exposure = cost;
  for (const p of d.positions)
    if (p.status === "open" && p.marketId === req.marketId) exposure += costBasis(p, d.costs);
  for (const o of d.orders) if (o.marketId === req.marketId) exposure += reservedOf(o);
  if (exposure > limit) return `Exceeds max exposure per market (${fmtUsd(limit)})`;

  const free = freeCashOf(bot);
  if (cost > free) return `Insufficient bot cash (${fmtUsd(max(0n, free))} available)`;

  const account = findAccount(bot.accountId);
  if (account?.status === "balance_mismatch") {
    let reservedOnAccount = 0n;
    for (const b of db().bots) if (b.accountId === account.id) reservedOnAccount += reservedCash(b.id);
    if (cost > fromDec(account.realCash) - reservedOnAccount || rng.chance(0.4))
      return "Insufficient account cash (balance mismatch)";
  }
  return null;
}

function createOrder(bot: Bot, req: OrderRequest): Order {
  const o: Order = {
    id: newOrderId(),
    botId: bot.id,
    marketId: req.marketId,
    outcome: req.outcome,
    side: req.side,
    type: req.type,
    timeInForce: req.type === "MARKET" ? "FAK" : "GTC",
    price: toDec(req.price),
    size: toDec(req.size),
    filled: "0",
    status: "open",
    createdAt: iso(now()),
  };
  if (req.type === "MARKET" && req.side === "BUY") o.amount = toDec(notional(req.size, req.price, "ceil"));
  dataOf(bot.id).orders.push(o);
  addLog(
    bot.id,
    "INFO",
    "ORDER",
    `Placed ${o.type} ${o.side} ${fmtShares(o.size)} shares ${o.outcome} @ ${fmtCents(o.price)} (order ${shortHash(o.id)})`,
    { orderId: o.id, marketId: o.marketId, side: o.side, price: o.price, size: o.size },
  );
  touchBot(bot.id, { orders: [o] });
  return o;
}

function rejectOrder(bot: Bot, req: OrderRequest, reason: string): Order {
  const o: Order = {
    id: newOrderId(),
    botId: bot.id,
    marketId: req.marketId,
    outcome: req.outcome,
    side: req.side,
    type: req.type,
    timeInForce: req.type === "MARKET" ? "FAK" : "GTC",
    price: toDec(req.price),
    size: toDec(req.size),
    filled: "0",
    status: "rejected",
    rejectReason: reason,
    createdAt: iso(now()),
  };
  dataOf(bot.id).orders.push(o);
  addLog(bot.id, "WARN", "RISK", `Order rejected: ${lcFirst(reason)}`, {
    orderId: o.id,
    marketId: o.marketId,
    side: o.side,
    price: o.price,
    size: o.size,
  });
  touchBot(bot.id, { orders: [o] });
  return o;
}

/**
 * Places an order after risk checks. MARKET orders fill immediately at `price`.
 * `skipRisk` is used for exits (stop & close, manual close) that must not be blocked by entry limits.
 */
export function placeOrder(
  bot: Bot,
  req: OrderRequest,
  opts: { skipRisk?: boolean; /** Result of a risk check the caller already ran. */ checked?: string | null } = {},
): Order {
  const size = roundSize(req.size, 2, "floor");
  const r = { ...req, size, price: snapPrice(req.price) };
  if (!opts.skipRisk) {
    const reason = opts.checked !== undefined ? opts.checked : riskCheck(bot, r);
    if (reason) return rejectOrder(bot, r, reason);
  }
  const o = createOrder(bot, r);
  if (o.type === "MARKET") {
    fillOrder(bot, o, fromDec(o.size), fromDec(o.price));
    if (isOpenOrder(o)) {
      o.status = fromDec(o.filled) > 0n ? "filled" : "cancelled";
      touchBot(bot.id, { orders: [o] });
    }
  }
  return o;
}

export function cancelOrder(bot: Bot, o: Order, why: string): void {
  if (!isOpenOrder(o)) return;
  o.status = "cancelled";
  addLog(bot.id, "INFO", "ORDER", `Cancelled order ${shortHash(o.id)} (${why})`, { orderId: o.id, reason: why });
  touchBot(bot.id, { orders: [o] });
}

export function cancelAllOrders(bot: Bot, why: string, filter: (o: Order) => boolean = () => true): number {
  let n = 0;
  for (const o of dataOf(bot.id).orders) {
    if (isOpenOrder(o) && filter(o)) {
      cancelOrder(bot, o, why);
      n++;
    }
  }
  return n;
}

function boughtSharesSince(botId: string, p: Position): bigint {
  const from = ms(p.openedAt);
  let sh = 0n;
  for (const t of dataOf(botId).trades) {
    if (
      t.kind === "fill" &&
      t.side === "BUY" &&
      t.marketId === p.marketId &&
      t.outcome === p.outcome &&
      ms(t.ts) >= from
    ) {
      sh += fromDec(t.shares);
    }
  }
  return sh;
}

/**
 * Executes (part of) an order at `price` (micro-units). BUY amounts round up, SELL proceeds round down,
 * fees round up. Returns the trade, or null when nothing could be filled.
 */
export function fillOrder(bot: Bot, o: Order, sharesIn: bigint, price: bigint): Trade | null {
  const d = dataOf(bot.id);
  const m = market(o.marketId);
  const rate = feeRate(m);
  let pos = d.positions.find((p) => p.status === "open" && p.marketId === o.marketId && p.outcome === o.outcome);
  let shares = min(sharesIn, fromDec(o.size) - fromDec(o.filled));
  if (o.side === "SELL") shares = min(shares, pos ? fromDec(pos.shares) : 0n);
  shares = roundSize(shares, 2, "floor");
  if (shares < CENT) {
    if (o.side === "SELL" && isOpenOrder(o)) cancelOrder(bot, o, "no position to sell");
    return null;
  }
  const amount = notional(shares, price, o.side === "BUY" ? "ceil" : "floor");
  const fee = feeOf(amount, rate);
  const t = now();
  const trade: Trade = {
    id: newId("trd"),
    botId: bot.id,
    orderId: o.id,
    marketId: o.marketId,
    outcome: o.outcome,
    kind: "fill",
    side: o.side,
    price: toDec(price),
    shares: toDec(shares),
    amount: toDec(amount),
    fee: toDec(fee),
    ts: iso(t),
  };
  const mark = m?.prices[o.outcome] ?? toDec(price);
  if (o.side === "BUY") {
    if (!pos) {
      pos = {
        id: newId("pos"),
        accountId: bot.accountId,
        botId: bot.id,
        marketId: o.marketId,
        outcome: o.outcome,
        shares: "0",
        avgPrice: "0",
        currentPrice: mark,
        status: "open",
        realizedPnl: "0",
        unrealizedPnl: "0",
        openedAt: iso(t),
      };
      d.positions.push(pos);
    }
    bookBuy(d.costs, pos, shares, amount + fee);
  } else if (pos) {
    const realized = bookSell(d.costs, pos, shares, amount - fee);
    trade.realizedPnl = toDec(realized);
    pos.realizedPnl = toDec(fromDec(pos.realizedPnl) + realized);
    if (fromDec(pos.shares) <= 0n) {
      pos.status = "closed";
      pos.closedAt = iso(t);
      const bought = boughtSharesSince(bot.id, pos);
      pos.shares = toDec(bought > 0n ? bought : shares);
      pos.currentPrice = toDec(price);
      pos.unrealizedPnl = "0";
    }
  }
  if (pos && pos.status === "open") {
    pos.currentPrice = mark;
    pos.unrealizedPnl = toDec(unrealizedOf(pos, d.costs));
  }
  d.trades.push(trade);
  const filled = fromDec(o.filled) + shares;
  o.filled = toDec(filled);
  o.status = filled >= fromDec(o.size) ? "filled" : "partially_filled";

  addRealCash(findAccount(bot.accountId), tradeCashFlow(trade));

  const tail =
    o.side === "SELL" && trade.realizedPnl !== undefined ? ` (realized ${fmtSignedUsd(trade.realizedPnl)})` : "";
  addLog(
    bot.id,
    "INFO",
    "TRADE",
    `${o.side === "BUY" ? "Filled" : "Sold"} ${fmtShares(shares)} shares ${o.outcome} @ ${fmtCents(price)}, fee ${fmtUsd(fee)}${tail}`,
    {
      orderId: o.id,
      tradeId: trade.id,
      marketId: trade.marketId,
      side: o.side,
      price: trade.price,
      shares: trade.shares,
      amount: trade.amount,
      fee: trade.fee,
    },
  );
  const pending = pendingTrades.get(bot.id) ?? [];
  pending.push(trade);
  pendingTrades.set(bot.id, pending);
  touchBot(bot.id, { positions: pos ? [pos] : [], orders: [o] });
  return trade;
}

/** Sells a whole position at market (manual close, stop & close). */
export function closePositionAtMarket(bot: Bot, p: Position, note?: string): Order | null {
  const m = market(p.marketId);
  if (!m || m.status !== "open" || p.status !== "open") return null;
  cancelAllOrders(
    bot,
    "position closed",
    (o) => o.marketId === p.marketId && o.outcome === p.outcome && o.side === "SELL",
  );
  if (note) addLog(bot.id, "INFO", "STRATEGY", note, { marketId: p.marketId });
  const price = snapPrice((priceMicro(m, p.outcome) ?? fromDec(p.currentPrice)) - CENT);
  return placeOrder(
    bot,
    { marketId: p.marketId, outcome: p.outcome, side: "SELL", type: "MARKET", price, size: fromDec(p.shares) },
    { skipRisk: true },
  );
}

/* ================================================================ prices */

/** Re-marks every open position after a price change; touches the affected bots / accounts. */
export function markAll(): void {
  const d = db();
  const map = marketsMap();
  for (const b of d.bots) {
    const data = d.botData[b.id];
    if (!data) continue;
    const changed = markPositions(data.positions, map, data.costs);
    if (changed.length) touchBot(b.id, { positions: changed });
  }
  const touched = new Set<string>();
  for (const p of markPositions(d.unattributed, map)) touched.add(p.accountId);
  for (const id of touched) touchAccount(id);
}

/* ================================================================ market lifecycle */

function holdersOf(marketId: string): Bot[] {
  return db().bots.filter((b) => dataOf(b.id).positions.some((p) => p.status === "open" && p.marketId === marketId));
}

/** Creates the window of a series that contains `t` (if missing). */
export function ensureSeriesWindow(seriesId: string, t: number, announce: boolean): Market | undefined {
  const s = SERIES.find((x) => x.id === seriesId);
  const d = db();
  if (!s) return undefined;
  const start = Math.floor(t / QUARTER) * QUARTER;
  const id = windowMarketId(s.symbol, start);
  const existing = market(id);
  if (existing) return existing;
  const asset = d.sim.assets[s.symbol];
  const m = newWindowMarket(s, start);
  addMarket(m);
  d.sim.windowOpen[m.id] = asset?.price ?? s.price;
  marketChanged(m);
  if (announce) {
    for (const b of d.bots) {
      if (b.status !== "running" || !b.marketIds.includes(seriesId)) continue;
      addLog(
        b.id,
        "INFO",
        "MARKET",
        `${s.symbol} Up/Down 15m rolled over to market ending ${utcHM(start + QUARTER)} UTC`,
        {
          seriesId,
          marketId: m.id,
        },
      );
    }
  }
  return m;
}

/** Trading halts at endDate: cancel resting orders, schedule resolution, roll the series over. */
export function closeMarket(m: Market, t = now()): void {
  if (m.status !== "open") return;
  m.status = "closed";
  marketChanged(m);
  const sim = db().sim;
  if (sim.resolveAt[m.id] === undefined) sim.resolveAt[m.id] = t + rng.int(60, 120) * SEC;
  for (const b of db().bots) {
    const hasOrders = dataOf(b.id).orders.some((o) => isOpenOrder(o) && o.marketId === m.id);
    if (hasOrders) cancelAllOrders(b, "market closed", (o) => o.marketId === m.id);
  }
  for (const b of holdersOf(m.id)) {
    addLog(b.id, "INFO", "MARKET", `Market closed — awaiting resolution: ${m.title}`, { marketId: m.id });
    touchBot(b.id);
  }
  if (m.seriesId) ensureSeriesWindow(m.seriesId, Math.max(t, ms(m.endDate)), true);
}

/**
 * Resolves a market. `winner = null` cancels it (every outcome pays 50¢). Positions are resolved and
 * redeemed right away (resolution trade + redeem trade).
 */
export function resolveMarket(m: Market, winner: string | null, opts: { notify: boolean; early?: boolean }): void {
  if (m.status === "resolved" || m.status === "canceled") return;
  const d = db();
  for (const b of d.bots) {
    const hasOrders = dataOf(b.id).orders.some((o) => isOpenOrder(o) && o.marketId === m.id);
    if (hasOrders) cancelAllOrders(b, "market resolved", (o) => o.marketId === m.id);
  }
  if (winner) {
    m.status = "resolved";
    m.winningOutcome = winner;
    m.prices = Object.fromEntries(m.outcomes.map((o) => [o, o === winner ? "1" : "0"]));
  } else {
    m.status = "canceled";
    delete m.winningOutcome;
    m.prices = Object.fromEntries(m.outcomes.map((o) => [o, "0.5"]));
  }
  if (opts.early && ms(m.endDate) > now()) m.endDate = iso(now());
  delete d.sim.resolveAt[m.id];
  marketChanged(m);

  const t = now();
  const payoutOf = (outcome: string): bigint => (winner ? (outcome === winner ? ONE : 0n) : ONE / 2n);
  const holders: { bot: Bot; amount: bigint; pnl: bigint }[] = [];
  for (const b of holdersOf(m.id)) {
    const data = dataOf(b.id);
    let botAmount = 0n;
    let botPnl = 0n;
    const resolved: Position[] = [];
    for (const p of data.positions) {
      if (p.status !== "open" || p.marketId !== m.id) continue;
      const payout = payoutOf(p.outcome);
      const shares = fromDec(p.shares);
      const amount = notional(shares, payout, "floor");
      const realized = amount - releaseAll(data.costs, p);
      const res: Trade = {
        id: newId("trd"),
        botId: b.id,
        marketId: m.id,
        outcome: p.outcome,
        kind: "resolution",
        price: toDec(payout),
        shares: p.shares,
        amount: toDec(amount),
        fee: "0",
        realizedPnl: toDec(realized),
        ts: iso(t),
      };
      const newTrades: Trade[] = [res];
      if (amount > 0n) {
        newTrades.push({
          id: newId("trd"),
          botId: b.id,
          marketId: m.id,
          outcome: p.outcome,
          kind: "redeem",
          price: toDec(payout),
          shares: p.shares,
          amount: toDec(amount),
          fee: "0",
          ts: iso(t + 1),
        });
        addRealCash(findAccount(b.accountId), amount);
      }
      data.trades.push(...newTrades);
      const pending = pendingTrades.get(b.id) ?? [];
      pending.push(...newTrades);
      pendingTrades.set(b.id, pending);

      const ctx = {
        marketId: m.id,
        winner: winner ?? null,
        shares: p.shares,
        amount: toDec(amount),
        realizedPnl: toDec(realized),
      };
      if (!winner) {
        addLog(
          b.id,
          "INFO",
          "BALANCE",
          `Market canceled: ${m.title}. Redeemed ${fmtShares(p.shares)} shares ${p.outcome} @ 50¢ → +${fmtUsd(amount)}`,
          ctx,
        );
      } else if (amount > 0n) {
        addLog(
          b.id,
          "INFO",
          "BALANCE",
          `Market resolved: ${winner} won. Redeemed ${fmtShares(p.shares)} shares → +${fmtUsd(amount)}`,
          ctx,
        );
      } else {
        addLog(
          b.id,
          "INFO",
          "BALANCE",
          `Market resolved: ${winner} won. ${fmtShares(p.shares)} shares ${p.outcome} expired worthless (${fmtSignedUsd(realized)})`,
          ctx,
        );
      }
      p.status = "resolved";
      p.realizedPnl = toDec(fromDec(p.realizedPnl) + realized);
      p.closedAt = iso(t);
      p.currentPrice = toDec(payout);
      p.unrealizedPnl = "0";
      resolved.push(p);
      botAmount += amount;
      botPnl += realized;
    }
    holders.push({ bot: b, amount: botAmount, pnl: botPnl });
    touchBot(b.id, { positions: resolved });
  }

  for (const p of d.unattributed) {
    if (p.status !== "open" || p.marketId !== m.id) continue;
    const payout = payoutOf(p.outcome);
    const amount = notional(fromDec(p.shares), payout, "floor");
    p.realizedPnl = toDec(amount - costBasis(p));
    p.status = "resolved";
    p.unrealizedPnl = "0";
    p.currentPrice = toDec(payout);
    p.closedAt = iso(t);
    addRealCash(findAccount(p.accountId), amount);
    touchAccount(p.accountId);
  }

  if (opts.notify || (!m.seriesId && holders.length)) {
    const outcomeText = winner ? `${winner} won` : "market canceled, 50¢ per share refunded";
    const first = holders[0];
    const who = holders.length
      ? ` ${holders.map((h) => `${h.bot.name} ${h.pnl >= 0n ? "redeemed" : "lost"} ${h.pnl >= 0n ? `+${fmtUsd(h.amount)}` : fmtUsd(-h.pnl)}`).join(", ")}.`
      : "";
    notify(
      holders.some((h) => h.pnl < 0n) ? "warning" : "info",
      winner ? "Market resolved" : "Market canceled",
      `${m.title}: ${outcomeText}.${who}`,
      first ? `/bots/${first.bot.id}` : undefined,
    );
  }
}

/* ================================================================ bot lifecycle */

const stopTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function setStatus(bot: Bot, status: Bot["status"], opts: { reason?: StatusReason; error?: string } = {}): void {
  const t = now();
  const sim = db().sim;
  if (bot.status === "running" && status !== "running") {
    const since = sim.runningSince[bot.id];
    if (since !== undefined) sim.runtimeBase[bot.id] = (sim.runtimeBase[bot.id] ?? 0) + Math.max(0, t - since) / 1000;
    delete sim.runningSince[bot.id];
  }
  if (status === "running" && bot.status !== "running") sim.runningSince[bot.id] = t;
  bot.status = status;
  if ((status === "paused" || status === "stopped") && opts.reason) bot.statusReason = opts.reason;
  else delete bot.statusReason;
  if (status === "error") bot.errorMessage = opts.error ?? bot.errorMessage ?? "Unknown error";
  else delete bot.errorMessage;
  bot.lastActiveAt = iso(t);
  touchBot(bot.id);
}

export function startBot(bot: Bot): void {
  const s = findStrategy(bot.strategyId);
  const t = now();
  if (!bot.startedAt) bot.startedAt = iso(t);
  addLog(
    bot.id,
    "INFO",
    "SYSTEM",
    `Bot started (strategy ${bot.strategyId} v${s?.version ?? bot.strategyVersion})`,
    { strategyId: bot.strategyId, version: bot.strategyVersion },
    t,
    "started",
  );
  setStatus(bot, "running");
  for (const id of bot.marketIds) if (id.startsWith("series-")) ensureSeriesWindow(id, t, false);
}

export function pauseBot(bot: Bot, reason: StatusReason): void {
  if (isAccountTradable(findAccount(bot.accountId))) cancelAllOrders(bot, "bot paused");
  addLog(bot.id, "INFO", "SYSTEM", `Bot paused (${reason})`, { reason }, now(), "paused");
  setStatus(bot, "paused", { reason });
}

export function resumeBot(bot: Bot): void {
  addLog(bot.id, "INFO", "SYSTEM", "Bot resumed", {}, now(), "resumed");
  setStatus(bot, "running");
  for (const id of bot.marketIds) if (id.startsWith("series-")) ensureSeriesWindow(id, now(), false);
}

/** Final step of a stop: market-sell positions in open markets (closed markets wait for resolution). */
export function finishStop(bot: Bot, reason: StatusReason, close: boolean): void {
  stopTimers.delete(bot.id);
  if (bot.status !== "stopping") return;
  if (close && isAccountTradable(findAccount(bot.accountId))) {
    for (const p of openPositionsOf(bot.id)) closePositionAtMarket(bot, p);
    const waiting = openPositionsOf(bot.id).length;
    if (waiting) {
      addLog(
        bot.id,
        "INFO",
        "SYSTEM",
        `${waiting} position${waiting === 1 ? "" : "s"} in closed markets will be redeemed at resolution`,
        {
          positions: waiting,
        },
      );
    }
  }
  addLog(bot.id, "INFO", "SYSTEM", `Bot stopped (${reason})`, { reason }, now(), "stopped");
  setStatus(bot, "stopped", { reason });
}

/** Moves the bot to `stopping`, cancels orders and finishes 2–4 s later. */
export function beginStop(bot: Bot, reason: StatusReason, close = true): void {
  if (bot.status === "stopping") return;
  addLog(
    bot.id,
    "INFO",
    "SYSTEM",
    close
      ? "Stopping: cancelling open orders and closing positions"
      : "Stopping: cancelling open orders (positions kept)",
    { reason, closePositions: close },
  );
  if (isAccountTradable(findAccount(bot.accountId))) cancelAllOrders(bot, "bot stopping");
  setStatus(bot, "stopping");
  const timer = setTimeout(
    () => {
      finishStop(bot, reason, close);
      flushTouched();
    },
    rng.int(2000, 4000),
  );
  stopTimers.set(bot.id, timer);
}

/** Finalizes every pending stop immediately (restore after reload, reset). */
export function settlePendingStops(finish: boolean): void {
  for (const [, timer] of stopTimers) clearTimeout(timer);
  stopTimers.clear();
  if (!finish) return;
  for (const b of db().bots) {
    if (b.status === "stopping") finishStop(b, b.statusReason ?? "manual", true);
  }
}

/* ================================================================ stop-loss */

export function stopLossAction(bot: Bot): void {
  refreshBot(bot);
  const threshold = stopLossThreshold(bot);
  const sl = bot.risk.stopLoss;
  if (sl === null || threshold === null) return;
  const action = sl.action;
  addLog(
    bot.id,
    "ERROR",
    "RISK",
    `Stop-loss triggered: total PnL ${fmtSignedUsd(bot.metrics.totalPnl)} ≤ ${fmtSignedUsd(threshold)} limit → ${action === "pause" ? "Pause" : "Stop & close"}`,
    { totalPnl: bot.metrics.totalPnl, threshold, action, reason: "stop_loss" },
    now(),
    "stop_loss",
  );
  notify(
    "warning",
    `${bot.name} ${action === "pause" ? "paused" : "stopped"} by stop-loss`,
    `Total PnL ${fmtUsd(bot.metrics.totalPnl)} reached the ${fmtUsd(threshold)} limit. ${
      action === "pause" ? "Open orders cancelled, positions kept." : "Open orders cancelled and positions closed."
    }`,
    `/bots/${bot.id}`,
  );
  if (action === "pause") {
    if (bot.status === "paused") {
      addLog(bot.id, "INFO", "SYSTEM", "Bot paused (stop_loss)", { reason: "stop_loss" }, now(), "paused");
      setStatus(bot, "paused", { reason: "stop_loss" });
    } else pauseBot(bot, "stop_loss");
  } else beginStop(bot, "stop_loss", true);
}

/** Runs the stop-loss action if a running bot breached its limit. */
export function checkStopLoss(bot: Bot): boolean {
  if (bot.status !== "running") return false;
  refreshBot(bot);
  if (!isStopLossBreached(bot)) return false;
  stopLossAction(bot);
  return true;
}

/** Tradable open market of the bot (for a forced adverse trade). */
function lossMarket(bot: Bot): Market | undefined {
  const candidates: Market[] = [];
  for (const id of bot.marketIds) {
    if (id.startsWith("series-")) {
      const m = ensureSeriesWindow(id, now(), false);
      if (m && m.status === "open") candidates.push(m);
    } else {
      const m = market(id);
      if (m && m.status === "open") candidates.push(m);
    }
  }
  return candidates.length ? rng.pick(candidates) : undefined;
}

/** A price gap leaves 15% of the price. */
const GAP_FACTOR = 150_000n;

/**
 * Makes the bot lose at least `loss` dollars (micro-units) via an adverse round trip: a buy followed by a gap-down
 * market exit (bypasses risk limits — it models a sudden adverse move / slippage).
 */
export function forceLoss(bot: Bot, loss: bigint): void {
  let remaining = loss;
  // 1) crash-sell existing positions in open markets
  const crash = (p: Position) => {
    const m = market(p.marketId);
    if (!m || m.status !== "open") return;
    const px = snapPrice(max(CENT, mulDiv(fromDec(p.currentPrice), GAP_FACTOR, ONE, "halfEven")));
    const before = costBasis(p, dataOf(bot.id).costs);
    cancelAllOrders(
      bot,
      "position closed",
      (o) => o.marketId === p.marketId && o.outcome === p.outcome && o.side === "SELL",
    );
    addLog(bot.id, "WARN", "STRATEGY", `Price gap: ${p.outcome} dropped to ${fmtCents(px)} — exiting at market`, {
      marketId: p.marketId,
    });
    const shares = fromDec(p.shares);
    placeOrder(
      bot,
      { marketId: p.marketId, outcome: p.outcome, side: "SELL", type: "MARKET", price: px, size: shares },
      { skipRisk: true },
    );
    remaining -= before - notional(shares, px, "floor");
  };
  const m = lossMarket(bot);
  if (m) {
    const priceOf = (o: string) => priceMicro(m, o) ?? 0n;
    const outcome =
      [...m.outcomes]
        .sort((a, b) => (priceOf(b) > priceOf(a) ? 1 : priceOf(b) < priceOf(a) ? -1 : 0))
        .find((o) => priceOf(o) <= 950_000n) ?? m.outcomes[0]!;
    const p = snapPrice(min(950_000n, max(200_000n, priceMicro(m, outcome) ?? ONE / 2n)));
    const exit = snapPrice(mulDiv(p, GAP_FACTOR, ONE, "halfEven"));
    const rate = feeRate(m);
    const unitCost = mulDiv(p, ONE + rate, ONE, "ceil");
    const lossPerShare = unitCost - mulDiv(exit, ONE - rate, ONE, "floor");
    const sharesFor = (usd: bigint) => roundSize(mulDiv(usd, ONE, lossPerShare, "halfEven") + ONE / 2n, 2, "halfEven");
    const affordable = () => {
      refreshBot(bot);
      return max(0n, roundSize(mulDiv(freeCashOf(bot), ONE, unitCost, "floor"), 2, "floor"));
    };
    let shares = sharesFor(remaining);
    if (shares > affordable()) {
      for (const pos of openPositionsOf(bot.id)) if (remaining > 0n) crash(pos);
      shares = min(sharesFor(max(0n, remaining)), affordable());
    }
    if (shares >= ONE && remaining > 0n) {
      addLog(bot.id, "INFO", "STRATEGY", `Entry: ${m.title} — ${outcome} @ ${fmtCents(p)}`, {
        marketId: m.id,
        outcome,
      });
      const buy = placeOrder(
        bot,
        { marketId: m.id, outcome, side: "BUY", type: "MARKET", price: p, size: shares },
        { skipRisk: true },
      );
      const bought = fromDec(buy.filled);
      if (bought > 0n) {
        addLog(bot.id, "WARN", "STRATEGY", `Price gap: ${outcome} dropped to ${fmtCents(exit)} — exiting at market`, {
          marketId: m.id,
        });
        placeOrder(
          bot,
          { marketId: m.id, outcome, side: "SELL", type: "MARKET", price: exit, size: bought },
          { skipRisk: true },
        );
      }
    }
  } else {
    for (const pos of openPositionsOf(bot.id)) crash(pos);
  }
  refreshBot(bot);
}

/** Devtools / rare event: push the bot below its stop-loss threshold and run the configured action. */
export function triggerStopLossOn(bot: Bot): void {
  refreshBot(bot);
  const limit = stopLossThreshold(bot);
  if (limit === null) {
    const message = `${bot.name} has no stop-loss`;
    throw new ApiError("ACTION_NOT_ALLOWED", message, { reason: message } satisfies ActionNotAllowedDetails);
  }
  if (!isStopLossBreached(bot)) {
    const threshold = fromDec(limit);
    const margin = max(ONE, abs(threshold) / 20n); // 5% of the limit, at least $1
    forceLoss(bot, fromDec(bot.metrics.totalPnl) - threshold + margin);
    pushEquity(bot);
  }
  if (!isStopLossBreached(bot)) {
    const message = `${bot.name} has too little capital at risk to reach its stop-loss`;
    throw new ApiError("ACTION_NOT_ALLOWED", message, { reason: message } satisfies ActionNotAllowedDetails);
  }
  stopLossAction(bot);
}

/* ================================================================ accounts */

export function failAccountOp(a: Account, message = "Credentials rejected (401)"): void {
  const d = db();
  d.sim.accountErrors[a.id] = message;
  refreshAccount(a);
  notify(
    "error",
    `${a.name}: credentials rejected`,
    "Polymarket rejected the account credentials (401). Update the credentials to reconnect.",
    `/accounts/${a.id}`,
  );
  for (const b of d.bots) {
    if (b.accountId !== a.id || b.archived || b.status !== "running") continue;
    addLog(b.id, "WARN", "SYSTEM", "Polymarket API returned 401 Unauthorized (attempt 3/3)", { status: 401 });
    addLog(
      b.id,
      "ERROR",
      "SYSTEM",
      "Account credentials rejected by Polymarket (401). Bot moved to error state",
      { status: 401 },
      now(),
      "error",
    );
    const orders = openOrdersOf(b.id).length;
    if (orders)
      addLog(b.id, "WARN", "ORDER", `Could not cancel ${orders} open orders: credentials rejected (401)`, {
        openOrders: orders,
      });
    setStatus(b, "error", { error: "Account credentials rejected by Polymarket (401)" });
    notify(
      "error",
      `${b.name} moved to error`,
      `Account credentials rejected by Polymarket (401).${orders ? ` ${orders} open orders could not be cancelled.` : ""}`,
      `/bots/${b.id}`,
    );
  }
  touchAccount(a.id, true);
}

export function restoreAccountOp(a: Account, silent = false): void {
  const d = db();
  delete d.sim.accountErrors[a.id];
  a.lastSyncedAt = iso(now());
  refreshAccount(a);
  for (const b of d.bots) {
    if (b.accountId !== a.id || b.archived || b.status !== "error") continue;
    addLog(b.id, "INFO", "SYSTEM", "Account reconnected — resume the bot to continue trading", {});
  }
  if (!silent)
    notify(
      "info",
      `${a.name} reconnected`,
      "The account passed the connection check again. Bots in error can be resumed.",
      `/accounts/${a.id}`,
    );
  touchAccount(a.id, true);
}

export function accountStatusText(a: Account | undefined): string {
  if (!a || a.deleted) return "deleted";
  return ACCOUNT_STATUS_LABELS[a.status].toLowerCase();
}
