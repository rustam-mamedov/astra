import { sleep } from "../common/sleep.js";
import { computeAmounts, TICK_MICROS } from "../venues/polymarket/amounts.js";
import type { OrderSigner } from "../venues/polymarket/order-signing.js";
import type { ServerClock } from "../venues/transport.js";
import type {
  BookLevel,
  Hex,
  OrderBookSnapshot,
  OrderType,
  Side,
  SignedOrder,
  SubmitResult,
  TickSize,
  VenueMarket,
} from "../venues/types.js";
import type { ProbeContext, TradingSession } from "./context.js";
import { feeFitsAllowance, ProbeAbort, worstCash, type Via } from "./guard.js";
import { errorText } from "./result.js";

/** Market selection and order building shared by the probes. Prices and sizes are micros (bigint). */

export const ONE = 1_000_000n;
/** Fallback minimum size (shares) when neither `/clob-markets` nor Gamma reports one. */
const DEFAULT_MIN_SHARES = 5_000_000n;

export interface ProbeMarket {
  conditionId: Hex;
  slug: string | null;
  question: string | null;
  tokens: string[];
  negRisk: boolean;
  tickSize: TickSize;
  tick: bigint;
  /** `/clob-markets` `mos`: minimum order size in shares (measured by P4), micros. */
  mos: bigint | null;
  /** Gamma `orderMinSize`, micros. */
  gammaMinSize: bigint | null;
  /** `/clob-markets` `fd`. */
  feeRate: bigint;
  feeExponent: number;
  gamma: VenueMarket | null;
}

const CONDITION_ID = /^0x[0-9a-fA-F]{64}$/;

/** Minimum order size in shares: the CLOB's value, else Gamma's, else the default. */
export const minShares = (m: ProbeMarket): bigint => m.mos ?? m.gammaMinSize ?? DEFAULT_MIN_SHARES;

export async function loadMarket(ctx: ProbeContext, ref: string): Promise<ProbeMarket> {
  const { clob, gamma } = ctx.services;
  let g: VenueMarket | null = null;
  let conditionId = ref;
  if (!CONDITION_ID.test(ref)) {
    g = await gamma.marketBySlug(ref);
    if (!g) throw new ProbeAbort("BLOCKED", "no_market", `Market ${ref} not found on Gamma`);
    conditionId = g.conditionId;
  }
  const c = await clob.clobMarket(conditionId);
  if (!feeFitsAllowance(c.feeRate, c.feeExponent)) {
    throw new ProbeAbort("BLOCKED", "no_market", `Market ${ref}: fee schedule exceeds the probe fee allowance`);
  }
  return {
    conditionId: c.conditionId,
    slug: g?.slug ?? null,
    question: g?.question ?? null,
    tokens: c.tokenIds,
    negRisk: c.negRisk,
    tickSize: c.tickSize,
    tick: TICK_MICROS[c.tickSize],
    mos: c.minOrderSize,
    gammaMinSize: g?.minOrderSize ?? null,
    feeRate: c.feeRate,
    feeExponent: c.feeExponent,
    gamma: g,
  };
}

/** `--market`, else active Gamma markets that accept orders (no taker delay), each enriched from `/clob-markets`. */
export async function* candidateMarkets(ctx: ProbeContext): AsyncGenerator<ProbeMarket> {
  if (ctx.options.market) {
    yield await loadMarket(ctx, ctx.options.market);
    return;
  }
  const it = ctx.services.gamma.marketsKeyset(
    { closed: false, active: true },
    { pageSize: 100, max: ctx.options.scanMarkets, signal: ctx.signal },
  );
  for await (const g of it) {
    if (ctx.signal.aborted) return;
    if (!g.acceptingOrders || g.closed || g.secondsDelay > 0) continue;
    try {
      const c = await ctx.services.clob.clobMarket(g.conditionId);
      if (!feeFitsAllowance(c.feeRate, c.feeExponent)) {
        ctx.log(`skip market ${g.slug}: fee schedule exceeds the probe fee allowance`);
        continue;
      }
      yield {
        conditionId: c.conditionId,
        slug: g.slug,
        question: g.question,
        tokens: c.tokenIds,
        negRisk: c.negRisk,
        tickSize: c.tickSize,
        tick: TICK_MICROS[c.tickSize],
        mos: c.minOrderSize,
        gammaMinSize: g.minOrderSize,
        feeRate: c.feeRate,
        feeExponent: c.feeExponent,
        gamma: g,
      };
    } catch (err) {
      ctx.log(`skip market ${g.slug}: ${errorText(err)}`);
    }
  }
}

export interface Pick<T> {
  market: ProbeMarket;
  value: T;
}

/**
 * First candidate market for which `choose` returns a value (it may read books). BLOCKED when none does:
 * a probe never trades on a market that does not fit its budget.
 */
export async function findMarket<T>(
  ctx: ProbeContext,
  what: string,
  choose: (m: ProbeMarket) => Promise<T | null>,
): Promise<Pick<T>> {
  let seen = 0;
  for await (const m of candidateMarkets(ctx)) {
    seen++;
    try {
      const v = await choose(m);
      if (v !== null) {
        ctx.rec.note("market", {
          conditionId: m.conditionId,
          slug: m.slug,
          question: m.question,
          tickSize: m.tickSize,
          mos: m.mos,
          gammaMinSize: m.gammaMinSize,
          negRisk: m.negRisk,
          feeRate: m.feeRate,
          feeExponent: m.feeExponent,
        });
        return { market: m, value: v };
      }
    } catch (err) {
      ctx.log(`skip market ${m.slug ?? m.conditionId}: ${errorText(err)}`);
    }
  }
  throw new ProbeAbort("BLOCKED", "no_market", `No market fits: ${what} (${seen} checked)`);
}

export const bestBid = (b: OrderBookSnapshot): bigint | null => b.bids[0]?.price ?? null;
export const bestAsk = (b: OrderBookSnapshot): bigint | null => b.asks[0]?.price ?? null;

/** Worst price needed to take `shares` from `levels` (best first); `null` when the book is too thin. */
export function priceForShares(levels: readonly BookLevel[], shares: bigint): bigint | null {
  let sum = 0n;
  for (const l of levels) {
    sum += l.size;
    if (sum >= shares) return l.price;
  }
  return null;
}

/** Worst ask needed to spend `usd` (micros); `null` when the book is too thin. */
export function priceForUsd(asks: readonly BookLevel[], usd: bigint): bigint | null {
  let sum = 0n;
  for (const l of asks) {
    sum += (l.size * l.price) / ONE;
    if (sum >= usd) return l.price;
  }
  return null;
}

/** `shares × price` in micros, rounded up (budget checks). */
export const costOf = (shares: bigint, price: bigint): bigint => (shares * price + ONE - 1n) / ONE;

/** Lowest price on the grid (a BUY there rests far from the market). */
export const farBuyPrice = (m: ProbeMarket): bigint => m.tick;

/** A BUY at `price` would rest (not cross) on this book. */
export const rests = (book: OrderBookSnapshot, price: bigint): boolean => {
  const ask = bestAsk(book);
  return ask === null || price < ask;
};

export interface LimitSpec {
  side: Side;
  price: bigint;
  size: bigint;
  orderType?: OrderType;
  postOnly?: boolean;
  /** Unix ms; default: venue clock now. */
  timestamp?: number;
  expiration?: number;
}

export function limitOrder(
  signer: OrderSigner,
  clock: ServerClock,
  m: ProbeMarket,
  tokenId: string,
  s: LimitSpec,
): Promise<SignedOrder> {
  const a = computeAmounts({ type: "LIMIT", side: s.side, price: s.price, size: s.size, tickSize: m.tickSize });
  return signer.sign({
    tokenId,
    side: s.side,
    makerAmount: a.makerAmount,
    takerAmount: a.takerAmount,
    negRisk: m.negRisk,
    orderType: s.orderType ?? "GTC",
    postOnly: s.postOnly ?? false,
    expiration: s.expiration,
    timestamp: s.timestamp ?? clock.now(),
  });
}

export interface MarketSpec {
  side: Side;
  /** Worst acceptable price. */
  price: bigint;
  /** BUY: USD; SELL: shares. */
  amount: bigint;
  orderType: "FOK" | "FAK";
  timestamp?: number;
}

export function marketOrder(
  signer: OrderSigner,
  clock: ServerClock,
  m: ProbeMarket,
  tokenId: string,
  s: MarketSpec,
): Promise<SignedOrder> {
  const a = computeAmounts({ type: "MARKET", side: s.side, price: s.price, amount: s.amount, tickSize: m.tickSize });
  return signer.sign({
    tokenId,
    side: s.side,
    makerAmount: a.makerAmount,
    takerAmount: a.takerAmount,
    negRisk: m.negRisk,
    orderType: s.orderType,
    timestamp: s.timestamp ?? clock.now(),
  });
}

/** Summary of a signed order for the result (no signature). */
export const orderView = (o: SignedOrder) => ({
  orderHash: o.orderHash,
  side: o.order.side,
  tokenId: o.order.tokenId,
  makerAmount: o.order.makerAmount,
  takerAmount: o.order.takerAmount,
  timestamp: o.order.timestamp,
  orderType: o.orderType,
  postOnly: o.postOnly,
});

/** Polls `fn` until it returns non-null or the timeout passes (then `null`). */
export async function poll<T>(
  ctx: ProbeContext,
  fn: () => Promise<T | null>,
  timeoutMs = ctx.options.pollTimeoutMs,
): Promise<T | null> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== null) return v;
    if (Date.now() >= until || ctx.signal.aborted) return null;
    await sleep(ctx.options.pollMs, ctx.signal);
  }
}

/** Shares the wallet holds of `tokenId` according to the CLOB (after asking it to re-read the chain). */
export async function heldShares(ctx: ProbeContext, tokenId: string): Promise<bigint> {
  const { account } = await ctx.trading();
  try {
    await account.clob.updateBalanceAllowance(account.auth, "CONDITIONAL", tokenId);
  } catch (err) {
    ctx.log(`balance update failed: ${errorText(err)}`);
  }
  return (await account.clob.balanceAllowance(account.auth, "CONDITIONAL", tokenId)).balance;
}

export async function cash(ctx: ProbeContext, refresh = false): Promise<bigint> {
  const { account } = await ctx.trading();
  if (refresh) {
    try {
      await account.clob.updateBalanceAllowance(account.auth, "COLLATERAL");
    } catch (err) {
      ctx.log(`balance update failed: ${errorText(err)}`);
    }
  }
  return (await account.clob.balanceAllowance(account.auth, "COLLATERAL")).balance;
}

/** Marketable BUYs need ≥ $1 notional: "invalid amount for a marketable BUY order ($0.075), min size: 1". */
export const MIN_MARKETABLE_USD = ONE;
const SHARE_STEP = 10_000n; // LIMIT sizes have 2 decimals

/** Smallest size (2 decimals, rounded up) that meets the market minimum and $1 at `price`. */
export function marketableShares(m: ProbeMarket, price: bigint): bigint {
  const need = (MIN_MARKETABLE_USD * ONE + price - 1n) / price;
  const up = ((need + SHARE_STEP - 1n) / SHARE_STEP) * SHARE_STEP;
  const min = minShares(m);
  return up > min ? up : min;
}

/** Worst-case cash of a LIMIT order before signing (same rule as the guard). */
export function limitWorst(m: ProbeMarket, side: Side, price: bigint, size: bigint, postOnly: boolean): bigint {
  const a = computeAmounts({ type: "LIMIT", side, price, size, tickSize: m.tickSize });
  return worstCash({ side, ...a, postOnly });
}

export interface Attempt {
  label: string;
  order: ReturnType<typeof orderView>;
  ok: boolean;
  status: SubmitResult["status"];
  orderId: string | null;
  errorMsg: string;
  errorKind: string | null;
  errorReason: string | null;
  /** Cancelled right after placement (resting orders). */
  cancelled: boolean | null;
  ms: number;
}

/**
 * Places one order through the guard and, when it rests, cancels it at once (by id). Transport errors are
 * recorded, not thrown: the guard already tracks the hash and cleanup cancels it.
 */
export async function tryOrder(
  ctx: ProbeContext,
  s: TradingSession,
  label: string,
  order: SignedOrder,
  opts: { keep?: boolean; via?: Via } = {},
): Promise<Attempt & { result: SubmitResult | null }> {
  const t0 = performance.now();
  let result: SubmitResult | null = null;
  let errorMsg = "";
  try {
    result = (await s.guard.submit([order], opts.via))[0]!;
  } catch (err) {
    errorMsg = errorText(err);
  }
  const ms = performance.now() - t0;
  let cancelled: boolean | null = null;
  if (!opts.keep && result?.ok && result.status !== "matched") {
    const c = await s.guard.cancel([order.orderHash], opts.via);
    cancelled = c.canceled.some((id) => id.toLowerCase() === order.orderHash.toLowerCase());
  }
  const a = {
    label,
    order: orderView(order),
    ok: result?.ok ?? false,
    status: result?.status ?? null,
    orderId: result?.orderId ?? null,
    errorMsg: result ? result.errorMsg : errorMsg,
    errorKind: result ? (result.error?.kind ?? null) : "network",
    errorReason: result?.error?.reason ?? null,
    cancelled,
    ms,
  };
  ctx.rec.push(label, { ...a, submit: result });
  return { ...a, result };
}
