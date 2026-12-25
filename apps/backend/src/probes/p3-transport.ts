import type { ProbeContext } from "./context.js";
import { ProbeAbort } from "./guard.js";
import { farBuyPrice, findMarket, limitOrder, limitWorst, minShares, rests } from "./markets.js";
import { errorText, stats, usd, type LatencyStats, type ProbeResult } from "./result.js";

/**
 * P3 transport: HTTP/1.1 keep-alive vs HTTP/2 for `POST /order` and `DELETE /orders`. Per mode a fresh
 * one-connection pool: the first POST measures the cold path (TLS + request), then the pool is warmed and
 * `p3Samples` × (POST far post-only BUY → DELETE it by id) are timed; `GET /time` gives the network floor.
 * Orders are signed before the timer starts. Money at risk: one resting BUY of `mos` shares at the lowest
 * tick at a time (≈ min × $0.01), cancelled at once.
 */

interface ModeResult {
  mode: "h1" | "h2";
  coldPostMs: number | null;
  post: LatencyStats;
  cancel: LatencyStats;
  time: LatencyStats;
  errors: string[];
}

export async function run(ctx: ProbeContext): Promise<ProbeResult> {
  const s = await ctx.trading();
  const { signer, clob } = s.account;
  const clock = ctx.services.clock;
  const { market, value: token } = await findMarket(ctx, "a book where a BUY at the lowest tick rests", async (m) => {
    for (const t of m.tokens) if (rests(await clob.book(t), farBuyPrice(m))) return t;
    return null;
  });
  const min = minShares(market);
  const price = farBuyPrice(market);
  const worst = limitWorst(market, "BUY", price, min, true);
  // Cancelled orders count until reconciled: keep a batch of 5 within the budget.
  if (worst * 5n > ctx.options.maxRiskMicros)
    throw new ProbeAbort("BLOCKED", "budget", `Five far BUYs need $${usd(worst * 5n)} > risk limit`);
  ctx.rec.note("order", { price: usd(price), shares: usd(min), worst: usd(worst) });

  const modes: ModeResult[] = [];
  for (const mode of ["h1", "h2"] as const) {
    if (ctx.signal.aborted) break;
    const { clob: c, transport } = ctx.services.newClob({ allowH2: mode === "h2", connections: 1 });
    const post: number[] = [];
    const cancel: number[] = [];
    const time: number[] = [];
    const errors: string[] = [];
    let coldPostMs: number | null = null;
    for (let i = 0; i <= ctx.options.p3Samples && !ctx.signal.aborted; i++) {
      const o = await limitOrder(signer, clock, market, token, { side: "BUY", price, size: min, postOnly: true });
      const t0 = performance.now();
      let placed = false;
      try {
        const [r] = await s.guard.submit([o], { clob: c });
        placed = !!r?.ok && r.status !== "matched";
        if (!r?.ok) errors.push(`post: ${r?.errorMsg}`);
      } catch (err) {
        errors.push(`post: ${errorText(err)}`);
      }
      const t1 = performance.now();
      if (i === 0) coldPostMs = t1 - t0;
      else post.push(t1 - t0);
      if (placed) {
        const t2 = performance.now();
        try {
          await s.guard.cancel([o.orderHash], { clob: c });
          if (i > 0) cancel.push(performance.now() - t2);
        } catch (err) {
          errors.push(`cancel: ${errorText(err)}`);
        }
      }
      if (i === 0) await transport.warmup("/time", 1);
      if (i % 5 === 4) await s.guard.reconcile();
    }
    for (let i = 0; i < ctx.options.p3Samples && !ctx.signal.aborted; i++) {
      try {
        time.push((await transport.get("/time")).durationMs);
      } catch (err) {
        errors.push(`time: ${errorText(err)}`);
      }
    }
    await s.guard.reconcile();
    const r: ModeResult = {
      mode,
      coldPostMs: coldPostMs === null ? null : Number(coldPostMs.toFixed(2)),
      post: stats(post),
      cancel: stats(cancel),
      time: stats(time),
      errors: errors.slice(0, 10),
    };
    modes.push(r);
    ctx.rec.note(mode, r);
  }

  const [h1, h2] = modes;
  if (!h1 || !h2) return ctx.rec.finish("FAIL", "Interrupted before both modes ran");
  const failed = modes.some((m) => m.post.n === 0);
  const table = [
    "| mode | cold POST | POST p50 / p99 | DELETE p50 / p99 | GET /time p50 |",
    "|---|---|---|---|---|",
    ...modes.map(
      (m) =>
        `| ${m.mode} | ${m.coldPostMs ?? "-"} | ${m.post.p50 ?? "-"} / ${m.post.p99 ?? "-"} | ${m.cancel.p50 ?? "-"} / ${m.cancel.p99 ?? "-"} | ${m.time.p50 ?? "-"} |`,
    ),
  ].join("\n");
  ctx.rec.note("table", table);
  if (failed) return ctx.rec.finish("FINDING", `Some mode placed no order (see errors)\n${table}`);
  const faster = (h2.post.p50 ?? Infinity) < (h1.post.p50 ?? Infinity) ? "h2" : "h1";
  ctx.rec.note("faster", faster);
  return ctx.rec.finish(
    "PASS",
    `POST p50 h1 ${h1.post.p50} ms vs h2 ${h2.post.p50} ms (${faster} faster); DELETE p50 h1 ${h1.cancel.p50} vs h2 ${h2.cancel.p50}\n${table}`,
  );
}
