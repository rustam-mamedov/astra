import type { L2Signer } from "../venues/polymarket/auth.js";
import type { ClobClient } from "../venues/polymarket/clob.js";
import type { ProbeContext } from "./context.js";
import { errorText, usd, type ProbeResult } from "./result.js";
import { SMOKE_KEY_NONCE } from "./smoke-live.js";

/**
 * Close-out reconciliation, run after live trading: read-only. Lists the open orders of both CLOB keys (the probe key and
 * the Astra key the bots trade with), CLOB cash against pUSD on chain, and the Data API positions of the wallet.
 * Places and cancels nothing; money at risk: none. PASS needs no open order on either key and the two cash figures
 * equal; the positions are reported for the reconciliation against the bots' books. Also checks on the wallet's own
 * trades that `/data/trades?after=T` filters by match time (the bot reconciler relies on that window).
 */

const KEYS = [
  { name: "probe", nonce: 0 },
  { name: "astra", nonce: SMOKE_KEY_NONCE },
] as const;

/** Below this cash the probes refuse to trade. */
const CASH_FLOOR = 5_000_000n;

export async function run(ctx: ProbeContext): Promise<ProbeResult> {
  const problems: string[] = [];
  const open: Record<string, number> = {};
  for (const k of KEYS) {
    const { clob, auth } = await ctx.services.account(k.nonce);
    const orders = await clob.openOrders(auth);
    open[k.name] = orders.length;
    ctx.rec.note(
      `openOrders.${k.name}`,
      orders.map((o) => ({
        id: o.id,
        market: o.market,
        side: o.side,
        price: usd(o.price),
        size: usd(o.originalSize),
        matched: usd(o.sizeMatched),
      })),
    );
    if (orders.length) problems.push(`${orders.length} open order(s) on the ${k.name} key`);
  }

  const { wallet, clob, auth } = await ctx.services.account(SMOKE_KEY_NONCE);
  try {
    await clob.updateBalanceAllowance(auth, "COLLATERAL");
  } catch (err) {
    ctx.log(`balance update failed: ${errorText(err)}`);
  }
  const [venue, chain] = await Promise.all([
    clob.balanceAllowance(auth, "COLLATERAL").then((b) => b.balance),
    ctx.services.onchain().pusdBalance(wallet.wallet),
  ]);
  ctx.rec.note("cash", {
    clob: usd(venue),
    chain: usd(chain),
    equal: venue === chain,
    aboveFloor: venue >= CASH_FLOOR,
  });
  if (venue !== chain) problems.push(`CLOB cash $${usd(venue)} ≠ pUSD on chain $${usd(chain)}`);
  if (venue < CASH_FLOOR) problems.push(`cash $${usd(venue)} is below the $5 floor`);

  const positions = await ctx.services.data().positions(wallet.wallet);
  const held = positions.filter((p) => p.size > 0n);
  ctx.rec.note(
    "positions",
    held.map((p) => ({
      assetId: p.assetId,
      conditionId: p.conditionId,
      slug: p.slug,
      outcome: p.outcome,
      size: usd(p.size),
      avgPrice: usd(p.avgPrice),
      curPrice: usd(p.curPrice),
      value: usd(p.currentValue),
      redeemable: p.redeemable,
    })),
  );
  const value = held.reduce((s, p) => s + p.currentValue, 0n);

  const after = await checkAfter(ctx, clob, auth);
  if (after.ok === false) problems.push(after.text);

  const summary = `${after.text}; open orders: probe ${open.probe}, astra ${open.astra}; cash CLOB $${usd(venue)}, chain $${usd(chain)}; ${held.length} position(s) worth $${usd(value)}`;
  return ctx.rec.finish(
    problems.length ? "FINDING" : "PASS",
    problems.length ? `${problems.join("; ")} — ${summary}` : summary,
  );
}

/** `after` = the match time (s) of the middle trade: every trade returned must be matched at or after it, and none of those be missing. */
async function checkAfter(
  ctx: ProbeContext,
  clob: ClobClient,
  auth: L2Signer,
): Promise<{ ok: boolean | null; text: string }> {
  const all = await clob.trades(auth);
  const secs = [...new Set(all.map((t) => Math.floor(t.matchTime / 1000)))].sort((a, b) => a - b);
  if (secs.length < 2) {
    ctx.rec.note("tradesAfter", { trades: all.length, checked: false });
    return { ok: null, text: `/data/trades?after not checked (${all.length} trade(s))` };
  }
  const t = secs[Math.floor(secs.length / 2)]!;
  const got = await clob.trades(auth, { after: t });
  const early = got.filter((x) => Math.floor(x.matchTime / 1000) < t).length;
  const atOrAfter = all.filter((x) => Math.floor(x.matchTime / 1000) >= t).length;
  const strictly = all.filter((x) => Math.floor(x.matchTime / 1000) > t).length;
  const ok = early === 0 && got.length >= strictly && got.length <= atOrAfter;
  const bound = got.length === atOrAfter ? "inclusive" : got.length === strictly ? "exclusive" : "neither";
  ctx.rec.note("tradesAfter", {
    trades: all.length,
    after: t,
    returned: got.length,
    before: early,
    atOrAfter,
    strictlyAfter: strictly,
    bound,
  });
  return {
    ok,
    text: ok
      ? `/data/trades?after filters by match time (${bound}, ${got.length} of ${all.length})`
      : `/data/trades?after=${t} does not filter by match time: ${got.length} returned, ${early} earlier, expected ${strictly}–${atOrAfter}`,
  };
}
