import { sleep } from "../common/sleep.js";
import type { L2Signer } from "../venues/polymarket/auth.js";
import type { VenueOrder } from "../venues/types.js";
import type { ProbeContext } from "./context.js";
import { ProbeAbort } from "./guard.js";
import { farBuyPrice, findMarket, limitOrder, limitWorst, minShares, rests, tryOrder } from "./markets.js";
import { errorText, usd, type ProbeResult } from "./result.js";

/**
 * P2 heartbeat scope: does a missed heartbeat cancel the orders of that API key only, or of the
 * whole wallet? Key A (nonce 0) heartbeats while one far post-only BUY is placed with A and one with key B
 * (nonce 1, never heartbeats); then A goes silent for `p2WaitMs` (> the ~10 s window) and both orders are
 * read back. Also records whether `GET /data/orders` of one key lists the other key's order.
 * Money at risk: two resting BUYs of `mos` shares at the lowest tick (≈ 2 × min × $0.01), cancelled at the end.
 * After the switch fired, one more far BUY with key A (still no heartbeat) shows whether it stays armed.
 * Run it last: the dead-man switch may stay armed for key A afterwards.
 */

interface Beat {
  at: string;
  accepted: boolean;
  error?: string;
}

/** Heartbeats `auth` every `everyMs` until `signal` aborts; retries once with the id a 400 carries. */
async function heartbeatLoop(
  ctx: ProbeContext,
  auth: L2Signer,
  everyMs: number,
  signal: AbortSignal,
  beats: Beat[],
): Promise<void> {
  const clob = ctx.services.clob;
  let id = "";
  while (!signal.aborted) {
    try {
      let r = await clob.heartbeat(auth, id);
      if (!r.accepted) {
        beats.push({ at: new Date().toISOString(), accepted: false });
        r = await clob.heartbeat(auth, r.heartbeatId);
      }
      id = r.heartbeatId;
      beats.push({ at: new Date().toISOString(), accepted: r.accepted });
    } catch (err) {
      beats.push({ at: new Date().toISOString(), accepted: false, error: errorText(err) });
    }
    try {
      await sleep(everyMs, signal);
    } catch {
      return;
    }
  }
}

const state = (o: VenueOrder | null) =>
  o ? { status: o.status, rawStatus: o.rawStatus, sizeMatched: usd(o.sizeMatched) } : null;
const isCancelled = (o: VenueOrder | null) => o?.status === "cancelled";
const isLive = (o: VenueOrder | null) => o?.status === "live";

export async function run(ctx: ProbeContext): Promise<ProbeResult> {
  const s = await ctx.trading();
  const { signer, clob, auth: keyA } = s.account;
  const clock = ctx.services.clock;
  const keyB = await ctx.services.clobKey(1);
  ctx.rec.note("keys", { distinct: keyA.toJSON().apiKey !== keyB.toJSON().apiKey });
  await s.guard.assertNoForeignOrders(keyB);

  const { market, value: token } = await findMarket(ctx, "a book where a BUY at the lowest tick rests", async (m) => {
    for (const t of m.tokens) if (rests(await clob.book(t), farBuyPrice(m))) return t;
    return null;
  });
  const min = minShares(market);
  const price = farBuyPrice(market);
  const worst = limitWorst(market, "BUY", price, min, true) * 3n;
  if (worst > ctx.options.maxRiskMicros)
    throw new ProbeAbort("BLOCKED", "budget", `Three far BUYs need $${usd(worst)} > risk limit`);

  const beats: Beat[] = [];
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  const loop = heartbeatLoop(ctx, keyA, ctx.options.p2HeartbeatMs, stop.signal, beats);
  let lastBeatMs: number;
  let hashA: string;
  let hashB: string;
  try {
    // Wait for the first accepted beat: until then the switch is not armed.
    for (let i = 0; i < 50 && !beats.some((b) => b.accepted) && !ctx.signal.aborted; i++) await sleep(100, ctx.signal);
    if (!beats.some((b) => b.accepted)) {
      ctx.rec.note("heartbeats", beats);
      throw new ProbeAbort(
        "FAIL",
        "precondition",
        `Heartbeat of key A not accepted: ${beats.at(-1)?.error ?? "no answer"}`,
      );
    }
    const oa = await limitOrder(signer, clock, market, token, { side: "BUY", price, size: min, postOnly: true });
    const a = await tryOrder(ctx, s, "order-key-a", oa, { keep: true });
    const ob = await limitOrder(signer, clock, market, token, { side: "BUY", price, size: min, postOnly: true });
    const b = await tryOrder(ctx, s, "order-key-b", ob, { keep: true, via: { auth: keyB } });
    if (!a.ok || !b.ok)
      throw new ProbeAbort(
        "FAIL",
        "precondition",
        `Orders not placed: A ${a.errorMsg || a.status}, B ${b.errorMsg || b.status}`,
      );
    hashA = oa.orderHash.toLowerCase();
    hashB = ob.orderHash.toLowerCase();

    // /data/orders scope: which key lists which order.
    const seenBy = async (k: L2Signer) =>
      new Set((await clob.openOrders(k, { market: market.conditionId })).map((o) => o.id.toLowerCase()));
    const byA = await seenBy(keyA);
    const byB = await seenBy(keyB);
    const listing = {
      aListsA: byA.has(hashA),
      aListsB: byA.has(hashB),
      bListsA: byB.has(hashA),
      bListsB: byB.has(hashB),
    };
    ctx.rec.note("openOrdersScope", {
      ...listing,
      scope: byA.has(hashB) && byB.has(hashA) ? "wallet" : !byA.has(hashB) && !byB.has(hashA) ? "apiKey" : "mixed",
    });
  } finally {
    stop.abort();
    await loop;
    ctx.signal.removeEventListener("abort", onAbort);
    lastBeatMs = Date.now();
    ctx.rec.note("heartbeats", {
      count: beats.length,
      accepted: beats.filter((b) => b.accepted).length,
      last: beats.at(-1) ?? null,
      errors: beats.filter((b) => b.error).slice(0, 3),
    });
  }

  /** After the switch fired: does a new key-A order without heartbeats get cancelled too? `known: false` = no answer. */
  const afterFire = async (): Promise<{ text: string; known: boolean }> => {
    const oc = await limitOrder(signer, clock, market, token, { side: "BUY", price, size: min, postOnly: true });
    const c = await tryOrder(ctx, s, "order-key-a-after-fire", oc, { keep: true });
    if (!c.ok) {
      ctx.rec.note("afterFire", { placed: false, errorMsg: c.errorMsg });
      return { text: `a key-A order after the switch fired was refused ("${c.errorMsg}")`, known: false };
    }
    await sleep(ctx.options.p2WaitMs, ctx.signal);
    const st = await clob.order(keyA, oc.orderHash);
    if (st === null) {
      ctx.rec.note("afterFire", { placed: true, waitedMs: ctx.options.p2WaitMs, order: null, staysArmed: null });
      return {
        text: "the key-A order placed after the switch fired is missing from the CLOB: re-arming unknown",
        known: false,
      };
    }
    const armed = isCancelled(st);
    ctx.rec.note("afterFire", { placed: true, waitedMs: ctx.options.p2WaitMs, order: state(st), staysArmed: armed });
    const text = armed
      ? `the switch STAYS ARMED: a new key-A order was cancelled ${(ctx.options.p2WaitMs / 1000).toFixed(0)} s later without heartbeats`
      : `the switch is ONE-SHOT: a new key-A order stayed ${st.status} ${(ctx.options.p2WaitMs / 1000).toFixed(0)} s without heartbeats`;
    return { text, known: true };
  };

  // Silence: the venue should fire the dead-man switch for key A.
  await sleep(ctx.options.p2WaitMs, ctx.signal);
  if (ctx.signal.aborted)
    throw new ProbeAbort(
      "FAIL",
      "precondition",
      "Interrupted before the silence window ended: no conclusion (cleanup cancels both orders)",
    );
  const silentMs = Date.now() - lastBeatMs;
  const [stA, stB] = [await clob.order(keyA, hashA), await clob.order(keyB, hashB)];
  ctx.rec.note("afterSilence", { silentMs, orderA: state(stA), orderB: state(stB) });

  if (isCancelled(stA) && isLive(stB)) {
    ctx.rec.note("scope", "apiKey");
    const after = await afterFire();
    return ctx.rec.finish(
      after.known ? "PASS" : "FINDING",
      `Heartbeat is PER API KEY: after ${(silentMs / 1000).toFixed(0)} s of silence key A's order was cancelled, key B's stayed live; ${after.text}`,
    );
  }
  if (isCancelled(stA) && isCancelled(stB)) {
    ctx.rec.note("scope", "wallet");
    const after = await afterFire();
    return ctx.rec.finish(
      "FINDING",
      `Heartbeat is PER WALLET: a missed heartbeat of key A also cancelled key B's order — one heartbeat loop must cover every key of the wallet; ${after.text}`,
    );
  }
  if (isLive(stA)) {
    ctx.rec.note("scope", "inconclusive");
    return ctx.rec.finish(
      "FINDING",
      `Key A's order still live after ${(silentMs / 1000).toFixed(0)} s without heartbeats: the dead-man switch did not fire (window longer than p2WaitMs, or not armed)`,
    );
  }
  ctx.rec.note("scope", "unclear");
  return ctx.rec.finish("FINDING", `Unexpected states: A ${stA?.status ?? "missing"}, B ${stB?.status ?? "missing"}`);
}
