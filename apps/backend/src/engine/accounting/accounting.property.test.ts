/**
 * Random walks over the whole accounting surface (fills, reversals, merges, resolution, redeem, ledger, marks),
 * asserting after every step: `total_pnl == realized + unrealized` exactly, the conservation law, and that the
 * counters mirror the positions.
 */
import { ONE } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { emptyAccounting, type BotAccounting, type PositionState } from "../model.js";
import {
  PAYOUT_CANCELED,
  PAYOUT_LOSE,
  PAYOUT_WIN,
  bookFill,
  mergePosition,
  openPosition,
  redeemPosition,
  resolvePosition,
  reverseFill,
  type BookedFill,
} from "./book.js";
import { computeFill, type FeeContext } from "./fills.js";
import { applyLedger } from "./ledger.js";
import { checkInvariant, computeLiveMetrics, updateDrawdown } from "./metrics.js";

const fees: FeeContext = {
  feesEnabled: true,
  feeSchedule: { rate: 70_000n, exponent: 1, takerOnly: true, rebateRate: 0n },
};
const TOKENS = ["t0", "t1", "t2"];

function prng(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    // mulberry32
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { int, big: (n: number) => BigInt(int(n)), pick: <T>(xs: readonly T[]) => xs[int(xs.length)]! };
}

interface World {
  acct: BotAccounting;
  /** Every position ever opened (empty ones are dropped, as the engine does). */
  all: PositionState[];
  live: BookedFill[];
  marks: Map<string, bigint>;
  seq: number;
  /** Whole-share sizes: positions land on exactly 0 shares far more often (reversal write-offs). */
  coarse: boolean;
  /** How often each interesting path ran (the walks must reach them). */
  hits: Record<
    "reopened" | "merged" | "shortfall" | "covered" | "writeOff" | "closedByReversal" | "resolved" | "redeemed",
    number
  >;
}

const noHits = (): World["hits"] => ({
  reopened: 0,
  merged: 0,
  shortfall: 0,
  covered: 0,
  writeOff: 0,
  closedByReversal: 0,
  resolved: 0,
  redeemed: 0,
});

function openOf(w: World, token: string): PositionState[] {
  return w.all.filter((p) => p.status === "open" && p.tokenId === token);
}

function check(w: World): void {
  const m = computeLiveMetrics(w.acct, w.all, (t) => w.marks.get(t) ?? null);
  expect(checkInvariant(w.acct, m)).toBeNull();
  const openCost = w.all.filter((p) => p.status === "open").reduce((s, p) => s + p.costBasis, 0n);
  expect(w.acct.cash + openCost + w.acct.pendingRedemption).toBe(w.acct.capital + w.acct.realizedPnl);
  const done = w.all.filter((p) => p.status !== "open");
  expect(w.acct.closedPositionsCount).toBe(done.length);
  expect(w.acct.winsCount).toBe(done.filter((p) => p.realizedPnl > 0n).length);
  expect(w.acct.sumClosedPnl).toBe(done.reduce((s, p) => s + p.realizedPnl, 0n));
  expect(w.acct.realizedPnl).toBe(w.all.reduce((s, p) => s + p.realizedPnl, 0n));
  expect(w.acct.tradesCount).toBe(w.live.length);
  expect(w.acct.feesPaid).toBe(w.live.reduce((s, f) => s + f.fee, 0n));
  expect(w.acct.pendingRedemption).toBe(
    w.all.filter((p) => p.redeemStatus === "pending").reduce((s, p) => s + (p.payout ?? 0n), 0n),
  );
  for (const t of TOKENS) expect(openOf(w, t).length).toBeLessThanOrEqual(1);
  // Nothing can sell or resolve 0 shares, so money left in such a position would never be realized.
  for (const p of w.all) if (p.status === "open" && p.shares === 0n) expect(p.costBasis).toBe(0n);
  updateDrawdown(w.acct, m.equity);
  expect(w.acct.maxDdUsd).toBeGreaterThanOrEqual(0n);
}

/** An empty position is dropped once no unsettled fill of it remains (a later reversal would need it). */
function dropEmpty(w: World, pos: PositionState): void {
  const empty = pos.status === "open" && pos.shares === 0n && pos.costBasis === 0n && pos.realizedPnl === 0n;
  if (empty && !w.live.some((f) => f.positionId === pos.id)) {
    w.all = w.all.filter((p) => p !== pos);
  }
}

function step(w: World, r: ReturnType<typeof prng>, op = r.int(100)): void {
  const ts = w.seq++;
  if (op < 5) {
    applyLedger(w.acct, "top_up", 1n + r.big(20_000_000));
  } else if (op < 10) {
    const amount = 1n + r.big(20_000_000);
    if (amount <= w.acct.cash) applyLedger(w.acct, "withdraw", amount);
  } else if (op < 40) {
    // BUY via a real trade message: our taker order against 1–3 makers (some on the complementary token), or our
    // maker order (its own leg, no fee).
    const token = r.pick(TOKENS);
    const legs = Array.from({ length: 1 + r.int(3) }, () => ({
      assetId: r.int(2) === 0 ? token : `${token}-complement`,
      matchedAmount: w.coarse ? (1n + r.big(3)) * ONE : 1n + r.big(30_000_000),
      priceRaw: `0.${String(1 + r.int(999_999_999)).padStart(9 + r.int(4), "0")}`,
    }));
    const fill =
      r.int(3) === 0
        ? computeFill({ role: "maker", side: "BUY", tokenId: token, legs: [{ ...legs[0]!, assetId: token }] }, fees)
        : computeFill({ role: "taker", side: "BUY", tokenId: token, legs }, fees);
    if (fill.amount + fill.fee > w.acct.cash) return;
    let pos = openOf(w, token)[0];
    if (!pos) {
      const init = { id: `p${ts}`, botId: "b", accountId: "a", marketId: token, tokenId: token, outcome: "Yes" };
      pos = openPosition(init, ts);
      w.all.push(pos);
    }
    const short = pos.shares < 0n;
    w.live.push(bookFill(w.acct, pos, fill, ts).booked);
    if (short && pos.shares === 0n) w.hits.covered++;
  } else if (op < 65) {
    const pos = r.pick(w.all.length > 0 ? w.all : [undefined]);
    if (!pos || pos.status !== "open" || pos.shares <= 0n) return;
    const shares =
      r.int(4) === 0 || (w.coarse && pos.shares <= ONE)
        ? pos.shares
        : w.coarse
          ? (1n + r.big(Number(pos.shares / ONE))) * ONE
          : 1n + r.big(Number(pos.shares));
    if (shares > pos.shares) return;
    const priceRaw = `0.${String(1 + r.int(999_999)).padStart(6, "0")}`;
    const legs = [{ assetId: pos.tokenId, matchedAmount: shares, priceRaw }];
    const f = computeFill({ role: "taker", side: "SELL", tokenId: pos.tokenId, legs }, fees);
    w.live.push(bookFill(w.acct, pos, f, ts).booked);
  } else if (op < 80) {
    // Settlement FAILED of a random live fill.
    if (w.live.length === 0) return;
    const i = r.int(w.live.length);
    const booked = w.live[i]!;
    const pos = w.all.find((p) => p.id === booked.positionId);
    if (!pos || pos.status === "resolved") return;
    const eff = reverseFill(w.acct, pos, booked, ts);
    w.live.splice(i, 1);
    if (eff.reopened) w.hits.reopened++;
    if (eff.shortfall) w.hits.shortfall++;
    if (eff.writeOff !== 0n) w.hits.writeOff++;
    if (eff.closed) w.hits.closedByReversal++;
    if (eff.reopened) {
      const other = openOf(w, pos.tokenId).find((p) => p !== pos);
      if (other) {
        w.hits.merged++;
        mergePosition(w.acct, other, pos, ts);
        // Later reversals of the merged fills land on the surviving position.
        for (const f of w.live) if (f.positionId === pos.id) f.positionId = other.id;
        dropEmpty(w, other);
      }
    }
    dropEmpty(w, pos);
  } else if (op < 88) {
    const pos = w.all.find((p) => p.status === "open" && p.shares > 0n);
    if (!pos) return;
    resolvePosition(w.acct, pos, r.pick([PAYOUT_WIN, PAYOUT_LOSE, PAYOUT_CANCELED]), ts);
    w.hits.resolved++;
  } else if (op < 94) {
    const pos = w.all.find((p) => p.redeemStatus === "pending");
    if (!pos) return;
    redeemPosition(w.acct, pos);
    w.hits.redeemed++;
  } else {
    w.marks.set(r.pick(TOKENS), r.int(5) === 0 ? ONE : r.big(1_000_001));
  }
}

describe("accounting — random walks", () => {
  it("invariant, conservation and counters hold after every step", () => {
    const hits = noHits();
    for (let seed = 1; seed <= 60; seed++) {
      const r = prng(seed);
      const acct = emptyAccounting();
      applyLedger(acct, "initial", 50_000_000n + r.big(200_000_000));
      const w: World = { acct, all: [], live: [], marks: new Map(), seq: 1, coarse: seed % 2 === 0, hits };
      for (let i = 0; i < 400; i++) {
        step(w, r);
        check(w);
      }
    }
    for (const [path, n] of Object.entries(hits)) expect(n, path).toBeGreaterThan(0);
  });

  it("reversing every fill in a random order leaves only the ledger money", () => {
    for (let seed = 100; seed <= 130; seed++) {
      const r = prng(seed);
      const acct = emptyAccounting();
      applyLedger(acct, "initial", 100_000_000n);
      const w: World = { acct, all: [], live: [], marks: new Map(), seq: 1, coarse: seed % 2 === 0, hits: noHits() };
      // Fills only (no resolution): then undo all of them in a random order.
      for (let i = 0; i < 200; i++) {
        step(w, r, 5 + r.int(60)); // withdraw, BUY or SELL
      }
      while (w.live.length > 0) {
        const i = r.int(w.live.length);
        const booked = w.live[i]!;
        const pos = w.all.find((p) => p.id === booked.positionId)!;
        const eff = reverseFill(w.acct, pos, booked, 0);
        w.live.splice(i, 1);
        if (eff.reopened) {
          const other = openOf(w, pos.tokenId).find((p) => p !== pos);
          if (other) {
            mergePosition(w.acct, other, pos, 0);
            for (const f of w.live) if (f.positionId === pos.id) f.positionId = other.id;
            dropEmpty(w, other);
          }
        }
        dropEmpty(w, pos);
        check(w);
      }
      // Nothing traded any more: cash is exactly the net ledger, no PnL, no fees, no positions left.
      expect(w.acct.cash).toBe(w.acct.capital);
      expect(w.acct.realizedPnl).toBe(0n);
      expect(w.acct.feesPaid).toBe(0n);
      expect(w.acct.tradesCount).toBe(0);
      expect(w.all.every((p) => p.shares === 0n && p.costBasis === 0n)).toBe(true);
    }
  });
});
