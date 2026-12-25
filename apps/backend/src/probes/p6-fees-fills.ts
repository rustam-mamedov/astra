import { takerFee } from "../engine/accounting/fees.js";
import { parseTrade } from "../venues/polymarket/clob.js";
import type { VenueTrade } from "../venues/types.js";
import type { ProbeContext } from "./context.js";
import { ProbeAbort, worstCash } from "./guard.js";
import {
  cash,
  costOf,
  findMarket,
  marketOrder,
  minShares,
  ONE,
  poll,
  priceForShares,
  priceForUsd,
  tryOrder,
  type ProbeMarket,
} from "./markets.js";
import { decimalString, errorText, usd, type ProbeResult } from "./result.js";

/**
 * P6 fees & fills: one small MARKET BUY FOK on a fee-bearing market, then
 * - the raw `GET /data/trades` record of the fill (all fee-like fields as sent);
 * - the fee by the formula `shares × rate × (p(1 − p))^exponent`: once at the VWAP of the fill, truncated to 5
 *   decimals (the engine's `takerFee`), and for comparison the exact sum over the maker legs;
 * - the fee derived from the pUSD balance (before − after − notional);
 * - the shape of `maker_orders[]`, `bucket_index`, `trader_side`, and whether a maker sat on the complementary token.
 * Money at risk: max($1, min size × ask) ≤ $2 plus the taker fee; the shares are kept.
 */

const MAX_SPEND = 2_000_000n;
const CENT = 10_000n;

/** Exact `Σ shares × rate × (p(1 − p))^exponent` over the maker legs, as a decimal string (USD). Inputs in micros. */
function feePerLeg(legs: { shares: bigint; price: bigint }[], rate: bigint, exponent: number): string {
  const e = BigInt(exponent);
  let num = 0n;
  for (const l of legs) num += l.shares * rate * (l.price * (ONE - l.price)) ** e;
  return decimalString(num, 12 + 12 * exponent);
}

interface Plan {
  token: string;
  price: bigint;
  amount: bigint;
}

function plan(m: ProbeMarket, asks: Parameters<typeof priceForUsd>[0]): Plan | null {
  const min = minShares(m);
  const atMin = priceForShares(asks, min);
  if (atMin === null) return null;
  let amount = costOf(min, atMin);
  amount = ((amount + CENT - 1n) / CENT) * CENT; // whole cents
  if (amount < ONE) amount = ONE;
  for (let i = 0; i < 3; i++) {
    const price = priceForUsd(asks, amount);
    if (price === null || price >= ONE - m.tick + 1n) return null;
    // takerAmount at the limit price must still reach the minimum size.
    if ((amount * ONE) / price >= min) return amount <= MAX_SPEND ? { token: "", price, amount } : null;
    amount = ((costOf(min, price) + CENT - 1n) / CENT) * CENT;
  }
  return null;
}

export async function run(ctx: ProbeContext): Promise<ProbeResult> {
  const s = await ctx.trading();
  const { signer, clob, auth } = s.account;
  const clock = ctx.services.clock;
  const { market, value } = await findMarket(ctx, "a fee-bearing market where min size × ask ≤ $2", async (m) => {
    if (m.feeRate <= 0n) return null;
    for (const token of m.tokens) {
      const book = await clob.book(token);
      const p = plan(m, book.asks);
      if (p) return { ...p, token };
    }
    return null;
  });
  const order = await marketOrder(signer, clock, market, value.token, {
    side: "BUY",
    price: value.price,
    amount: value.amount,
    orderType: "FOK",
  });
  const worst = worstCash({
    side: "BUY",
    makerAmount: order.makerAmount,
    takerAmount: order.takerAmount,
    postOnly: false,
  });
  if (worst > ctx.options.maxRiskMicros)
    throw new ProbeAbort("BLOCKED", "budget", `MARKET BUY needs $${usd(worst)} > risk limit`);

  const before = await cash(ctx, true);
  const startedSec = clock.nowSec() - 5;
  const buy = await tryOrder(ctx, s, "market-buy", order, { keep: true });
  ctx.rec.note("order", {
    usd: usd(value.amount),
    limitPrice: usd(value.price),
    ok: buy.ok,
    status: buy.status,
    errorMsg: buy.errorMsg || undefined,
    making: usd(buy.result?.makingAmount),
    taking: usd(buy.result?.takingAmount),
    tradeIds: buy.result?.tradeIds,
  });
  if (!buy.ok) {
    const status = buy.errorKind === "fok_killed" ? "BLOCKED" : "FINDING";
    return ctx.rec.finish(status, `MARKET BUY not filled: "${buy.errorMsg}"`);
  }

  // Raw /data/trades (signed GET on the same transport) until the taker trade shows up.
  const rawTrade = await poll(ctx, async () => {
    const path = "/data/trades";
    const res = await ctx.services.clobTransport.request<unknown>({
      method: "GET",
      path,
      query: { market: market.conditionId, after: startedSec },
      headers: auth.headers(clock.nowSec(), "GET", path),
    });
    const data = (res.body as { data?: unknown[] } | null)?.data ?? (Array.isArray(res.body) ? res.body : []);
    const hit = data.find(
      (t) =>
        typeof t === "object" &&
        t !== null &&
        String((t as Record<string, unknown>).taker_order_id).toLowerCase() === order.orderHash.toLowerCase(),
    );
    return (hit as Record<string, unknown> | undefined) ?? null;
  });
  if (!rawTrade)
    return ctx.rec.finish(
      "FINDING",
      `Order ${buy.status} but no /data/trades record with taker_order_id = ${order.orderHash} within ${ctx.options.pollTimeoutMs} ms`,
    );
  ctx.rec.push("data/trades", rawTrade);
  let trade: VenueTrade | null = null;
  try {
    trade = parseTrade(rawTrade);
  } catch (err) {
    ctx.rec.note("parseTradeError", errorText(err));
  }

  const after = await poll(ctx, async () => {
    const c = await cash(ctx, true);
    return c !== before ? c : null;
  });

  // Fills at the taker's price: complementary makers trade at 1 − their price.
  const makers = Array.isArray(rawTrade.maker_orders) ? (rawTrade.maker_orders as Record<string, unknown>[]) : [];
  const tokenId = String(rawTrade.asset_id ?? value.token);
  const fills = (trade?.makerOrders ?? []).map((mo) => ({
    shares: mo.matchedAmount,
    price: mo.assetId === tokenId ? mo.price : ONE - mo.price,
    complementary: mo.assetId !== tokenId,
  }));
  const tradeSize = trade?.size ?? 0n;
  const tradePrice = trade?.price ?? 0n;
  const fillsNotional = fills.length
    ? fills.reduce((a, f) => a + (f.shares * f.price) / ONE, 0n)
    : (tradeSize * tradePrice) / ONE;
  // The taker pays exactly its reported making amount; maker prices are rounded ratios (seen: "0.042999999914").
  const paid = buy.result?.makingAmount ?? null;
  const notional = paid !== null && paid > 0n ? paid : fillsNotional;
  const formulaFee = takerFee(tradeSize, { num: notional, den: tradeSize }, true, {
    rate: market.feeRate,
    exponent: market.feeExponent,
    takerOnly: true,
    rebateRate: 0n,
  });
  const perLeg = feePerLeg(
    fills.length ? fills : [{ shares: tradeSize, price: tradePrice }],
    market.feeRate,
    market.feeExponent,
  );
  const bpsFee = trade ? (notional * BigInt(trade.feeRateBps)) / 10_000n : null;
  const balanceFee = after === null ? null : before - after - notional;
  const feeFields = Object.fromEntries(Object.entries(rawTrade).filter(([k]) => /fee/i.test(k)));
  const makerFeeFields = makers.map((m) => Object.fromEntries(Object.entries(m).filter(([k]) => /fee/i.test(k))));

  ctx.rec.note("fill", {
    size: usd(tradeSize),
    price: usd(tradePrice),
    notional: usd(notional),
    notionalFromFills: usd(fillsNotional),
    traderSide: rawTrade.trader_side ?? null,
    bucketIndex: rawTrade.bucket_index ?? null,
    status: rawTrade.status ?? null,
    complementaryMaker: fills.some((f) => f.complementary),
    makerOrderKeys: makers[0] ? Object.keys(makers[0]).sort() : [],
    makerOrders: makers.length,
  });
  ctx.rec.note("fee", {
    schedule: { rate: usd(market.feeRate), exponent: market.feeExponent },
    rawFeeFields: feeFields,
    rawMakerFeeFields: makerFeeFields,
    formulaAtVwap: usd(formulaFee),
    formulaPerLegExact: perLeg,
    fromFeeRateBps: usd(bpsFee),
    fromBalance: usd(balanceFee),
    cashBefore: usd(before),
    cashAfter: usd(after),
  });

  const parts = [
    `filled ${usd(tradeSize)} @ ${usd(tradePrice)}; formula fee ${usd(formulaFee)} (exact sum over the legs ${perLeg})`,
  ];
  let status: ProbeResult["status"] = "PASS";
  if (balanceFee === null) {
    status = "FINDING";
    parts.push("cash did not change within the poll window: balance-derived fee unknown");
  } else if (balanceFee === formulaFee) parts.push(`balance-derived fee ${usd(balanceFee)} matches the formula`);
  else {
    status = "FINDING";
    parts.push(`balance-derived fee ${usd(balanceFee)} ≠ formula ${usd(formulaFee)}`);
  }
  parts.push(
    Object.keys(feeFields).length
      ? `trade fee fields: ${Object.keys(feeFields).join(", ")}`
      : "no fee field in /data/trades",
  );
  parts.push(
    `maker_orders[${makers.length}] keys: ${makers[0] ? Object.keys(makers[0]).sort().join(",") : "-"}; bucket_index=${String(rawTrade.bucket_index)}; complementary=${fills.some((f) => f.complementary)}`,
  );

  // Data API view of the same fill (public, best effort).
  try {
    const wallet = s.account.wallet.wallet;
    const res = await ctx.services.dataTransport.get<unknown>("/trades", { user: wallet, limit: 10, takerOnly: false });
    const list = Array.isArray(res.body) ? res.body : [];
    ctx.rec.push(
      "data-api/trades",
      list.find(
        (t) =>
          typeof t === "object" &&
          t !== null &&
          (t as Record<string, unknown>).transactionHash === rawTrade.transaction_hash,
      ) ?? null,
    );
  } catch (err) {
    ctx.rec.note("dataApiError", errorText(err));
  }
  return ctx.rec.finish(status, parts.join("; "));
}
