import { readFileSync } from "node:fs";
import { ONE } from "@astra/shared";
import { afterEach, describe, expect, it } from "vitest";
import type { Hex, OrderType, Side, VenueMarket } from "../../types.js";
import { sleep, TestWsServer, waitFor } from "../../ws/test-server.js";
import type { SimApiKey } from "../wallets.js";
import { fmt, type SimFill, type SimOrder } from "./core.js";
import { marketWsData } from "./market-data.js";
import { COND, d, DOWN, Kit, market, prng, UP } from "./test-kit.js";

/**
 * Property tests of the fill model, paper mode (`isolate`):
 * - I1 Σ fills of a wallet from sources 1 + 2 at a level ≤ its initial size + Σ its growths;
 * - I2 Σ print fills of a wallet ≤ size − the true pre-trade depth better than the best filled price;
 * - I3 a print never fills an order on its own taker side (mirrored on the complement);
 * - I4 A ≤ R; a re-sent snapshot never raises A;
 * - I5 qA ≥ 0; one sweep lowers qA by at most the sweep's volume at the order's level, in either shrink / print order.
 * A seeded generator keeps the true UP book (DOWN mirrored like the venue) and drives level changes, sweeps
 * (shrinks + one print, either order, either token view), orders, cancels and time.
 */

const kits: Kit[] = [];
afterEach(async () => {
  await Promise.all(kits.splice(0).map((k) => k.close()));
});

const CENT = 10_000n;
const opp = (s: Side): Side => (s === "BUY" ? "SELL" : "BUY");
/** A level in the UP frame: `side` = the book side. */
const upKey = (side: Side, price: bigint) => `${side}|${price}`;
/** The UP-frame level of an order's own level. */
const upLevelOf = (tokenId: string, side: Side, price: bigint) =>
  tokenId === UP ? upKey(side, price) : upKey(opp(side), ONE - price);

class World {
  readonly bids = new Map<bigint, bigint>();
  readonly asks = new Map<bigint, bigint>();
  /** Initial size + Σ growths per UP-frame level (I1). */
  readonly budget = new Map<string, bigint>();

  constructor(
    private readonly k: Kit,
    readonly rnd: () => number,
  ) {}

  int(lo: number, hi: number): number {
    return lo + Math.floor(this.rnd() * (hi - lo + 1));
  }

  size(): bigint {
    return BigInt(this.int(1, 200)) * ONE + BigInt(this.int(0, 99)) * CENT;
  }

  book(side: Side): Map<bigint, bigint> {
    return side === "BUY" ? this.bids : this.asks;
  }

  seed(): void {
    for (let c = 35; c <= 49; c++) if (this.rnd() < 0.7) this.bids.set(BigInt(c) * CENT, this.size());
    for (let c = 51; c <= 65; c++) if (this.rnd() < 0.7) this.asks.set(BigInt(c) * CENT, this.size());
    for (const side of ["BUY", "SELL"] as const)
      for (const [p, s] of this.book(side)) this.budget.set(upKey(side, p), s);
    this.resend();
  }

  /** The true book as two `book` snapshots. */
  resend(): void {
    const lv = (m: Map<bigint, bigint>, flip: boolean) =>
      [...m].map(([p, s]) => ({ price: flip ? ONE - p : p, size: s }));
    this.k.md.setBook(COND, UP, lv(this.bids, false), lv(this.asks, false));
    this.k.md.setBook(COND, DOWN, lv(this.asks, true), lv(this.bids, true));
  }

  /** One `price_change` with the UP levels and their DOWN mirrors. */
  send(changes: { side: Side; price: bigint; size: bigint }[]): void {
    this.k.md.setLevels(
      changes.flatMap((c) => [
        { assetId: UP, side: c.side, price: c.price, size: c.size },
        { assetId: DOWN, side: opp(c.side), price: ONE - c.price, size: c.size },
      ]),
    );
  }

  set(side: Side, price: bigint, size: bigint): void {
    const old = this.book(side).get(price) ?? 0n;
    if (size > 0n) this.book(side).set(price, size);
    else this.book(side).delete(price);
    if (size > old) this.budget.set(upKey(side, price), (this.budget.get(upKey(side, price)) ?? 0n) + size - old);
  }

  randomLevel(): void {
    const side: Side = this.rnd() < 0.5 ? "BUY" : "SELL";
    const price = BigInt(side === "BUY" ? this.int(35, 49) : this.int(51, 65)) * CENT;
    const size = this.rnd() < 0.25 ? 0n : this.size();
    this.set(side, price, size);
    this.send([{ side, price, size }]);
  }
}

interface SweepResult {
  taker: Side;
  hit: Side;
  size: bigint;
  /** True pre-trade sizes of the hit side. */
  pre: Map<bigint, bigint>;
  alloc: Map<bigint, bigint>;
  print: { assetId: string; side: Side; price: bigint };
}

async function sweep(w: World, k: Kit): Promise<SweepResult | null> {
  const taker: Side = w.rnd() < 0.5 ? "BUY" : "SELL";
  const hit = opp(taker);
  const book = w.book(hit);
  if (book.size === 0) return null;
  const pre = new Map(book);
  const prices = [...book.keys()].sort((a, b) => (hit === "SELL" ? (a < b ? -1 : 1) : a > b ? -1 : 1));
  let left = BigInt(w.int(1, 400)) * ONE;
  const alloc = new Map<bigint, bigint>();
  for (const p of prices) {
    if (left <= 0n) break;
    const v = book.get(p)! < left ? book.get(p)! : left;
    alloc.set(p, v);
    left -= v;
  }
  const size = [...alloc.values()].reduce((a, b) => a + b, 0n);
  const x = [...alloc.keys()].at(-1)!;
  const print =
    w.rnd() < 0.5 ? { assetId: UP, side: taker, price: x } : { assetId: DOWN, side: opp(taker), price: ONE - x };
  const shrinks = [...alloc].map(([p, v]) => ({ side: hit, price: p, size: book.get(p)! - v }));
  for (const s of shrinks) w.set(s.side, s.price, s.size);
  const shrinkFirst = w.rnd() < 0.6;
  if (shrinkFirst) w.send(shrinks);
  k.clock += w.int(0, 300);
  k.md.trade(print.assetId, print.side, print.price, size, {
    hash: `0x${w.int(1, 1e9).toString(16).padStart(64, "0")}` as Hex,
  });
  k.clock += w.int(0, 300);
  if (!shrinkFirst) w.send(shrinks);
  return { taker, hit, size, pre, alloc, print };
}

async function run(seed: number, steps: number): Promise<{ fills: Record<SimFill["source"], number> }> {
  const k = new Kit({ isolate: true, cash: 1_000_000n * ONE, markets: [market({ feesEnabled: true })] });
  kits.push(k);
  const rnd = prng(seed);
  const w = new World(k, rnd);
  w.seed();
  const keys: SimApiKey[] = [k.key(), k.key()];
  const taken = new Map<string, bigint>(); // wallet|upLevel → Σ source 1 + 2
  let seen = 0;
  const live = () => [...k.core.orders.values()].filter((o) => o.status === "LIVE");

  const checkFills = () => {
    for (const f of k.fills.slice(seen)) {
      if (f.source !== "print") {
        const lk = `${f.order.wallet}|${upLevelOf(f.level!.tokenId, f.level!.bookSide, f.level!.price)}`;
        taken.set(lk, (taken.get(lk) ?? 0n) + f.shares);
        const budget = w.budget.get(lk.slice(lk.indexOf("|") + 1)) ?? 0n;
        expect(taken.get(lk)!, `I1 ${lk}`).toBeLessThanOrEqual(budget);
      } else {
        // I3: the order's side in the print's frame is the hit side.
        const e = f.print!;
        const ok = f.order.tokenId === e.assetId ? f.order.side !== e.side : f.order.side === e.side;
        expect(ok, "I3").toBe(true);
      }
    }
    seen = k.fills.length;
  };

  const checkBook = () => {
    for (const key of keys) {
      for (const [tokenId, flip] of [
        [UP, false],
        [DOWN, true],
      ] as const) {
        for (const side of ["BUY", "SELL"] as const) {
          const upSide = flip ? opp(side) : side;
          for (const [p, s] of w.book(upSide)) {
            const price = flip ? ONE - p : p;
            expect(k.core.levelSize(tokenId, side, price)).toBe(s);
            expect(k.core.available(key.wallet, tokenId, side, price), "I4 A ≤ R").toBeLessThanOrEqual(s);
          }
        }
      }
    }
    for (const o of live()) expect(o.queueAhead >= 0n, "I5 qA ≥ 0").toBe(true);
  };

  const place = async () => {
    const key = keys[w.int(0, 1)]!;
    const tokenId = rnd() < 0.5 ? UP : DOWN;
    const held = k.wallets.shares(key.wallet, tokenId);
    const side: Side = held > 10n * ONE && rnd() < 0.3 ? "SELL" : "BUY";
    const price = fmt(BigInt(w.int(25, 75)) * CENT);
    const size = `${w.int(5, side === "SELL" ? 10 : 80)}`;
    const r = rnd();
    const type: OrderType = r < 0.75 ? "GTC" : r < 0.9 ? "FAK" : "FOK";
    if (type === "GTC") await k.limit(key, tokenId, side, price, size);
    else if (side === "BUY") await k.buy(key, tokenId, size, price, type);
    else await k.sell(key, tokenId, size, price, type);
  };

  for (let i = 0; i < steps; i++) {
    const r = rnd();
    if (r < 0.35) w.randomLevel();
    else if (r < 0.55) {
      k.advance(1_001); // older shrinks are settled first: I5 below is about this sweep only
      checkFills();
      const before = new Map(live().map((o) => [o, o.queueAhead]));
      const s = await sweep(w, k);
      if (s) {
        // I2 per wallet (UP frame): Σ print fills ≤ size − (true pre-trade depth better + qA) of the first order filled.
        const better = (p: bigint) =>
          [...s.pre].filter(([q]) => (s.hit === "SELL" ? q < p : q > p)).reduce((a, [, v]) => a + v, 0n);
        const byWallet = new Map<string, { sum: bigint; ahead: bigint }>();
        for (const f of k.fills.slice(seen)) {
          expect(f.source, "a sweep fills only through its print").toBe("print");
          const p = f.order.tokenId === UP ? f.order.price : ONE - f.order.price;
          const ahead = better(p) + before.get(f.order)!;
          const cur = byWallet.get(f.order.wallet) ?? { sum: 0n, ahead };
          cur.sum += f.shares;
          if (ahead < cur.ahead) cur.ahead = ahead;
          byWallet.set(f.order.wallet, cur);
        }
        for (const [wallet, v] of byWallet) expect(v.sum, `I2 ${wallet}`).toBeLessThanOrEqual(s.size - v.ahead);
        // I5: qA drops by at most the sweep's volume at the order's level.
        for (const [o, q] of before) {
          const lv = upLevelOf(o.tokenId, o.side, o.price);
          const a =
            lv === upKey(s.hit, o.tokenId === UP ? o.price : ONE - o.price)
              ? (s.alloc.get(o.tokenId === UP ? o.price : ONE - o.price) ?? 0n)
              : 0n;
          expect(q - o.queueAhead, `I5 ${o.id}`).toBeLessThanOrEqual(a);
        }
      }
    } else if (r < 0.8) await place();
    else if (r < 0.85) {
      const o = live()[w.int(0, 1_000) % Math.max(1, live().length)];
      if (o) k.core.cancel(k.wallets.byApiKey(o.owner)!, o.id);
    } else if (r < 0.95) k.advance(w.int(0, 1_500));
    else {
      const a = keys.flatMap((key) => [...w.bids.keys()].map((p) => k.core.available(key.wallet, UP, "BUY", p)));
      w.resend();
      const b = keys.flatMap((key) => [...w.bids.keys()].map((p) => k.core.available(key.wallet, UP, "BUY", p)));
      b.forEach((v, j) => expect(v, "I4 snapshot").toBeLessThanOrEqual(a[j]!));
    }
    checkFills();
    checkBook();
  }
  const fills = { taker: 0, cross: 0, print: 0 };
  for (const f of k.fills) fills[f.source]++;
  return { fills };
}

describe("fill model properties (I1–I5)", () => {
  for (const seed of [1, 2, 3, 47, 2026]) {
    it(`holds on a random market, seed ${seed}`, async () => {
      const { fills } = await run(seed, 600);
      // The run exercised all three sources.
      expect(fills.taker).toBeGreaterThan(0);
      expect(fills.cross).toBeGreaterThan(0);
      expect(fills.print).toBeGreaterThan(0);
    });
  }
});

describe("fill model: replay of a real capture", () => {
  let server: TestWsServer | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
  });

  /**
   * `test/fixtures/ws/polymarket-market.jsonl`, market 0xc63c…: line 13 shrinks DOWN bid 0.27 (= UP ask 0.73)
   * 80629.33 → 80515.34, lines 14–15 re-send both books, line 16 is the SELL print of 113.99 at 0.27 on DOWN
   * (shrink first, print second), line 35 is not JSON. The kit clock stands still: W never elapses.
   */
  it("pairs the shrink with the print, keeps A ≤ R and qA ≥ 0, the re-sent snapshot raises no A", async () => {
    const frames = readFileSync(
      new URL("../../../../test/fixtures/ws/polymarket-market.jsonl", import.meta.url),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string);
    const UP2 = "1103062643393003181137647823502572957554198564027909936925513410556849722809";
    const DOWN2 = "70343533266278300390691798707247087827505198231645020981582544210966026786280";
    const cond = "0xc63c25b995dc4d40abe1bef6f36483a1a0e9cec2fc4a713fee1a2209d68c650b" as Hex;
    const m: VenueMarket = {
      ...market(),
      conditionId: cond,
      tokens: [
        { tokenId: UP2, outcome: "Up" },
        { tokenId: DOWN2, outcome: "Down" },
      ],
    };
    server = await TestWsServer.start();
    const k = new Kit({
      isolate: true,
      markets: [m],
      bookWaitMs: 2_000,
      marketData: marketWsData({
        url: server.url,
        backoff: { initialMs: 10, maxMs: 50 },
        snapshotGraceMs: 1_000,
        bestMismatchGraceMs: 50,
      }),
    });
    kits.push(k);
    const a = k.key();
    const bid27 = () => k.core.levelSize(DOWN2, "BUY", d("0.27"));
    const avail = () => [
      k.core.available(a.wallet, UP2, "SELL", d("0.73")),
      k.core.available(a.wallet, DOWN2, "BUY", d("0.27")),
    ];

    // The first order subscribes the market; its books are line 5. $5 at 0.73 takes 6.849315 UP at the ask.
    const first = k.buy(a, UP2, "5", "0.73");
    const s = await server.conn(0);
    await s.message(0);
    const send = (from: number, to: number) => {
      for (const f of frames.slice(from - 1, to)) s.send(f);
    };
    send(1, 5);
    expect(await first).toMatchObject({ success: true, status: "matched" });
    const claim = k.core.claimOf(a.wallet, UP2, "SELL", d("0.73"));
    expect(claim).toBe(d("6.849315"));
    expect(k.core.claimOf(a.wallet, DOWN2, "BUY", d("0.27"))).toBe(claim); // the mirror claim
    expect(avail()).toEqual([d("80629.33") - claim, d("80629.33") - claim]);

    // A resting DOWN BUY at 0.27 joins the back of the displayed bid.
    const r = await k.limit(a, DOWN2, "BUY", "0.27", "10");
    const o: SimOrder = k.order(r.orderID);
    expect(o.queueAhead).toBe(d("80629.33"));

    send(6, 13); // the shrink: pending on the tape, qA waits for its print
    await waitFor(() => bid27() === d("80515.34"), 2_000, "shrink");
    expect(o.queueAhead).toBe(d("80629.33"));
    expect(avail()).toEqual([d("80515.34") - claim, d("80515.34") - claim]);

    send(14, 15); // re-sent snapshots: no growth, no new A (I4)
    await sleep(100);
    expect(avail()).toEqual([d("80515.34") - claim, d("80515.34") - claim]);

    send(16, 16); // SELL print 113.99 at 0.27: pairs with the shrink; pool = 113.99 − qA < 0, no fill (I2, I5)
    await waitFor(() => o.queueAhead !== d("80629.33"), 2_000, "print");
    expect(o.queueAhead).toBe(d("80515.34"));
    expect(o.sizeMatched).toBe(0n);

    send(17, frames.length); // the rest, including the malformed line 35
    await sleep(200);
    for (const [t, side] of [
      [UP2, "SELL"],
      [UP2, "BUY"],
      [DOWN2, "SELL"],
      [DOWN2, "BUY"],
    ] as const) {
      const book = (await k.core.book(t))!;
      for (const l of side === "SELL" ? book.asks : book.bids)
        expect(k.core.available(a.wallet, t, side, l.price)).toBeLessThanOrEqual(l.size);
    }
    expect(o.queueAhead >= 0n && o.queueAhead <= bid27()).toBe(true);
    expect(k.core.latePrints).toBe(0);
    expect(k.fills.map((f) => f.source)).toEqual(["taker"]);
  });
});
