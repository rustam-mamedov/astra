import { bookFill, openPosition } from "../engine/accounting/book.js";
import { computeFill, type FeeContext, type FillLeg } from "../engine/accounting/fills.js";
import { feeScheduleOf } from "../engine/markets/catalog.js";
import { emptyAccounting } from "../engine/model.js";
import { PolymarketAccounts } from "../venues/polymarket/accounts.js";
import type { Hex, OrderBookSnapshot, Side, VenueTrade } from "../venues/types.js";
import type { ProbeContext, TradingSession } from "./context.js";
import {
  bestAsk,
  bestBid,
  cash,
  costOf,
  findMarket,
  heldShares,
  limitOrder,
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
 * Live smoke: the order path of Astra against the real account, on the Astra CLOB key (nonce 1).
 *   1. test connection — `PolymarketAccounts.verifyAccount`, the same five steps as `POST /accounts/test-connection`;
 *   2. a post-only BUY at the lowest tick (far from the market), then its cancel by id;
 *   3. a FAK BUY of the minimum size (≥ $1, whole cents) on a tight book, then a FAK SELL of what it bought;
 *   4. accounting — every fill of the two orders is taken from `GET /data/trades` and booked with the engine's
 *      `computeFill` / `bookFill`; the booked cash and shares must equal the CLOB balance deltas exactly; no secret
 *      reached a log line or the result;
 *   5. reconciliation — no open orders on either key, pUSD on chain = CLOB cash, the Data API position of the token.
 * Money at risk: the BUY (≤ $3) plus its fee; the round trip costs the spread and two taker fees. A MARKET SELL is
 * floored to 2 decimals of shares, so < 0.01 share may stay in the wallet (reported as dust).
 */

/** The Astra key (`ASTRA_CLOB_KEY_NONCE` default): the smoke exercises the key the bots trade with. */
export const SMOKE_KEY_NONCE = 1;
const MAX_SPEND = 3_000_000n;
const CENT = 10_000n;
const SHARE_STEP = 10_000n;
/** A BUY / SELL price band where a round trip on the minimum size stays cheap. */
const MIN_PRICE = 200_000n;
const MAX_PRICE = 800_000n;
/** Proceeds the SELL back must reach: a margin over $1, the venue's minimum for marketable BUYs (P9 saw smaller SELLs pass). */
const MIN_SELL_USD = 1_050_000n;
const SELL_ATTEMPTS = 3;

interface Check {
  step: string;
  name: string;
  ok: boolean;
  detail: string;
}

interface BuyPlan {
  token: string;
  /** Worst ask the BUY may take. */
  price: bigint;
  /** USD, whole cents. */
  amount: bigint;
  /** Shares expected at `price`. */
  shares: bigint;
}

const ceilTo = (v: bigint, step: bigint): bigint => ((v + step - 1n) / step) * step;
const floorTo = (v: bigint, step: bigint): bigint => (v / step) * step;
const eqId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Minimum-size FAK BUY on a tight book in the price band, sellable back for ≥ $1.05 at the best bid. */
export function planBuy(m: ProbeMarket, token: string, book: OrderBookSnapshot, maxSpend = MAX_SPEND): BuyPlan | null {
  const bid = bestBid(book);
  const ask = bestAsk(book);
  if (bid === null || ask === null || bid <= 0n) return null;
  if (ask - bid > 2n * m.tick || ask < MIN_PRICE || ask > MAX_PRICE) return null;
  const forSell = ceilTo((MIN_SELL_USD * ONE + bid - 1n) / bid, SHARE_STEP);
  const shares = forSell > minShares(m) ? forSell : minShares(m);
  const price = priceForShares(book.asks, shares);
  if (price === null || price > MAX_PRICE) return null;
  let amount = ceilTo(costOf(shares, price), CENT);
  if (amount < ONE) amount = ONE;
  if (amount > maxSpend) return null;
  // The SELL back needs the depth too.
  if (priceForShares(book.bids, shares) === null) return null;
  return { token, price, amount, shares };
}

/** Fee context exactly as the engine's market catalog builds it (`/clob-markets` `fd` + Gamma's taker-only / rebate). */
export function feesOf(m: ProbeMarket): FeeContext {
  const feeSchedule = feeScheduleOf(m.gamma, { feeRate: m.feeRate, feeExponent: m.feeExponent });
  return { feesEnabled: feeSchedule !== null, feeSchedule };
}

const legsOf = (t: VenueTrade): FillLeg[] =>
  t.makerOrders.map((mo) => ({ assetId: mo.assetId, matchedAmount: mo.matchedAmount, priceRaw: mo.priceRaw }));

export async function run(ctx: ProbeContext): Promise<ProbeResult> {
  const checks: Check[] = [];
  const logLines: string[] = [];
  const log = (line: string) => {
    logLines.push(line);
    ctx.log(`smoke: ${line}`);
  };
  const check = (step: string, name: string, ok: boolean, detail: string) => {
    checks.push({ step, name, ok, detail });
    log(`${ok ? "ok  " : "FAIL"} ${step}/${name}: ${detail}`);
    return ok;
  };
  const finish = (): ProbeResult => {
    ctx.rec.note("checks", checks);
    const failed = checks.filter((c) => !c.ok);
    const passed = checks.length - failed.length;
    if (failed.length === 0)
      return ctx.rec.finish(
        "PASS",
        `${passed} checks passed: connection, post-only + cancel, FAK buy / sell, accounting, reconciliation`,
      );
    return ctx.rec.finish(
      "FAIL",
      `${failed.length} of ${checks.length} checks failed: ${failed.map((c) => `${c.step}/${c.name} (${c.detail})`).join("; ")}`,
    );
  };

  // Preflight on the Astra key: geoblock, close-only, cash ≥ $5, no open orders. Then the probe key (nonce 0) too.
  const s = await ctx.trading();
  const { clob, auth } = s.account;
  const wallet = s.account.wallet.wallet;
  const probeKey = await ctx.services.account(0);
  await s.guard.assertNoForeignOrders(probeKey.auth);
  ctx.rec.note("keys", { astraNonce: SMOKE_KEY_NONCE, astraApiKey: auth.apiKey, probeApiKey: probeKey.auth.apiKey });

  await testConnection(ctx, s, check);
  if (ctx.signal.aborted) return finish();

  const { market, value: plan } = await findMarket(
    ctx,
    "a tight book (≤ 2 ticks) with the ask in [0.2, 0.8], minimum size ≤ $3",
    async (m) => {
      for (const token of m.tokens) {
        const book = await clob.book(token);
        const p = planBuy(m, token, book);
        if (p && rests(book, m.tick) && (bestBid(book) ?? 0n) > m.tick) return p;
      }
      return null;
    },
  );
  ctx.rec.note("plan", {
    token: plan.token,
    price: usd(plan.price),
    amount: usd(plan.amount),
    shares: usd(plan.shares),
    fees: feesOf(market),
  });

  await postOnlyAndCancel(ctx, s, market, plan.token, check);
  if (ctx.signal.aborted) return finish();

  await roundTrip(ctx, s, market, plan, check, log);

  // 5. Reconciliation.
  const openAstra = await clob.openOrders(auth);
  const openProbe = await clob.openOrders(probeKey.auth);
  check(
    "reconcile",
    "no open orders",
    openAstra.length === 0 && openProbe.length === 0,
    `Astra key ${openAstra.length}, probe key ${openProbe.length}`,
  );
  const chainVsClob = await poll(ctx, async () => {
    const [chain, venue] = await Promise.all([ctx.services.onchain().pusdBalance(wallet), cash(ctx, true)]);
    return chain === venue ? { chain, venue } : null;
  });
  if (chainVsClob) check("reconcile", "pUSD on chain = CLOB cash", true, `$${usd(chainVsClob.chain)}`);
  else {
    const [chain, venue] = await Promise.all([ctx.services.onchain().pusdBalance(wallet), cash(ctx, true)]);
    check("reconcile", "pUSD on chain = CLOB cash", false, `chain $${usd(chain)} ≠ CLOB $${usd(venue)}`);
  }
  try {
    const clobShares = await heldShares(ctx, plan.token);
    const seen = await poll(ctx, async () => {
      const list = await ctx.services.data().positions(wallet, { conditionIds: [market.conditionId] });
      const size = list.find((p) => p.assetId === plan.token)?.size ?? 0n;
      return size === clobShares ? size : null;
    });
    ctx.rec.note("dataApiPosition", { token: plan.token, clobShares: usd(clobShares), dataApiMatches: seen !== null });
  } catch (err) {
    ctx.rec.note("dataApiPosition", { error: errorText(err) });
  }

  // Logs: nothing the smoke logged or recorded carries a secret (before the runner's scrubber).
  const text = JSON.stringify({ o: ctx.rec.observations, r: ctx.rec.raw, logLines }, (_k, v: unknown) =>
    typeof v === "bigint" ? v.toString() : v,
  );
  const leaks = ctx.scrubber.text(text) !== text;
  check(
    "logs",
    "no secret in logs / result",
    !leaks,
    leaks ? "a secret value reached the output (scrubbed on write)" : `${logLines.length} log lines, result clean`,
  );
  return finish();
}

/** 1. The five connection steps with the Astra nonce; the relayer step is always a warning: it has no read-only check. */
async function testConnection(
  ctx: ProbeContext,
  s: TradingSession,
  check: (step: string, name: string, ok: boolean, detail: string) => boolean,
): Promise<void> {
  const steps: { step: string; status: string; message?: string }[] = [];
  const venue = new PolymarketAccounts({
    clob: ctx.services.clob,
    onchain: ctx.services.onchain(),
    data: ctx.services.data(),
    relayerTransport: ctx.services.relayerTransport,
    clobKeyNonce: SMOKE_KEY_NONCE,
  });
  const out = await venue.verifyAccount(
    ctx.services.creds.accountSecrets(s.account.wallet.wallet),
    (step, status, message) => steps.push({ step, status, message }),
    { signal: ctx.signal },
  );
  if (out.ok) ctx.scrubber.add(out.account.clobCreds.secret, out.account.clobCreds.passphrase);
  ctx.rec.note("connection", {
    steps: steps.filter((x) => x.status !== "running"),
    ok: out.ok,
    ...(out.ok
      ? {
          cash: usd(out.account.cash),
          positionsValue: usd(out.account.positionsValue),
          approvalsOk: out.account.approvalsOk,
        }
      : { failedStep: out.failedStep, error: out.error }),
  });
  if (
    !check("connection", "test connection", out.ok, out.ok ? "5 steps done" : `${out.failedStep}: ${out.error}`) ||
    !out.ok
  )
    return;
  const warnings = steps.filter((x) => x.status === "warning").map((x) => x.step);
  check(
    "connection",
    "only the relayer warns",
    warnings.every((w) => w === "relayer"),
    `warnings: ${warnings.join(", ") || "none"}`,
  );
  check("connection", "approvals set", out.account.approvalsOk, out.account.approvalsOk ? "all six" : "missing");
  check(
    "connection",
    "same Astra key",
    out.account.clobCreds.apiKey === s.account.auth.apiKey,
    `nonce ${SMOKE_KEY_NONCE}`,
  );
  check("connection", "wallet", eqId(out.account.walletAddress, s.account.wallet.wallet), out.account.walletAddress);
}

/** 2. Post-only BUY at the lowest tick: rests, is listed, cancel by id, the venue reports it cancelled unfilled. */
async function postOnlyAndCancel(
  ctx: ProbeContext,
  s: TradingSession,
  m: ProbeMarket,
  token: string,
  check: (step: string, name: string, ok: boolean, detail: string) => boolean,
): Promise<void> {
  const { clob, auth, signer } = s.account;
  const order = await limitOrder(signer, ctx.services.clock, m, token, {
    side: "BUY",
    price: m.tick,
    size: minShares(m),
    postOnly: true,
    orderType: "GTC",
  });
  const placed = await tryOrder(ctx, s, "post-only", order, { keep: true });
  if (
    !check(
      "post-only",
      "rests",
      placed.ok && placed.status === "live",
      `${placed.status ?? "error"} ${placed.errorMsg}`.trim(),
    )
  )
    return;
  const listed = await poll(ctx, async () =>
    (await clob.openOrders(auth, { market: m.conditionId })).some((o) => eqId(o.id, order.orderHash)) ? true : null,
  );
  check("post-only", "listed in open orders", listed === true, listed ? "GET /data/orders" : "not listed");
  const c = await s.guard.cancel([order.orderHash]);
  check(
    "post-only",
    "cancel by id",
    c.canceled.some((id) => eqId(id, order.orderHash)),
    JSON.stringify(c.notCanceled),
  );
  const after = await poll(ctx, async () => {
    const o = await clob.order(auth, order.orderHash);
    return o && o.status !== "live" ? o : null;
  });
  check(
    "post-only",
    "cancelled unfilled",
    after?.status === "cancelled" && after.sizeMatched === 0n,
    after ? `${after.rawStatus}, matched ${usd(after.sizeMatched)}` : "still live",
  );
}

interface Booked {
  side: Side;
  hash: Hex;
  trades: number;
  shares: bigint;
  amount: bigint;
  fee: bigint;
  cashDelta: bigint;
}

/** 3–4. FAK BUY, FAK SELL (up to three tries for the remainder); each fill is booked like the engine books it. */
async function roundTrip(
  ctx: ProbeContext,
  s: TradingSession,
  m: ProbeMarket,
  plan: BuyPlan,
  check: (step: string, name: string, ok: boolean, detail: string) => boolean,
  log: (line: string) => void,
): Promise<void> {
  const { clob, auth, signer } = s.account;
  const clock = ctx.services.clock;
  const fees = feesOf(m);
  const acct = emptyAccounting();
  const pos = openPosition(
    { id: "smoke", botId: "smoke", accountId: "smoke", marketId: m.conditionId, tokenId: plan.token, outcome: "" },
    Date.now(),
  );
  const booked: Booked[] = [];
  const startedSec = clock.nowSec() - 5;
  const cash0 = await cash(ctx, true);
  const shares0 = await heldShares(ctx, plan.token);
  ctx.rec.note("before", { cash: usd(cash0), shares: usd(shares0) });

  /** Trades of our taker order until they add up to `filled` shares; then booked. */
  const book = async (side: Side, hash: Hex, filled: bigint): Promise<Booked | null> => {
    const ours = async () =>
      (await clob.trades(auth, { market: m.conditionId, after: startedSec })).filter(
        (t) => eqId(t.takerOrderId, hash) && t.status !== "FAILED",
      );
    const matched = (list: VenueTrade[]) =>
      list.reduce((a, t) => a + t.makerOrders.reduce((b, mo) => b + mo.matchedAmount, 0n), 0n);
    const exact = await poll(ctx, async () => {
      const list = await ours();
      return list.length > 0 && matched(list) === filled ? list : null;
    });
    // On a mismatch the trades that are there are still booked, so the balance check shows the difference.
    const trades = exact ?? (await ours());
    check(
      "accounting",
      `${side} trades`,
      exact !== null,
      `${trades.length} trade(s), ${usd(matched(trades))} of ${usd(filled)} shares`,
    );
    if (trades.length === 0) return null;
    const b: Booked = { side, hash, trades: trades.length, shares: 0n, amount: 0n, fee: 0n, cashDelta: 0n };
    for (const t of trades) {
      ctx.rec.push(`trade-${side}`, t);
      const f = computeFill({ role: "taker", side, tokenId: plan.token, legs: legsOf(t) }, fees);
      const e = bookFill(acct, pos, f, t.matchTime || Date.now());
      b.shares += f.shares;
      b.amount += f.amount;
      b.fee += f.fee;
      b.cashDelta += e.cashDelta;
    }
    booked.push(b);
    return b;
  };

  /** CLOB cash and shares until they equal the booked totals (the venue settles asynchronously). */
  const balancesMatch = async (label: string) => {
    const want = { cash: cash0 + acct.cash, shares: shares0 + pos.shares };
    let last = { cash: 0n, shares: 0n };
    const ok = await poll(ctx, async () => {
      last = { cash: await cash(ctx, true), shares: await heldShares(ctx, plan.token) };
      return last.cash === want.cash && last.shares === want.shares ? true : null;
    });
    check(
      "accounting",
      `${label}: CLOB balances = booked`,
      ok === true,
      `cash $${usd(last.cash)} (booked $${usd(want.cash)}), shares ${usd(last.shares)} (booked ${usd(want.shares)})`,
    );
  };

  // FAK BUY.
  const buyOrder = await marketOrder(signer, clock, m, plan.token, {
    side: "BUY",
    price: plan.price,
    amount: plan.amount,
    orderType: "FAK",
  });
  const buy = await tryOrder(ctx, s, "fak-buy", buyOrder, { keep: true });
  const bought = buy.result?.takingAmount ?? 0n;
  if (
    !check(
      "fak",
      "BUY filled",
      buy.ok && buy.status === "matched" && bought > 0n,
      `${buy.status ?? "error"} ${usd(buy.result?.makingAmount)} USD → ${usd(bought)} shares ${buy.errorMsg}`.trim(),
    )
  )
    return;
  const b = await book("BUY", buyOrder.orderHash, bought);
  if (b) {
    check(
      "accounting",
      "BUY amount = venue making amount",
      b.amount === buy.result!.makingAmount,
      `booked $${usd(b.amount)} + fee $${usd(b.fee)}, venue $${usd(buy.result!.makingAmount)}`,
    );
    await balancesMatch("after BUY");
  }

  // FAK SELL of everything bought (floored to 2 decimals), retried on a partial fill.
  let left = floorTo(bought, SHARE_STEP);
  for (let i = 0; i < SELL_ATTEMPTS && left >= SHARE_STEP && !ctx.signal.aborted; i++) {
    const bookNow = await clob.book(plan.token);
    const price = priceForShares(bookNow.bids, left) ?? bestBid(bookNow);
    if (price === null) {
      check("fak", "SELL book", false, "no bids left to sell into");
      break;
    }
    const sellOrder = await marketOrder(signer, clock, m, plan.token, {
      side: "SELL",
      price,
      amount: left,
      orderType: "FAK",
    });
    const sell = await tryOrder(ctx, s, `fak-sell-${i + 1}`, sellOrder, { keep: true });
    const sold = sell.ok && sell.status === "matched" ? (sell.result?.makingAmount ?? 0n) : 0n;
    log(
      `SELL ${i + 1}: ${sell.status ?? "error"} ${usd(sold)} of ${usd(left)} shares @ ≥ ${usd(price)} ${sell.errorMsg}`.trim(),
    );
    if (sold > 0n) {
      const x = await book("SELL", sellOrder.orderHash, sold);
      if (x)
        check(
          "accounting",
          `SELL ${i + 1} proceeds = venue taking amount`,
          x.amount === sell.result!.takingAmount,
          `booked $${usd(x.amount)} − fee $${usd(x.fee)}, venue $${usd(sell.result!.takingAmount)}`,
        );
    }
    left -= sold;
  }
  check(
    "fak",
    "SELL filled",
    left < SHARE_STEP,
    left < SHARE_STEP
      ? `sold ${usd(floorTo(bought, SHARE_STEP))} shares`
      : `${usd(left)} shares unsold (kept in the wallet)`,
  );
  await balancesMatch("after SELL");

  ctx.rec.note("accounting", {
    fills: booked.map((x) => ({
      ...x,
      shares: usd(x.shares),
      amount: usd(x.amount),
      fee: usd(x.fee),
      cashDelta: usd(x.cashDelta),
    })),
    cashDelta: usd(acct.cash),
    feesPaid: usd(acct.feesPaid),
    realizedPnl: usd(acct.realizedPnl),
    dustShares: usd(pos.shares),
    dustCostBasis: usd(pos.costBasis),
    positionStatus: pos.status,
  });
}
