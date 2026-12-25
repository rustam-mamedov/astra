import { pow10 } from "@astra/shared";
import { computeAmounts, ROUNDING } from "../venues/polymarket/amounts.js";
import type { OrderBookSnapshot } from "../venues/types.js";
import type { ProbeContext } from "./context.js";
import { ProbeAbort, worstCash } from "./guard.js";
import {
  farBuyPrice,
  findMarket,
  limitOrder,
  limitWorst,
  marketOrder,
  minShares,
  ONE,
  priceForUsd,
  rests,
  tryOrder,
  type Attempt,
  type ProbeMarket,
} from "./markets.js";
import { decimalString, usd, type ProbeResult } from "./result.js";

/**
 * P5 order hash:
 * (a) the local EIP-712 hash equals the venue `orderID`;
 * (b) how old a signed `timestamp` may be (pre-signing): far post-only BUYs signed 5 s … 1 h ago;
 * (c) whether a MARKET BUY FOK whose `takerAmount` is rounded down (like `19230700` for $10 @ 0.52) is accepted:
 *     $1 at a price where 1/price has more decimals than the amount precision.
 * Money at risk: (a)(b) resting far BUYs of `mos` shares at the lowest tick, cancelled at once; (c) $1 plus the
 * taker fee — the shares are kept (and reused by P1 in an `all` run).
 */

const MARKET_BUY_USD = ONE;

/** Grid price ≥ `from` (≤ `max`) at which `usd / price` is inexact at the amount precision. */
function inexactPrice(m: ProbeMarket, from: bigint, max: bigint): bigint | null {
  const a = ROUNDING[m.tickSize].amount;
  for (let p = from; p <= max && p < ONE; p += m.tick) {
    if ((MARKET_BUY_USD * pow10(a)) % p !== 0n) return p;
  }
  return null;
}

interface MarketBuyPlan {
  token: string;
  price: bigint;
  book: OrderBookSnapshot;
}

function planMarketBuy(m: ProbeMarket, token: string, book: OrderBookSnapshot): MarketBuyPlan | null {
  const worst = priceForUsd(book.asks, MARKET_BUY_USD);
  if (worst === null) return null;
  // takerAmount (shares at the limit price) must reach the minimum size: price ≤ $1 / min.
  const maxPrice = (MARKET_BUY_USD * ONE) / minShares(m);
  const price = inexactPrice(m, worst, maxPrice < ONE - m.tick ? maxPrice : ONE - m.tick);
  return price === null ? null : { token, price, book };
}

export async function run(ctx: ProbeContext): Promise<ProbeResult> {
  const s = await ctx.trading();
  const { signer } = s.account;
  const clock = ctx.services.clock;
  const { market, value } = await findMarket(
    ctx,
    "cheap asks (≤ $1 / min size) for a $1 MARKET BUY and room for far BUYs",
    async (m) => {
      for (const token of m.tokens) {
        const book = await ctx.services.clob.book(token);
        if (!rests(book, farBuyPrice(m))) continue;
        const plan = planMarketBuy(m, token, book);
        if (plan) return plan;
      }
      return null;
    },
  );
  const min = minShares(market);
  const far = farBuyPrice(market);
  const farWorst = limitWorst(market, "BUY", far, min, true);
  if (farWorst + MARKET_BUY_USD * 2n > ctx.options.maxRiskMicros)
    throw new ProbeAbort("BLOCKED", "budget", `Orders need more than the $${usd(ctx.options.maxRiskMicros)} limit`);

  // (a) hash = orderID.
  const first = await limitOrder(signer, clock, market, value.token, {
    side: "BUY",
    price: far,
    size: min,
    postOnly: true,
  });
  const a = await tryOrder(ctx, s, "hash", first);
  const hashMatches = a.ok ? a.orderId?.toLowerCase() === first.orderHash.toLowerCase() : null;
  ctx.rec.note("hash", {
    local: first.orderHash,
    venue: a.orderId,
    matches: hashMatches,
    errorMsg: a.errorMsg || undefined,
  });

  // (b) timestamp age.
  const ages: (Attempt & { ageSec: number })[] = [];
  for (const ageSec of ctx.options.p5AgesSec) {
    const o = await limitOrder(signer, clock, market, value.token, {
      side: "BUY",
      price: far,
      size: min,
      postOnly: true,
      timestamp: clock.now() - ageSec * 1000,
    });
    ages.push({ ...(await tryOrder(ctx, s, `age-${ageSec}s`, o)), ageSec });
    await s.guard.reconcile();
  }
  const acceptedAges = ages.filter((x) => x.ok).map((x) => x.ageSec);
  const rejectedAges = ages.filter((x) => !x.ok);
  const maxAccepted = acceptedAges.length ? Math.max(...acceptedAges) : null;
  ctx.rec.note("timestampAge", {
    tried: ages.map((x) => ({ ageSec: x.ageSec, ok: x.ok, errorMsg: x.errorMsg || undefined })),
    maxAcceptedSec: maxAccepted,
    firstRejected: rejectedAges[0] ? { ageSec: rejectedAges[0].ageSec, errorMsg: rejectedAges[0].errorMsg } : null,
  });

  // (c) MARKET BUY FOK with a rounded-down takerAmount.
  const amounts = computeAmounts({
    type: "MARKET",
    side: "BUY",
    price: value.price,
    amount: MARKET_BUY_USD,
    tickSize: market.tickSize,
  });
  const exactShares = decimalString((MARKET_BUY_USD * 10n ** 12n) / value.price, 12);
  const mb = await marketOrder(signer, clock, market, value.token, {
    side: "BUY",
    price: value.price,
    amount: MARKET_BUY_USD,
    orderType: "FOK",
  });
  const worst = worstCash({ side: "BUY", makerAmount: mb.makerAmount, takerAmount: mb.takerAmount, postOnly: false });
  const c = await tryOrder(ctx, s, "market-buy", mb, { keep: true });
  ctx.rec.note("marketBuy", {
    usd: usd(MARKET_BUY_USD),
    limitPrice: usd(value.price),
    makerAmount: amounts.makerAmount.toString(),
    takerAmount: amounts.takerAmount.toString(),
    exactSharesAtLimit: exactShares,
    worstCash: usd(worst),
    ok: c.ok,
    status: c.status,
    errorMsg: c.errorMsg || undefined,
    errorKind: c.errorKind,
    making: usd(c.result?.makingAmount),
    taking: usd(c.result?.takingAmount),
  });

  const parts: string[] = [];
  let status: ProbeResult["status"] = "PASS";
  if (hashMatches === true) parts.push("local hash = orderID");
  else {
    status = "FINDING";
    parts.push(
      hashMatches === false
        ? `HASH MISMATCH (local ${first.orderHash}, venue ${a.orderId})`
        : `hash not checked (${a.errorMsg})`,
    );
  }
  parts.push(
    maxAccepted === null
      ? "no signed age accepted"
      : `timestamps up to ${maxAccepted}s old accepted${rejectedAges[0] ? `, ${rejectedAges[0].ageSec}s rejected ("${rejectedAges[0].errorMsg}")` : ""}`,
  );
  if (maxAccepted === null) status = "FINDING";
  if (c.ok) parts.push(`MARKET BUY FOK with rounded takerAmount ${amounts.takerAmount} accepted (${c.status})`);
  else if (c.errorKind === "fok_killed") {
    parts.push(`MARKET BUY FOK killed for liquidity ("${c.errorMsg}") — rounding not rejected, rerun for a fill`);
    if (status === "PASS") status = "FINDING";
  } else {
    parts.push(`MARKET BUY with rounded takerAmount REJECTED: "${c.errorMsg}"`);
    status = "FINDING";
  }
  return ctx.rec.finish(status, parts.join("; "));
}
