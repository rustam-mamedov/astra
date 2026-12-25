import { ONE } from "@astra/shared";
import { afterEach, describe, expect, it } from "vitest";
import { computeFill } from "../../../engine/accounting/fills.js";
import type { Side } from "../../types.js";
import { sleep } from "../../ws/test-server.js";
import { FAK_KILLED, FOK_KILLED, fmt, NO_BALANCE, SimExchangeCore, type SimTimers } from "./core.js";
import { COND, d, DOWN, Kit, lv, market, prng, RecordingObserver, UP, type KitOptions } from "./test-kit.js";

/**
 * Fill model scenarios: per-wallet claims, the three fill sources, `LevelTape` pairing, money through
 * `computeFill`, payouts, cancel answers, taker delays, persistence hooks.
 */

const kits: Kit[] = [];
afterEach(async () => {
  await Promise.all(kits.splice(0).map((k) => k.close()));
});

function kit(o: KitOptions = {}): Kit {
  const k = new Kit(o);
  kits.push(k);
  return k;
}

type L = [string, string];
const mirror = (ls: L[]): L[] => ls.map(([p, s]) => [fmt(ONE - d(p)), s]);
/** UP book and its DOWN mirror (UP asks at p = DOWN bids at 1 − p). */
function books(k: Kit, bids: L[], asks: L[]): void {
  k.md.setBook(
    COND,
    UP,
    bids.map(([p, s]) => lv(p, s)),
    asks.map(([p, s]) => lv(p, s)),
  );
  k.md.setBook(
    COND,
    DOWN,
    mirror(asks).map(([p, s]) => lv(p, s)),
    mirror(bids).map(([p, s]) => lv(p, s)),
  );
}
/** One `price_change` of an UP level and its DOWN mirror. */
function level(k: Kit, side: Side, price: string, size: string): void {
  k.md.setLevels([
    { assetId: UP, side, price: d(price), size: d(size) },
    { assetId: DOWN, side: side === "BUY" ? "SELL" : "BUY", price: ONE - d(price), size: d(size) },
  ]);
}

describe("fill model: taker walk from A = R − C (source 1)", () => {
  it("BUY $100 at 0.60 with $80 displayed: GTC rests the rest, FAK kills it, FOK and post-only reject", async () => {
    const k = kit({ isolate: true });
    books(
      k,
      [["0.40", "50"]],
      [
        ["0.50", "40"],
        ["0.60", "100"],
      ],
    );
    const [gtc, fak, fok, po] = [k.key("gtc"), k.key("fak"), k.key("fok"), k.key("po")];
    const g = await k.limit(gtc, UP, "BUY", "0.60", "166.66");
    expect(g).toMatchObject({ success: true, status: "live", makingAmount: "80", takingAmount: "140" });
    expect(k.order(g.orderID)).toMatchObject({
      status: "LIVE",
      sizeMatched: d("140"),
      originalSize: d("166.66"),
      queueAhead: 0n,
    });
    // Claims are per wallet: each wallet walks the whole displayed book.
    const f = await k.buy(fak, UP, "100", "0.60", "FAK");
    expect(f).toMatchObject({ success: true, status: "matched", makingAmount: "80", takingAmount: "140" });
    expect(k.order(f.orderID).status).toBe("MATCHED");
    expect(await k.buy(fok, UP, "100", "0.60", "FOK")).toMatchObject({ success: false, errorMsg: FOK_KILLED });
    expect(k.wallets.wallet(fok.wallet).cash).toBe(1000n * ONE);
    expect(await k.limit(po, UP, "BUY", "0.60", "166.66", { postOnly: true })).toMatchObject({
      success: false,
      errorMsg: "invalid post-only order: order crosses book",
    });
    // The taker legs are the external levels at their prices.
    expect(
      k.fills.filter((x) => x.source === "taker").map((x) => [x.order.id === g.orderID, x.level!.price, x.shares]),
    ).toEqual([
      [true, d("0.50"), d("40")],
      [true, d("0.60"), d("100")],
      [false, d("0.50"), d("40")],
      [false, d("0.60"), d("100")],
    ]);
  });

  it("book → real trade → repeated FAK: the wallet never takes the same displayed size twice", async () => {
    const k = kit({ isolate: true });
    books(k, [["0.40", "50"]], [["0.50", "10"]]);
    const a = k.key();
    expect(await k.buy(a, UP, "5", "0.50")).toMatchObject({ status: "matched", takingAmount: "10" });
    expect(await k.buy(a, UP, "5", "0.50")).toMatchObject({ success: false, errorMsg: FAK_KILLED });
    // Someone else trades 4 of the level: shrink 10 → 6 and the print. C = min(10, 6) → A = 0.
    level(k, "SELL", "0.50", "6");
    k.md.trade(UP, "BUY", d("0.50"), d("4"));
    expect(k.core.claimOf(a.wallet, UP, "SELL", d("0.50"))).toBe(d("6"));
    expect(await k.buy(a, UP, "5", "0.50")).toMatchObject({ success: false, errorMsg: FAK_KILLED });
    // Growth 6 → 9: only the new 3 are available.
    level(k, "SELL", "0.50", "9");
    expect(k.core.available(a.wallet, UP, "SELL", d("0.50"))).toBe(d("3"));
    expect(await k.buy(a, UP, "5", "0.50")).toMatchObject({
      status: "matched",
      makingAmount: "1.5",
      takingAmount: "3",
    });
    // The mirror level of the complement was claimed too: a DOWN SELL at 0.50 sees nothing of it.
    expect(k.core.available(a.wallet, DOWN, "BUY", d("0.50"))).toBe(0n);
  });

  it("a re-sent snapshot is a per-level diff: it never hands claimed liquidity back", async () => {
    const k = kit({ isolate: true });
    books(
      k,
      [["0.40", "50"]],
      [
        ["0.50", "10"],
        ["0.55", "10"],
      ],
    );
    const a = k.key();
    await k.buy(a, UP, "5", "0.50");
    books(
      k,
      [["0.40", "50"]],
      [
        ["0.50", "10"],
        ["0.55", "10"],
      ],
    );
    expect(k.core.available(a.wallet, UP, "SELL", d("0.50"))).toBe(0n);
    // A snapshot without the level removes it: the claim goes; a later level starts fresh.
    books(k, [["0.40", "50"]], [["0.55", "10"]]);
    expect(k.core.claimOf(a.wallet, UP, "SELL", d("0.50"))).toBe(0n);
    level(k, "SELL", "0.50", "7");
    expect(k.core.available(a.wallet, UP, "SELL", d("0.50"))).toBe(d("7"));
  });
});

describe("fill model: displayed crossing (source 2)", () => {
  it("an ask crossing a resting BUY fills it at the order's price; the shrink and its BUY print do not fill again", async () => {
    for (const printOn of ["UP", "DOWN"] as const) {
      const k = kit({ isolate: true });
      books(k, [["0.40", "10"]], [["0.62", "50"]]);
      const a = k.key();
      const r = await k.limit(a, UP, "BUY", "0.60", "50");
      expect(r.status).toBe("live");
      level(k, "SELL", "0.59", "20");
      expect(k.order(r.orderID).sizeMatched).toBe(d("20"));
      expect(k.fills.map((f) => [f.source, f.shares, f.level?.price])).toEqual([["cross", d("20"), d("0.59")]]);
      const t = k.core.trades.at(-1)!;
      expect(t).toMatchObject({ price: "0.6", side: "SELL", takerOwner: null });
      expect(t.deltas[0]!.d.cash).toBe(-d("12"));
      // The level is taken by a real BUY taker: shrink to 0 and the print (on either token view).
      level(k, "SELL", "0.59", "0");
      if (printOn === "UP") k.md.trade(UP, "BUY", d("0.59"), d("20"));
      else k.md.trade(DOWN, "SELL", d("0.41"), d("20"));
      k.advance(2_000);
      expect(k.order(r.orderID).sizeMatched).toBe(d("20"));
      // New liquidity at the level: the removal cleared the claim.
      level(k, "SELL", "0.59", "5");
      expect(k.order(r.orderID).sizeMatched).toBe(d("25"));
    }
  });

  it("a resting fill checks cash − reserved like placement", async () => {
    const k = kit({ isolate: true, cash: 30n * ONE });
    books(k, [["0.40", "10"]], [["0.62", "50"]]);
    const a = k.key();
    const r = await k.limit(a, UP, "BUY", "0.60", "50"); // reserves 30
    k.wallets.wallet(a.wallet).cash -= 20n * ONE; // e.g. a withdrawal elsewhere
    level(k, "SELL", "0.59", "20");
    expect(k.order(r.orderID).sizeMatched).toBe(0n);
  });
});

describe("fill model: prints (source 3) and the LevelTape", () => {
  const setup = (o: KitOptions = {}) => {
    const k = kit({ isolate: true, ...o });
    books(k, [["0.50", "20"]], [["0.60", "50"]]);
    return k;
  };

  it("fills only on the opposite taker side, the complement mirrored", async () => {
    const k = kit({ isolate: true });
    books(k, [["0.30", "10"]], [["0.70", "10"]]);
    const a = k.key();
    const r = await k.limit(a, UP, "BUY", "0.40", "10");
    expect(k.order(r.orderID).queueAhead).toBe(0n);
    k.md.trade(UP, "BUY", d("0.40"), d("5")); // a BUY taker never hits a bid
    k.md.trade(DOWN, "SELL", d("0.60"), d("5")); // DOWN SELL = UP BUY
    expect(k.order(r.orderID).sizeMatched).toBe(0n);
    k.md.trade(DOWN, "BUY", d("0.60"), d("5")); // DOWN BUY at 0.60 = UP SELL at 0.40
    expect(k.order(r.orderID).sizeMatched).toBe(d("5"));
    k.md.trade(UP, "SELL", d("0.40"), d("3"));
    expect(k.order(r.orderID).sizeMatched).toBe(d("8"));
    expect(k.fills.map((f) => f.source)).toEqual(["print", "print"]);
  });

  it("shrink-before-print and print-before-shrink end in the same queue and fills", async () => {
    const results: bigint[][] = [];
    for (const shrinkFirst of [true, false]) {
      const k = setup();
      const a = k.key();
      const r = await k.limit(a, UP, "BUY", "0.50", "10");
      const o = k.order(r.orderID);
      expect(o.queueAhead).toBe(d("20"));
      const sweep = (size: string, left: string) => {
        if (shrinkFirst) level(k, "BUY", "0.50", left);
        k.clock += 50;
        k.md.trade(UP, "SELL", d("0.50"), d(size));
        k.clock += 50;
        if (!shrinkFirst) level(k, "BUY", "0.50", left);
      };
      sweep("5", "15");
      const q1 = o.queueAhead;
      k.advance(2_000); // paired: no cancel
      const q2 = o.queueAhead;
      sweep("20", "0"); // 15 ahead, then 5 to us
      results.push([q1, q2, o.queueAhead, o.sizeMatched]);
    }
    expect(results[0]).toEqual([d("15"), d("15"), 0n, d("5")]);
    expect(results[1]).toEqual(results[0]);
  });

  it("an unpaired shrink is a cancel after W: the queue ahead shrinks pro rata; a late pairing print does not cut it again", async () => {
    const k = setup();
    const a = k.key();
    const r = await k.limit(a, UP, "BUY", "0.50", "10");
    const o = k.order(r.orderID);
    level(k, "BUY", "0.50", "10");
    expect(o.queueAhead).toBe(d("20")); // R + pending shrink
    k.advance(1_500);
    expect(o.queueAhead).toBe(d("10")); // 20 − 10 × 20 / 20
    k.md.trade(UP, "SELL", d("0.50"), d("10")); // pairs with the cancelled shrink (within W_pool)
    expect(o.queueAhead).toBe(d("10"));
    expect(o.sizeMatched).toBe(0n);
  });

  it("a 3-level sweep print: our share is what is left after the better levels and the queue", async () => {
    // At our price: 25 − 20 better = 5, all of it queue.
    let k = kit({ isolate: true });
    books(
      k,
      [
        ["0.50", "10"],
        ["0.49", "10"],
        ["0.48", "10"],
      ],
      [["0.60", "10"]],
    );
    let a = k.key();
    let r = await k.limit(a, UP, "BUY", "0.48", "50");
    k.md.trade(UP, "SELL", d("0.48"), d("25"));
    expect(k.order(r.orderID)).toMatchObject({ sizeMatched: 0n, queueAhead: d("5") });

    // Through our price, with or without the shrinks first: 40 − 20 better − 10 queue = 10; the queue resets.
    for (const shrinks of [false, true]) {
      k = kit({ isolate: true });
      books(
        k,
        [
          ["0.50", "10"],
          ["0.49", "10"],
          ["0.48", "10"],
        ],
        [["0.60", "10"]],
      );
      a = k.key();
      r = await k.limit(a, UP, "BUY", "0.48", "50");
      if (shrinks) for (const p of ["0.50", "0.49", "0.48"]) level(k, "BUY", p, "0");
      k.md.trade(UP, "SELL", d("0.47"), d("40"));
      expect(k.order(r.orderID)).toMatchObject({ sizeMatched: d("10"), queueAhead: 0n });
    }
  });

  it("the pool is shared by both token views and all orders of the wallet (price, then time)", async () => {
    const k = kit({ isolate: true });
    books(k, [["0.30", "10"]], [["0.70", "10"]]);
    const a = k.key();
    const up = await k.limit(a, UP, "BUY", "0.40", "10"); // = DOWN ask 0.60
    const down = await k.limit(a, DOWN, "SELL", "0.60", "10").catch(() => null);
    expect(down?.success).toBe(false); // no DOWN shares: the view is the UP order
    const up2 = await k.limit(a, UP, "BUY", "0.39", "10"); // = DOWN ask 0.61
    k.md.trade(DOWN, "BUY", d("0.61"), d("12"));
    expect(k.order(up.orderID).sizeMatched).toBe(d("10"));
    expect(k.order(up2.orderID).sizeMatched).toBe(d("2"));
  });

  it("dedupes prints by (hash, asset, price, size) and counts late prints, which fill only through the price", async () => {
    const k = setup();
    const a = k.key();
    const r = await k.limit(a, UP, "BUY", "0.50", "10");
    const o = k.order(r.orderID);
    o.queueAhead = 0n;
    const hash = `0x${"ab".repeat(32)}` as const;
    k.md.trade(UP, "SELL", d("0.50"), d("2"), { hash });
    k.md.trade(UP, "SELL", d("0.50"), d("2"), { hash });
    expect(o.sizeMatched).toBe(d("2"));
    k.clock += 10_000;
    level(k, "SELL", "0.60", "40"); // venue time moves on
    k.md.trade(UP, "SELL", d("0.50"), d("3"), { timestamp: k.clock - 6_000 });
    expect(k.core.latePrints).toBe(1);
    expect(o.sizeMatched).toBe(d("2"));
    k.md.trade(UP, "SELL", d("0.49"), d("25"), { timestamp: k.clock - 6_000 });
    expect(k.core.latePrints).toBe(2);
    expect(o.sizeMatched).toBe(d("10")); // through the price: the order is at the front of 0.50 (qA = 0)
  });
});

describe("fill model: complement (mint / merge)", () => {
  it("matches another wallet's order on the complement, never in isolate mode", async () => {
    const k = kit();
    books(k, [["0.30", "10"]], [["0.70", "10"]]);
    const [a, b] = [k.key(), k.key()];
    const ra = await k.limit(a, UP, "BUY", "0.40", "10");
    const rb = await k.limit(b, DOWN, "BUY", "0.60", "10"); // mint
    expect(rb).toMatchObject({ status: "matched", makingAmount: "6", takingAmount: "10" });
    expect(k.order(ra.orderID).status).toBe("MATCHED");
    const sa = await k.limit(a, UP, "SELL", "0.45", "10");
    const sb = await k.limit(b, DOWN, "SELL", "0.55", "10"); // merge
    expect(sb).toMatchObject({ status: "matched", makingAmount: "10", takingAmount: "5.5" });
    expect(k.order(sa.orderID).status).toBe("MATCHED");
    expect([k.wallets.wallet(a.wallet).cash, k.wallets.wallet(b.wallet).cash]).toEqual([
      1000n * ONE + d("0.5"),
      1000n * ONE - d("0.5"),
    ]);
    expect([k.wallets.shares(a.wallet, UP), k.wallets.shares(b.wallet, DOWN)]).toEqual([0n, 0n]);

    const p = kit({ isolate: true });
    books(p, [["0.30", "10"]], [["0.70", "10"]]);
    const [c, e] = [p.key(), p.key()];
    await p.limit(c, UP, "BUY", "0.40", "10");
    expect(await p.limit(e, DOWN, "BUY", "0.60", "10")).toMatchObject({ status: "live" });
  });

  it("rejects a self-cross on the complement whole", async () => {
    const k = kit();
    books(k, [["0.30", "10"]], [["0.70", "10"]]);
    const a = k.key();
    await k.limit(a, UP, "BUY", "0.40", "10");
    expect((await k.limit(a, DOWN, "BUY", "0.60", "10")).errorMsg).toMatch(/^order 0x[0-9a-f]{64} crosses the book$/);
  });
});

describe("fill model: placement and money", () => {
  it("reads the tick at placement (tick_size_change)", async () => {
    const k = kit({ isolate: true });
    books(k, [["0.30", "10"]], [["0.70", "10"]]);
    const a = k.key();
    expect((await k.limit(a, UP, "BUY", "0.455", "10")).errorMsg).toMatch(/breaks minimum tick size rule: 0\.01$/);
    k.md.setTickSize(UP, "0.001");
    expect(await k.limit(a, UP, "BUY", "0.455", "10")).toMatchObject({ success: true, status: "live" });
  });

  it("fee and cash of 1000 random taker trades equal computeFill over the trade's maker legs", async () => {
    const k = kit({ isolate: true, cash: 1_000_000n * ONE, markets: [market({ feesEnabled: true })] });
    const a = k.key();
    const rnd = prng(47);
    const pick = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
    const cents = (c: number) => fmt(BigInt(c) * 10_000n);
    let trades = 0;
    let guard = 0;
    while (trades < 1000 && guard++ < 5000) {
      const mid = pick(10, 90);
      const asks: L[] = [0, 1, 2].map((i) => [cents(mid + 1 + i), `${pick(1, 400)}.${pick(0, 99)}`]);
      const bids: L[] = [0, 1, 2].map((i) => [cents(mid - i), `${pick(1, 400)}.${pick(0, 99)}`]);
      books(k, [], []);
      books(k, bids, asks);
      const held = k.wallets.shares(a.wallet, UP);
      const r =
        rnd() < 0.6 || held < d("1")
          ? await k.buy(a, UP, `${pick(1, 200)}.${pick(0, 99)}`, cents(mid + pick(1, 3)))
          : await k.sell(
              a,
              UP,
              fmt(((held * BigInt(pick(1, 100))) / 100n / 10_000n) * 10_000n || 10_000n),
              cents(mid - pick(0, 2)),
            );
      if (r.success) trades++;
    }
    expect(trades).toBe(1000);
    let cash = 1_000_000n * ONE;
    for (const t of k.core.trades) {
      const f = computeFill(
        {
          role: "taker",
          side: t.side,
          tokenId: t.assetId,
          legs: t.makers.map((m) => ({ assetId: m.assetId, matchedAmount: m.amount, priceRaw: fmt(m.price) })),
        },
        t.market,
      );
      const dl = t.deltas[0]!;
      expect(dl.fee).toBe(f.fee);
      expect(dl.d.cash).toBe(t.side === "BUY" ? -(f.amount + f.fee) : f.amount - f.fee);
      expect(t.size).toBe(f.shares);
      cash += dl.d.cash;
    }
    expect(k.wallets.wallet(a.wallet).cash).toBe(cash);
  });

  it("keeps two cash views: balance() = cash − pending until CONFIRMED; FAILED reverses", async () => {
    const k = kit({ isolate: true, mineMs: 20, confirmMs: 40 });
    books(k, [["0.40", "10"]], [["0.50", "10"]]);
    const a = k.key();
    await k.buy(a, UP, "5", "0.50");
    expect(k.wallets.wallet(a.wallet).cash).toBe(995n * ONE);
    expect(k.wallets.balance(a.wallet)).toBe(1000n * ONE);
    await sleep(80);
    expect(k.core.trades[0]!.status).toBe("CONFIRMED");
    expect(k.wallets.balance(a.wallet)).toBe(995n * ONE);

    const f = kit({ isolate: true, mineMs: 20, confirmMs: 40, failRate: 1 });
    books(f, [["0.40", "10"]], [["0.50", "10"]]);
    const b = f.key();
    await f.buy(b, UP, "5", "0.50");
    await sleep(80);
    expect(f.core.trades[0]!.status).toBe("FAILED");
    expect(f.wallets.wallet(b.wallet)).toMatchObject({ cash: 1000n * ONE, pending: 0n });
    expect(f.wallets.shares(b.wallet, UP)).toBe(0n);
  });

  it("withdraws at most min(cash, cash − pending) − reserved", async () => {
    const k = kit({ isolate: true, cash: 100n * ONE });
    books(k, [["0.40", "10"]], [["0.60", "10"]]);
    const a = k.key();
    await k.limit(a, UP, "BUY", "0.50", "20"); // reserves 10
    expect(k.core.withdrawable(a.wallet)).toBe(90n * ONE);
    expect(k.core.withdraw(a.wallet, 91n * ONE)).toBe(false);
    expect(k.core.withdraw(a.wallet, 90n * ONE)).toBe(true);
    k.core.deposit(a.wallet, 5n * ONE);
    expect(k.wallets.balance(a.wallet)).toBe(15n * ONE);
  });
});

describe("fill model: resolution, cancel, taker delay", () => {
  it("pays the payout vector: 1 / 0, 0.5 / 0.5, voided", async () => {
    for (const [outcome, payout] of [
      [UP, "10"],
      [[d("0.5"), d("0.5")], "5"],
      ["voided", "5"],
    ] as const) {
      const k = kit({ isolate: true });
      books(k, [["0.40", "10"]], [["0.60", "10"]]);
      const a = k.key();
      await k.buy(a, UP, "6", "0.60");
      const open = await k.limit(a, UP, "BUY", "0.30", "10");
      k.core.resolveMarket(COND, outcome);
      expect(k.order(open.orderID).status).toBe("CANCELED_MARKET_RESOLVED");
      expect(k.wallets.positions(a.wallet)[0]).toMatchObject({ redeemable: true, curPrice: d(payout) / 10n });
      expect(k.core.redeem(a.wallet, COND)).toBe(d(payout));
      expect(k.wallets.wallet(a.wallet).cash).toBe(994n * ONE + d(payout));
    }
  });

  it("cancels a partly filled order with its size_matched; a matched one is not cancelable", async () => {
    const k = kit({ isolate: true });
    books(k, [["0.40", "10"]], [["0.60", "10"]]);
    const a = k.key();
    const r = await k.limit(a, UP, "BUY", "0.50", "10");
    k.md.trade(UP, "SELL", d("0.50"), d("4"));
    expect(k.core.cancel(a, r.orderID)).toBeNull();
    expect(k.order(r.orderID)).toMatchObject({ status: "CANCELED", sizeMatched: d("4") });
    expect(k.events.at(-1)!.msg).toMatchObject({ type: "CANCELLATION", size_matched: "4", status: "CANCELED" });
    const m = await k.limit(a, UP, "BUY", "0.50", "5");
    k.md.trade(UP, "SELL", d("0.50"), d("5"));
    expect(k.order(m.orderID).status).toBe("MATCHED");
    expect(k.order(m.orderID).tMatch).toBe(k.clock);
    expect(k.core.cancel(a, m.orderID)).toBe("order can't be canceled, already matched or canceled");
  });

  it("itode holds a marketable order and answers with the match; sports answers delayed", async () => {
    const k = kit({ isolate: true, takerDelay: { kind: "itode", ms: 60 } });
    books(k, [["0.40", "10"]], [["0.50", "10"]]);
    const a = k.key();
    const t0 = Date.now();
    const pending = k.buy(a, UP, "5", "0.50");
    await sleep(10);
    const held = [...k.core.orders.values()][0]!;
    expect(held).toMatchObject({ status: "DELAYED", delayedUntil: k.clock + 60 });
    expect(k.events).toEqual([]);
    expect(await pending).toMatchObject({ success: true, status: "matched", takingAmount: "10" });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
    // A killed itode order leaves nothing behind.
    const r = await k.buy(a, UP, "5", "0.50");
    expect(r).toMatchObject({ success: false, errorMsg: FAK_KILLED });
    expect(k.core.orders.size).toBe(1);
    // Resting orders are not delayed.
    expect(await k.limit(a, UP, "BUY", "0.40", "10")).toMatchObject({ status: "live" });

    const s = kit({ isolate: true, takerDelay: { kind: "sports", ms: 60 } });
    books(s, [["0.40", "10"]], [["0.50", "10"]]);
    const b = s.key();
    expect(await s.buy(b, UP, "5", "0.50")).toMatchObject({ success: true, status: "delayed" });
    await sleep(100);
    expect([...s.core.orders.values()][0]).toMatchObject({ status: "MATCHED", sizeMatched: d("10") });
  });
});

describe("fill model: bought shares settle before they sell", () => {
  /** Manual timers: `run(ms)` fires what falls due, in order. */
  function manual(): { timers: SimTimers; run(ms: number): void } {
    const q: { at: number; fn: () => void }[] = [];
    let now = 0;
    return {
      timers: {
        set: (fn, ms) => {
          const e = { at: now + ms, fn };
          q.push(e);
          return e;
        },
        clear: (h) => {
          const i = q.indexOf(h as (typeof q)[number]);
          if (i >= 0) q.splice(i, 1);
        },
      },
      run(ms) {
        now += ms;
        for (;;) {
          q.sort((a, b) => a.at - b.at);
          const e = q[0];
          if (!e || e.at > now) return;
          q.shift();
          e.fn();
        }
      },
    };
  }
  const tp = (k: Kit, a: ReturnType<Kit["key"]>, size: string) => k.limit(a, UP, "SELL", "0.99", size);

  it("rejects a SELL of shares whose BUY is not MINED yet; shares mined earlier stay sellable", async () => {
    const m = manual();
    const k = kit({ isolate: true, mineMs: 3_000, confirmMs: 5_000, timers: m.timers });
    books(k, [["0.40", "100"]], [["0.50", "100"]]);
    const a = k.key();
    await k.buy(a, UP, "5", "0.50");
    expect(k.wallets.shares(a.wallet, UP)).toBe(d("10"));
    expect(await tp(k, a, "10")).toMatchObject({ success: false, errorMsg: NO_BALANCE });
    m.run(2_999);
    expect(k.core.trades[0]!.status).toBe("MATCHED");
    expect((await tp(k, a, "10")).success).toBe(false);
    m.run(1);
    expect(k.core.trades[0]!.status).toBe("MINED");
    await k.buy(a, UP, "5", "0.50");
    expect(await tp(k, a, "10")).toMatchObject({ success: true, status: "live" });
    expect((await tp(k, a, "5")).success).toBe(false);
    m.run(3_000);
    expect((await tp(k, a, "10")).success).toBe(true);
  });

  it("keeps a RETRYING trade's shares held until it FAILS", async () => {
    const m = manual();
    const k = kit({ isolate: true, mineMs: 3_000, confirmMs: 5_000, failRate: 1, timers: m.timers });
    books(k, [["0.40", "100"]], [["0.50", "100"]]);
    const a = k.key();
    await k.buy(a, UP, "5", "0.50");
    m.run(3_000);
    expect(k.core.trades[0]!.status).toBe("RETRYING");
    expect((await tp(k, a, "10")).success).toBe(false);
    m.run(2_000);
    expect(k.core.trades[0]!.status).toBe("FAILED");
    expect(k.wallets.shares(a.wallet, UP)).toBe(0n);
  });

  it("holds the shares of unmined trades again after a restore", async () => {
    const k = kit({ isolate: true, mineMs: 3_000, confirmMs: 5_000, timers: manual().timers });
    books(k, [["0.40", "100"]], [["0.50", "100"]]);
    const a = k.key();
    await k.buy(a, UP, "5", "0.50");
    const snap = k.core.snapshot();
    const m = manual();
    const k2 = kit({ isolate: true, mineMs: 3_000, confirmMs: 5_000, timers: m.timers });
    k2.core.restore(snap);
    k2.wallets.registerKey({ apiKey: a.apiKey, secret: a.secret, passphrase: a.passphrase }, a.signer, a.wallet);
    books(k2, [["0.40", "100"]], [["0.50", "100"]]);
    expect((await tp(k2, a, "10")).success).toBe(false);
    m.run(3_000);
    expect(k2.core.trades[0]!.status).toBe("MINED");
    expect((await tp(k2, a, "10")).success).toBe(true);
  });

  it("a trade restored as MINED confirms: it cannot fail any more", async () => {
    const before = manual();
    const k = kit({ isolate: true, mineMs: 3_000, confirmMs: 5_000, timers: before.timers });
    books(k, [["0.40", "10"]], [["0.50", "10"]]);
    const a = k.key();
    await k.buy(a, UP, "5", "0.50");
    before.run(3_000);
    const after = manual();
    const k2 = kit({ isolate: true, mineMs: 3_000, confirmMs: 5_000, failRate: 1, timers: after.timers });
    k2.core.restore(k.core.snapshot());
    expect(k2.core.trades[0]!.status).toBe("MINED");
    after.run(5_000);
    expect(k2.core.trades[0]!.status).toBe("CONFIRMED");
    expect(k2.wallets.shares(a.wallet, UP)).toBe(d("10"));
  });
});

describe("fill model: persistence hooks", () => {
  it("reports every change in one change-set per operation", async () => {
    const obs = new RecordingObserver();
    const k = kit({ isolate: true, observer: obs });
    books(k, [["0.40", "10"]], [["0.50", "10"]]);
    const a = k.key();
    obs.sets.length = 0;
    await k.buy(a, UP, "5", "0.50");
    const place = obs.sets.filter((s) => s.op === "place");
    expect(place).toHaveLength(1);
    const kinds = new Set(place[0]!.changes.map((c) => c.kind));
    expect([...kinds].sort()).toEqual(["claim", "order", "position", "trade", "wallet"]);
    expect(place[0]!.changes.filter((c) => c.kind === "claim")).toHaveLength(2); // the level and its mirror
  });

  it("snapshot / restore: orders, claims, wallets and trades survive; claims and queues clamp to the first book", async () => {
    const k = kit({ isolate: true });
    books(
      k,
      [["0.40", "30"]],
      [
        ["0.50", "10"],
        ["0.55", "10"],
      ],
    );
    const a = k.key();
    await k.buy(a, UP, "5", "0.50");
    const r = await k.limit(a, UP, "BUY", "0.40", "10");
    const snap = structuredClone(k.core.snapshot());
    expect(snap.claims).toHaveLength(2);

    const obs = new RecordingObserver();
    const k2 = kit({ isolate: true, observer: obs });
    k2.core.restore(snap);
    expect(obs.sets).toEqual([]);
    expect(k2.order(r.orderID)).toMatchObject({ status: "LIVE", queueAhead: d("30") });
    expect(k2.wallets.wallet(a.wallet).cash).toBe(995n * ONE);
    expect(k2.core.trades).toHaveLength(1);
    // The first book after the restore: the ask level shrank to 4, the bid to 12.
    books(
      k2,
      [["0.40", "12"]],
      [
        ["0.50", "4"],
        ["0.55", "10"],
      ],
    );
    expect(k2.core.claimOf(a.wallet, UP, "SELL", d("0.50"))).toBe(d("4"));
    expect(k2.order(r.orderID).queueAhead).toBe(d("12"));
    k2.wallets.registerKey({ apiKey: a.apiKey, secret: a.secret, passphrase: a.passphrase }, a.signer, a.wallet);
    expect(await k2.buy(a, UP, "5", "0.50")).toMatchObject({ success: false, errorMsg: FAK_KILLED });
  });

  it("restore reschedules settlement from the remaining time", async () => {
    const k = kit({ isolate: true, mineMs: 30, confirmMs: 60 });
    books(k, [["0.40", "10"]], [["0.50", "10"]]);
    const a = k.key();
    await k.buy(a, UP, "5", "0.50");
    const snap = k.core.snapshot();
    await k.close();
    const k2 = kit({ isolate: true, mineMs: 30, confirmMs: 60, now: Date.now });
    snap.trades[0]!.matchTime = Date.now();
    k2.core.restore(snap);
    await sleep(100);
    expect(k2.core.trades[0]!.status).toBe("CONFIRMED");
    expect(k2.wallets.balance(a.wallet)).toBe(995n * ONE);
  });
});

it("is the sim core class", () => {
  expect(new Kit().core).toBeInstanceOf(SimExchangeCore);
});
