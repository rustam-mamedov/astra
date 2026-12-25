import type { ProbeContext } from "./context.js";
import {
  bestAsk,
  bestBid,
  findMarket,
  heldShares,
  marketOrder,
  minShares,
  ONE,
  poll,
  priceForShares,
  priceForUsd,
  tryOrder,
} from "./markets.js";
import { usd, type ProbeResult } from "./result.js";

/**
 * P9 marketable minimum: does the market's minimum size (`mos`, in shares — P4) apply to
 * marketable orders too? P4 checked resting orders only and P1 saw a $1 minimum for a marketable BUY. A FAK BUY of $1 at
 * an ask in [0.4, 0.8] takes 1.25–2.5 shares, below a `mos` of 5; if it fills, a FAK SELL of those shares (proceeds
 * under $1) answers the same for SELL. It matters for small bots: if `mos` applied, entries of a few dollars at a high
 * price would be impossible. Money at risk: $1 plus the fee; shares a rejected SELL leaves stay in the wallet (≈ $1).
 */

const BUY_USD = ONE;
const MIN_PRICE = 400_000n;
const MAX_PRICE = 800_000n;
const SHARE_STEP = 10_000n;

export async function run(ctx: ProbeContext): Promise<ProbeResult> {
  const s = await ctx.trading();
  const { clob, signer } = s.account;
  const clock = ctx.services.clock;

  const { market, value: plan } = await findMarket(
    ctx,
    "a tight book with the ask in [0.4, 0.8] where $1 buys fewer shares than the minimum size",
    async (m) => {
      for (const token of m.tokens) {
        const book = await clob.book(token);
        const ask = bestAsk(book);
        const bid = bestBid(book);
        if (
          ask === null ||
          bid === null ||
          bid <= m.tick ||
          ask - bid > 2n * m.tick ||
          ask < MIN_PRICE ||
          ask > MAX_PRICE
        )
          continue;
        const price = priceForUsd(book.asks, BUY_USD);
        if (price === null || price !== ask) continue;
        const shares = (BUY_USD * ONE) / ask;
        if (shares >= minShares(m) || priceForShares(book.bids, shares) === null) continue;
        return { token, ask, shares };
      }
      return null;
    },
  );
  ctx.rec.note("plan", {
    token: plan.token,
    ask: usd(plan.ask),
    buyUsd: usd(BUY_USD),
    expectedShares: usd(plan.shares),
    mos: usd(minShares(market)),
  });

  const buyOrder = await marketOrder(signer, clock, market, plan.token, {
    side: "BUY",
    price: plan.ask,
    amount: BUY_USD,
    orderType: "FAK",
  });
  const buy = await tryOrder(ctx, s, "fak-buy-below-mos", buyOrder, { keep: true });
  const bought = buy.ok && buy.status === "matched" ? (buy.result?.takingAmount ?? 0n) : 0n;
  ctx.rec.note("buy", { ok: buy.ok, status: buy.status, shares: usd(bought), errorMsg: buy.errorMsg });
  if (bought === 0n) {
    const why = buy.errorMsg || `status ${buy.status ?? "none"}`;
    const minRule = /minimum|min size|lower than/i.test(why);
    return ctx.rec.finish(
      minRule ? "PASS" : "FINDING",
      `A marketable BUY of $1 (${usd(plan.shares)} shares < mos ${usd(minShares(market))}) was ${minRule ? "rejected by the minimum size" : "not filled"}: ${why}`,
    );
  }

  // The shares settle on the CLOB asynchronously (seen: "balance: 0" right after a taker BUY).
  const held =
    (await poll(ctx, async () => {
      const h = await heldShares(ctx, plan.token);
      return h > 0n ? h : null;
    })) ?? 0n;
  const toSell = (held / SHARE_STEP) * SHARE_STEP;
  const bookNow = await clob.book(plan.token);
  const price = priceForShares(bookNow.bids, toSell) ?? bestBid(bookNow);
  if (toSell === 0n || price === null) {
    return ctx.rec.finish(
      "FINDING",
      `A marketable BUY of ${usd(bought)} shares < mos ${usd(minShares(market))} was ACCEPTED; the SELL could not be tried (held ${usd(held)}, bid ${usd(price)})`,
    );
  }
  const sellOrder = await marketOrder(signer, clock, market, plan.token, {
    side: "SELL",
    price,
    amount: toSell,
    orderType: "FAK",
  });
  const sell = await tryOrder(ctx, s, "fak-sell-below-mos", sellOrder, { keep: true });
  const sold = sell.ok && sell.status === "matched" ? (sell.result?.makingAmount ?? 0n) : 0n;
  ctx.rec.note("sell", {
    ok: sell.ok,
    status: sell.status,
    shares: usd(toSell),
    sold: usd(sold),
    proceeds: usd(sell.result?.takingAmount),
    errorMsg: sell.errorMsg,
  });
  const sellText =
    sold > 0n
      ? `ACCEPTED (${usd(sold)} shares for $${usd(sell.result?.takingAmount)})`
      : `rejected: ${sell.errorMsg || `status ${sell.status ?? "none"}`}`;
  return ctx.rec.finish(
    "PASS",
    `mos ${usd(minShares(market))}: a marketable BUY of $1 → ${usd(bought)} shares was ACCEPTED; a marketable SELL of ${usd(toSell)} shares was ${sellText}`,
  );
}
