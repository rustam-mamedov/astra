import type { OrderBookSnapshot, VenueOrder } from "../venues/types.js";
import type { ProbeContext, TradingSession } from "./context.js";
import { ProbeAbort, worstCash } from "./guard.js";
import {
  bestAsk,
  bestBid,
  costOf,
  farBuyPrice,
  findMarket,
  heldShares,
  limitOrder,
  limitWorst,
  loadMarket,
  marketableShares,
  marketOrder,
  minShares,
  ONE,
  poll,
  priceForShares,
  rests,
  tryOrder,
  type ProbeMarket,
} from "./markets.js";
import { errorText, usd, type ProbeResult } from "./result.js";

/**
 * P1 self-trade: two orders from the same CLOB key, like two bots of one account — a resting
 * post-only BUY at bid + 1 tick, then a plain GTC SELL at the same price. Did the venue execute the trade,
 * reject the SELL (text), or cancel the resting maker?
 *
 * The SELL needs shares: those left by P5 / P6 in an `all` run, else a MARKET BUY FOK at the ask first (a
 * marketable BUY needs whole cents: "the market buy orders maker amount supports a max accuracy of 2 decimals").
 * Both sides use `marketableShares` (the market minimum, raised to $1 at the price: a marketable order below $1
 * is refused), so a refusal can only be self-trade prevention.
 * Money at risk: that BUY (size × ask + fee) and the resting BUY (size × price); a self-trade returns
 * the shares, so the net cost is at most the spread and the fee.
 * A far post-only BUY on the same key is the control: both orders are watched for `p1WatchMs` after the SELL,
 * so a resting BUY that vanishes while the control stays is the venue cancelling the maker, not a key-wide
 * cancel (a dead-man switch armed by an earlier heartbeat).
 * `--complementary` also tries BUY Yes (resting) against BUY No at 1 − price (a mint) when the budget allows.
 */

interface Setup {
  token: string;
  /** Price of the resting BUY and the SELL. */
  price: bigint;
  /** Ask to buy `size` at first, or null when the probe already holds shares. */
  acquireAt: bigint | null;
  size: bigint;
}

/** Bid + 1 tick when that still leaves the ask above (spread ≥ 2 ticks). */
function crossPrice(m: ProbeMarket, book: OrderBookSnapshot): bigint | null {
  const bid = bestBid(book);
  const ask = bestAsk(book);
  const p = (bid ?? 0n) + m.tick;
  if (p >= ONE) return null;
  if (ask !== null && p >= ask) return null;
  return p;
}

const CENT = 10_000n;
/** Whole cents that buy at least `shares` at `price`. */
const acquireUsd = (shares: bigint, price: bigint): bigint => ((costOf(shares, price) + CENT - 1n) / CENT) * CENT;

function fits(ctx: ProbeContext, m: ProbeMarket, s: Setup): boolean {
  // A MARKET BUY spends at most the amount plus the fee allowance on `size` shares (worstCash).
  const acquire =
    s.acquireAt === null
      ? 0n
      : worstCash({ side: "BUY", makerAmount: acquireUsd(s.size, s.acquireAt), takerAmount: s.size, postOnly: false });
  const control = limitWorst(m, "BUY", farBuyPrice(m), minShares(m), true);
  return acquire + limitWorst(m, "BUY", s.price, s.size, true) + control <= ctx.options.maxRiskMicros;
}

async function choose(ctx: ProbeContext, s: TradingSession): Promise<{ market: ProbeMarket; setup: Setup }> {
  // Shares held from earlier probes.
  for (const [token, shares] of ctx.shared.inventory) {
    try {
      const book = await ctx.services.clob.book(token);
      const m = await loadMarket(ctx, book.market);
      const price = crossPrice(m, book);
      const setup = price === null ? null : { token, price, acquireAt: null, size: marketableShares(m, price) };
      if (setup && shares >= setup.size && fits(ctx, m, setup) && s.guard.held(token) >= setup.size) {
        ctx.rec.note("market", { conditionId: m.conditionId, tickSize: m.tickSize, mos: m.mos, reusedInventory: true });
        return { market: m, setup };
      }
    } catch (err) {
      ctx.log(`inventory token skipped: ${errorText(err)}`);
    }
  }
  const { market, value } = await findMarket(
    ctx,
    "spread ≥ 2 ticks and max(min size, $1) × (ask + price) within the risk limit",
    async (m) => {
      for (const token of m.tokens) {
        const book = await ctx.services.clob.book(token);
        const price = crossPrice(m, book);
        if (price === null) continue;
        const size = marketableShares(m, price);
        const acquireAt = priceForShares(book.asks, size);
        if (acquireAt === null) continue;
        const setup = { token, price, acquireAt, size };
        if (fits(ctx, m, setup)) return setup;
      }
      return null;
    },
  );
  return { market, setup: value };
}

const orderState = (o: VenueOrder | null) =>
  o
    ? {
        status: o.status,
        rawStatus: o.rawStatus,
        sizeMatched: usd(o.sizeMatched),
        originalSize: usd(o.originalSize),
        associateTrades: o.associateTrades,
      }
    : null;

export async function run(ctx: ProbeContext): Promise<ProbeResult> {
  const s = await ctx.trading();
  const { signer, clob, auth } = s.account;
  const clock = ctx.services.clock;
  const { market, setup } = await choose(ctx, s);
  const min = setup.size;
  const token = setup.token;
  const startedSec = clock.nowSec() - 5;

  if (setup.acquireAt !== null) {
    const amount = acquireUsd(min, setup.acquireAt);
    const buy = await marketOrder(signer, clock, market, token, {
      side: "BUY",
      price: setup.acquireAt,
      amount,
      orderType: "FOK",
    });
    const r = await tryOrder(ctx, s, "acquire", buy, { keep: true });
    ctx.rec.note("acquire", {
      price: usd(setup.acquireAt),
      usd: usd(amount),
      shares: usd(min),
      ok: r.ok,
      status: r.status,
      errorMsg: r.errorMsg || undefined,
    });
    if (!r.ok) {
      throw new ProbeAbort(
        r.errorKind === "fok_killed" ? "BLOCKED" : "FAIL",
        "precondition",
        `Could not buy ${usd(min)} shares to sell: "${r.errorMsg}"`,
      );
    }
  }
  // The SELL needs settled shares on the CLOB.
  const held = await poll(ctx, async () => {
    const h = await heldShares(ctx, token);
    return h >= min ? h : null;
  });
  ctx.rec.note("heldShares", usd(held));
  if (held === null)
    return ctx.rec.finish(
      "FINDING",
      `Bought shares not available to SELL within ${ctx.options.pollTimeoutMs} ms (CONDITIONAL balance < ${usd(min)})`,
    );
  if (s.guard.held(token) < min) s.guard.addInventory(token, min - s.guard.held(token));

  // Re-read the book: the acquisition may have moved it.
  const book = await clob.book(token);
  const price = crossPrice(market, book);
  if (price === null)
    throw new ProbeAbort("BLOCKED", "precondition", "Spread closed below 2 ticks after the acquisition");
  if (marketableShares(market, price) > min)
    throw new ProbeAbort("BLOCKED", "precondition", `Price moved to ${usd(price)}: ${usd(min)} shares are below $1`);
  let control: string | null = null;
  if (price > farBuyPrice(market) && rests(book, farBuyPrice(market))) {
    const c = await limitOrder(signer, clock, market, token, {
      side: "BUY",
      price: farBuyPrice(market),
      size: minShares(market),
      postOnly: true,
    });
    const rc = await tryOrder(ctx, s, "control-buy", c, { keep: true });
    if (rc.ok && rc.status === "live") control = c.orderHash;
  }
  const restingBuy = await limitOrder(signer, clock, market, token, { side: "BUY", price, size: min, postOnly: true });
  const b = await tryOrder(ctx, s, "resting-buy", restingBuy, { keep: true });
  if (!b.ok || b.status === "matched")
    throw new ProbeAbort("FAIL", "precondition", `Resting BUY was not placed: ${b.errorMsg || b.status}`);

  const sell = await limitOrder(signer, clock, market, token, { side: "SELL", price, size: min });
  const r = await tryOrder(ctx, s, "crossing-sell", sell, { keep: true });
  await poll(ctx, async () => null, ctx.options.pollMs); // let the venue settle the match
  const buyState = await clob.order(auth, restingBuy.orderHash);
  const sellState = await clob.order(auth, sell.orderHash);
  const trades = (await clob.trades(auth, { market: market.conditionId, after: startedSec })).filter(
    (t) =>
      t.takerOrderId.toLowerCase() === sell.orderHash.toLowerCase() ||
      t.makerOrders.some((mo) => mo.orderId.toLowerCase() === restingBuy.orderHash.toLowerCase()),
  );
  ctx.rec.push("trades", trades);
  ctx.rec.note("orders", { restingBuy: orderState(buyState), crossingSell: orderState(sellState) });
  ctx.rec.note("sell", {
    ok: r.ok,
    status: r.status,
    errorMsg: r.errorMsg || undefined,
    errorKind: r.errorKind,
    making: usd(r.result?.makingAmount),
    taking: usd(r.result?.takingAmount),
  });
  const watch = await watchOrders(ctx, s, restingBuy.orderHash, control);
  ctx.rec.note("watch", watch);
  const selfFill = trades.some((t) =>
    t.makerOrders.some((mo) => mo.orderId.toLowerCase() === restingBuy.orderHash.toLowerCase()),
  );

  let outcome: string;
  let status: ProbeResult["status"] = "PASS";
  let conclusion: string;
  if (r.ok && (selfFill || (buyState?.sizeMatched ?? 0n) > 0n)) {
    outcome = "executed";
    conclusion = `Self-trade EXECUTED: the SELL matched our own resting BUY at ${usd(price)} (sell status ${r.status}, ${trades.length} trade record(s)) — two ordinary fills`;
  } else if (!r.ok) {
    outcome = "sell_rejected";
    conclusion = `Self-trade REJECTED: the crossing SELL was refused ("${r.errorMsg}"); resting BUY ${buyState?.status ?? "unknown"}`;
    if (watch.restingGoneMs !== null && control !== null && watch.controlGoneMs === null) {
      outcome = "sell_rejected_maker_cancelled";
      conclusion += `, then gone ${watch.restingGoneMs} ms after the SELL while the control order stayed live (the venue cancels the maker too)`;
    } else if (watch.restingGoneMs !== null) {
      status = "FINDING";
      conclusion += `, then gone ${watch.restingGoneMs} ms after the SELL; control ${control === null ? "not placed" : watch.controlGoneMs === null ? "live" : `gone at ${watch.controlGoneMs} ms`} — see raw`;
    } else {
      conclusion += `, still live ${ctx.options.p1WatchMs} ms later`;
    }
  } else if (buyState?.status === "cancelled" && (buyState.sizeMatched ?? 0n) === 0n) {
    outcome = "maker_cancelled";
    conclusion = `Self-trade prevention CANCELLED the resting BUY; the SELL is ${sellState?.status ?? r.status}`;
  } else {
    outcome = "unclear";
    status = "FINDING";
    conclusion = `No match and no rejection: BUY ${buyState?.status ?? "?"}, SELL ${sellState?.status ?? r.status} — see raw`;
  }
  ctx.rec.note("outcome", outcome);

  if (ctx.options.complementary) await complementary(ctx, s, market, token, price);
  return ctx.rec.finish(status, conclusion);
}

interface Watch {
  /** ms after the SELL when the order no longer read back as live, or null. */
  restingGoneMs: number | null;
  controlGoneMs: number | null;
  samples: { ms: number; resting: string | null; control: string | null }[];
}

/** Reads both orders every `pollMs` for `p1WatchMs`, or until both are gone. */
async function watchOrders(
  ctx: ProbeContext,
  s: TradingSession,
  resting: string,
  control: string | null,
): Promise<Watch> {
  const { clob, auth } = s.account;
  const t0 = Date.now();
  const w: Watch = { restingGoneMs: null, controlGoneMs: null, samples: [] };
  const state = async (id: string | null) =>
    id === null ? null : ((await clob.order(auth, id))?.rawStatus ?? "not_found");
  const gone = (st: string | null) => st !== null && st.toUpperCase() !== "LIVE";
  await poll(
    ctx,
    async () => {
      const [r, c] = await Promise.all([state(resting), state(control)]);
      const ms = Date.now() - t0;
      w.samples.push({ ms, resting: r, control: c });
      if (w.restingGoneMs === null && gone(r)) w.restingGoneMs = ms;
      if (w.controlGoneMs === null && gone(c)) w.controlGoneMs = ms;
      return w.restingGoneMs !== null && (control === null || w.controlGoneMs !== null) ? true : null;
    },
    ctx.options.p1WatchMs,
  );
  return w;
}

/** BUY on the token (resting) vs BUY on the other token at 1 − price: does the venue mint between them? */
async function complementary(
  ctx: ProbeContext,
  s: TradingSession,
  m: ProbeMarket,
  token: string,
  price: bigint,
): Promise<void> {
  const other = m.tokens.find((t) => t !== token);
  // The crossing BUY at 1 − price is the marketable side.
  const min = marketableShares(m, ONE - price);
  if (!other) return;
  const worst = limitWorst(m, "BUY", price, min, true) + limitWorst(m, "BUY", ONE - price, min, false);
  if (s.guard.committed() + worst > ctx.options.maxRiskMicros) {
    ctx.rec.note("complementary", { skipped: `needs $${usd(worst)} more than the remaining budget` });
    return;
  }
  const { signer, clob, auth } = s.account;
  const clock = ctx.services.clock;
  await s.guard.reconcile();
  const a = await limitOrder(signer, clock, m, token, { side: "BUY", price, size: min, postOnly: true });
  const ra = await tryOrder(ctx, s, "comp-resting-buy", a, { keep: true });
  if (!ra.ok) {
    ctx.rec.note("complementary", { skipped: `resting BUY refused: ${ra.errorMsg}` });
    return;
  }
  const b = await limitOrder(signer, clock, m, other, { side: "BUY", price: ONE - price, size: min });
  const rb = await tryOrder(ctx, s, "comp-crossing-buy", b, { keep: true });
  const aState = await clob.order(auth, a.orderHash);
  ctx.rec.note("complementary", {
    ok: rb.ok,
    status: rb.status,
    errorMsg: rb.errorMsg || undefined,
    restingBuy: orderState(aState),
  });
}
