import type { ProbeContext } from "./context.js";
import { ProbeAbort } from "./guard.js";
import {
  findMarket,
  limitOrder,
  limitWorst,
  minShares,
  rests,
  tryOrder,
  type Attempt,
  type ProbeMarket,
} from "./markets.js";
import { usd, type ProbeResult } from "./result.js";

/**
 * P4 min size: are `orderMinSize` / `mos` shares or USD?
 *
 * Four post-only BUYs far below the market, each cancelled at once: `mos` shares and `mos − 0.01` shares, at
 * ~$0.05 and ~$0.01. Shares ⇒ both `mos` orders rest and both smaller ones are rejected for size; USD ⇒ the
 * `mos`-share orders (notional ≪ `mos` USD) are rejected for size too. Money at risk: the notional of the
 * resting orders (≤ `mos` × $0.05, cancelled immediately); nothing fills unless the book jumps to the bid.
 */

const CENT = 10_000n;
const FIVE_CENTS = 50_000n;

/** `v` rounded up to the tick grid (both low prices are grid multiples for every tick but 0.1). */
const ceilTick = (v: bigint, tick: bigint) => ((v + tick - 1n) / tick) * tick;

export async function run(ctx: ProbeContext): Promise<ProbeResult> {
  const s = await ctx.trading();
  const { signer } = s.account;
  const clock = ctx.services.clock;
  const { market, value } = await findMarket(
    ctx,
    "a book whose asks stay above $0.05 and a known minimum size",
    async (m) => {
      if (m.mos === null && m.gammaMinSize === null) return null;
      const high = ceilTick(FIVE_CENTS, m.tick);
      for (const token of m.tokens) {
        const book = await ctx.services.clob.book(token);
        if (rests(book, high)) return { token, low: ceilTick(CENT, m.tick), high };
      }
      return null;
    },
  );
  const min = minShares(market);
  const below = min - CENT;
  if (below <= 0n)
    throw new ProbeAbort("BLOCKED", "precondition", `Minimum size ${usd(min)} is too small to test below it`);
  budgetCheck(ctx, market, value.high, min);

  const plan: { label: string; price: bigint; size: bigint }[] = [
    { label: "below@high", price: value.high, size: below },
    { label: "at@high", price: value.high, size: min },
    { label: "at@low", price: value.low, size: min },
    { label: "below@low", price: value.low, size: below },
  ];
  ctx.rec.note(
    "plan",
    plan.map((p) => ({
      label: p.label,
      price: usd(p.price),
      shares: usd(p.size),
      notional: usd((p.price * p.size) / 1_000_000n),
    })),
  );
  const attempts: Attempt[] = [];
  for (const p of plan) {
    const order = await limitOrder(signer, clock, market, value.token, {
      side: "BUY",
      price: p.price,
      size: p.size,
      postOnly: true,
    });
    attempts.push(await tryOrder(ctx, s, p.label, order));
  }
  ctx.rec.note(
    "attempts",
    attempts.map(({ label, ok, status, errorMsg, errorReason, cancelled }) => ({
      label,
      ok,
      status,
      errorMsg,
      errorReason,
      cancelled,
    })),
  );

  const by = Object.fromEntries(attempts.map((a) => [a.label, a]));
  const sizeRejected = (a: Attempt | undefined) =>
    !!a && !a.ok && (a.errorReason === "min_size" || /min|size/i.test(a.errorMsg));
  const accepted = (a: Attempt | undefined) => !!a && a.ok;
  const units = {
    mos: usd(market.mos),
    gammaOrderMinSize: usd(market.gammaMinSize),
    sameValue: market.mos !== null && market.gammaMinSize !== null ? market.mos === market.gammaMinSize : null,
  };
  ctx.rec.note("minimum", units);
  if (
    accepted(by["at@high"]) &&
    accepted(by["at@low"]) &&
    sizeRejected(by["below@high"]) &&
    sizeRejected(by["below@low"])
  ) {
    ctx.rec.note("unit", "shares");
    return ctx.rec.finish(
      "PASS",
      `Minimum size is in SHARES: ${usd(min)} shares rest at $${usd(value.high)} and $${usd(value.low)}; ${usd(below)} shares are rejected ("${by["below@high"]!.errorMsg}")`,
    );
  }
  if (sizeRejected(by["at@high"]) && sizeRejected(by["at@low"])) {
    ctx.rec.note("unit", "usd");
    return ctx.rec.finish(
      "FINDING",
      `Minimum size is NOT shares: ${usd(min)} shares (notional ≤ $${usd((value.high * min) / 1_000_000n)}) are rejected ("${by["at@high"]!.errorMsg}"); read mos as USD notional`,
    );
  }
  ctx.rec.note("unit", "unclear");
  return ctx.rec.finish(
    "FINDING",
    `Mixed answers, see attempts: ${attempts.map((a) => `${a.label}=${a.ok ? "ok" : a.errorMsg || "error"}`).join("; ")}`,
  );
}

function budgetCheck(ctx: ProbeContext, m: ProbeMarket, price: bigint, size: bigint): void {
  const worst = limitWorst(m, "BUY", price, size, true);
  if (worst > ctx.options.maxRiskMicros)
    throw new ProbeAbort(
      "BLOCKED",
      "budget",
      `One order at $${usd(price)} × ${usd(size)} needs $${usd(worst)} > risk limit`,
    );
}
