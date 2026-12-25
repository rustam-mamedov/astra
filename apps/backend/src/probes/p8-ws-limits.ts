import type { ProbeContext } from "./context.js";
import { ProbeAbort } from "./guard.js";
import { errorText, type ProbeResult } from "./result.js";
import { addAssetsMsg, openMarketWs, subscribeMsg } from "./ws-client.js";

/**
 * P8 WS limits (basis of `WS_MAX_ASSETS_PER_CONN`): how many assets one market-channel connection carries.
 * (1) per message: a fresh connection per size in `p8Sizes`, one initial subscription, count the distinct
 *     assets that get a `book` snapshot within `p8WaitMs`; stop at the first size that degrades (closed,
 *     error text, or < 90 % coverage);
 * (2) per connection: one connection, incremental `operation: subscribe` batches of 100 up to the largest size.
 * Public channel, no auth; money at risk: none.
 */

const COVERAGE_OK = 0.9;
const BATCH = 100;

interface Step {
  assets: number;
  books: number;
  coverage: number;
  openMs: number | null;
  firstMessageMs: number | null;
  close: { code: number; reason: string } | null;
  errors: string[];
  texts: string[];
  ok: boolean;
  /** Per message: size of the subscribe frame (bytes) and fresh connections tried (a miss is retried once). */
  bytes?: number;
  attempts?: number;
}

async function tokens(ctx: ProbeContext, want: number): Promise<string[]> {
  const out: string[] = [];
  const it = ctx.services.gamma.marketsKeyset({ closed: false, active: true }, { max: want * 2, signal: ctx.signal });
  for await (const m of it) {
    if (!m.acceptingOrders || m.closed) continue;
    for (const t of m.tokens) out.push(t.tokenId);
    if (out.length >= want) break;
  }
  return [...new Set(out)].slice(0, want);
}

const step = (assets: number, ws: Awaited<ReturnType<typeof openMarketWs>>): Step => {
  const coverage = assets ? ws.books.size / assets : 0;
  return {
    assets,
    books: ws.books.size,
    coverage: Number(coverage.toFixed(3)),
    openMs: ws.openMs === null ? null : Number(ws.openMs.toFixed(1)),
    firstMessageMs: ws.firstMessageMs === null ? null : Number(ws.firstMessageMs.toFixed(1)),
    close: ws.close,
    errors: ws.errors,
    texts: ws.texts,
    ok: ws.close === null && ws.errors.length === 0 && coverage >= COVERAGE_OK,
  };
};

export async function run(ctx: ProbeContext): Promise<ProbeResult> {
  const sizes = [...ctx.options.p8Sizes].sort((a, b) => a - b);
  const max = sizes.at(-1) ?? 0;
  let all: string[];
  try {
    all = await tokens(ctx, max);
  } catch (err) {
    throw new ProbeAbort("BLOCKED", "no_market", `Gamma token list failed: ${errorText(err)}`);
  }
  ctx.rec.note("tokensAvailable", all.length);
  if (all.length === 0) throw new ProbeAbort("BLOCKED", "no_market", "No active tokens on Gamma");
  const wait = ctx.options.p8WaitMs;

  // (1) per message.
  const perMessage: Step[] = [];
  for (const n of sizes) {
    if (ctx.signal.aborted || n > all.length) break;
    const assets = all.slice(0, n);
    const bytes = Buffer.byteLength(JSON.stringify(subscribeMsg(assets)));
    let st: Step | null = null;
    // A single silent connection happens (100 assets once got nothing, then 500 were fine): retry once.
    for (let attempt = 1; attempt <= 2 && !ctx.signal.aborted; attempt++) {
      const ws = await openMarketWs(ctx.services.endpoints.ws);
      try {
        ws.send(subscribeMsg(assets));
        await ws.until(() => ws.books.size >= n, wait, ctx.signal);
      } finally {
        ws.terminate();
      }
      st = { ...step(n, ws), bytes, attempts: attempt };
      ctx.log(
        `P8 per-message ${n} (${bytes} B, try ${attempt}): ${st.books} books${st.close ? `, closed ${st.close.code}` : ""}`,
      );
      if (st.ok) break;
    }
    if (!st) break;
    perMessage.push(st);
    if (!st.ok) break;
  }
  ctx.rec.note("perMessage", perMessage);

  // (2) per connection, incremental.
  const perConnection: Step[] = [];
  const ws = await openMarketWs(ctx.services.endpoints.ws);
  try {
    let subscribed = 0;
    while (subscribed < Math.min(max, all.length) && !ctx.signal.aborted && !ws.close) {
      const batch = all.slice(subscribed, subscribed + BATCH);
      ws.send(subscribed === 0 ? subscribeMsg(batch) : addAssetsMsg(batch));
      subscribed += batch.length;
      const target = subscribed;
      await ws.until(() => ws.books.size >= target, wait, ctx.signal);
      const st = step(subscribed, ws);
      if (subscribed % 500 === 0 || !st.ok || subscribed >= Math.min(max, all.length)) perConnection.push(st);
      if (!st.ok) break;
    }
  } finally {
    ws.terminate();
  }
  ctx.rec.note("perConnection", perConnection);

  const lastOk = (xs: Step[]) => xs.filter((x) => x.ok).at(-1)?.assets ?? 0;
  const firstBad = (xs: Step[]) => xs.find((x) => !x.ok) ?? null;
  const pmOk = lastOk(perMessage);
  const pcOk = lastOk(perConnection);
  const pmBad = firstBad(perMessage);
  const pcBad = firstBad(perConnection);
  ctx.rec.note("limits", {
    perMessageOk: pmOk,
    perMessageFirstBad: pmBad?.assets ?? null,
    perConnectionOk: pcOk,
    perConnectionFirstBad: pcBad?.assets ?? null,
  });
  const describe = (b: Step | null) =>
    b
      ? ` (degraded at ${b.assets}${b.bytes ? ` / ${b.bytes} B` : ""}: ${b.close ? `close ${b.close.code} ${b.close.reason}` : (b.texts[0] ?? `${b.books} books`)})`
      : " (no limit hit)";
  const conclusion = `One subscribe message: ${pmOk} assets fine${describe(pmBad)}; one connection, incremental: ${pcOk} assets fine${describe(pcBad)}`;
  if (pmOk === 0 && pcOk === 0) return ctx.rec.finish("FAIL", conclusion);
  return ctx.rec.finish(pmBad || pcBad ? "FINDING" : "PASS", conclusion);
}
