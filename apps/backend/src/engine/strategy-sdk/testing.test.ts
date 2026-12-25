import type { StrategyManifest } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { HARNESS_EPOCH, StrategyHarness, makeMarket, px, sh, usdOf } from "./testing.js";
import type { OrderUpdate, StrategyContext, StrategyDefinition } from "./types.js";

const manifest: StrategyManifest = {
  id: "probe",
  name: "Probe",
  version: "1.0.0",
  platform: "polymarket",
  description: "",
  markets: [],
  marketSelection: { min: 1, max: 1 },
  params: [{ key: "size", label: "Size", type: "usd", default: "10", required: true }],
};

const market = makeMarket({ marketId: "m1", endDate: HARNESS_EPOCH + 3_600_000 });
const YES = "m1:Yes";

/** Records what it sees; `onUpdate` lets a test react to updates. */
function probe(onUpdate?: (ctx: StrategyContext<{ size: bigint }>, ev: OrderUpdate) => void) {
  const seen: string[] = [];
  const def: StrategyDefinition<{ size: bigint }> = {
    manifest,
    create: (ctx) => ({
      onStart: () => seen.push(`start size=${ctx.params.size}`),
      onTimer: (id) => seen.push(`timer ${id} @${ctx.now() - HARNESS_EPOCH}`),
      onOrderUpdate: (ev) => {
        seen.push(`update ${ev.clientOrderId} ${ev.status}${ev.reason ? ` (${ev.reason})` : ""}`);
        onUpdate?.(ctx, ev);
      },
      onFill: (ev) => seen.push(`fill ${ev.clientOrderId} ${ev.shares}`),
    }),
  };
  return { def, seen };
}

describe("StrategyHarness", () => {
  it("parses params and fires timers in time order on advance", () => {
    const { def, seen } = probe();
    const h = new StrategyHarness(def, { markets: [market] }).start();
    h.ctx.setTimer("b", 2_000);
    h.ctx.setTimer("a", 1_000);
    h.ctx.setTimer("c", 5_000);
    h.ctx.setTimer("b", 3_000); // same id reschedules
    h.ctx.clearTimer("c");
    h.advance(10_000);
    expect(seen).toEqual(["start size=10000000", "timer a @1000", "timer b @3000"]);
    expect(h.now()).toBe(HARNESS_EPOCH + 10_000);
  });

  it("delivers cancelled after the callback and tracks reserves", () => {
    const { def, seen } = probe();
    const h = new StrategyHarness(def, { markets: [market], cash: "100" }).start();
    const id = h.ctx.place({ tokenId: YES, side: "BUY", type: "LIMIT", tif: "GTC", price: px("0.5"), size: sh("100") });
    expect(h.ctx.cash()).toBe(usdOf("50"));
    h.ctx.cancel(id);
    expect(seen).toContain(`update ${id} cancelled`);
    expect(h.ctx.cash()).toBe(usdOf("100"));
    expect(h.cancels).toEqual([id]);
  });

  it("fills update position, cash and free shares", () => {
    const { def, seen } = probe();
    const h = new StrategyHarness(def, { markets: [market], cash: "100" }).start();
    const buy = h.ctx.place({
      tokenId: YES,
      side: "BUY",
      type: "MARKET",
      tif: "FAK",
      price: px("0.6"),
      amount: usdOf("10"),
    });
    h.fill(buy, "20", "0.5");
    expect(seen.slice(-2)).toEqual([`fill ${buy} 20000000`, `update ${buy} filled`]);
    expect(h.ctx.position(YES)).toMatchObject({
      shares: sh("20"),
      freeShares: sh("20"),
      costBasis: usdOf("10"),
      avgPrice: px("0.5"),
    });
    expect(h.ctx.cash()).toBe(usdOf("90"));
    h.ctx.place({ tokenId: YES, side: "SELL", type: "LIMIT", tif: "GTC", price: px("0.9"), size: sh("15") });
    expect(h.ctx.position(YES)?.freeShares).toBe(sh("5"));
  });

  it("the mini gate rejects what the platform would", () => {
    const { def, seen } = probe();
    const h = new StrategyHarness(def, { markets: [market], cash: "100" }).start();
    const small = h.ctx.place({
      tokenId: YES,
      side: "BUY",
      type: "LIMIT",
      tif: "GTC",
      price: px("0.5"),
      size: sh("4"),
    });
    const short = h.ctx.place({
      tokenId: YES,
      side: "SELL",
      type: "LIMIT",
      tif: "GTC",
      price: px("0.5"),
      size: sh("5"),
    });
    const dust = h.ctx.place({
      tokenId: YES,
      side: "BUY",
      type: "MARKET",
      tif: "FAK",
      price: px("0.5"),
      amount: usdOf("0.99"),
    });
    h.setBook(YES, { bid: "0.48", ask: "0.52" });
    const cross = h.ctx.place({
      tokenId: YES,
      side: "BUY",
      type: "LIMIT",
      tif: "GTC",
      price: px("0.52"),
      size: sh("5"),
      postOnly: true,
    });
    expect(seen).toEqual(
      expect.arrayContaining([
        `update ${small} rejected (size below min 5000000)`,
        `update ${short} rejected (insufficient shares)`,
        `update ${dust} rejected (MARKET BUY below $1)`,
        `update ${cross} rejected (invalid post-only order: order crosses book)`,
      ]),
    );
    expect(h.accepted()).toHaveLength(0);
  });

  it("the mini gate lets a MARKET SELL below the minimum size through", () => {
    const { def } = probe();
    const h = new StrategyHarness(def, { markets: [market], cash: "100" }).start();
    h.setPosition(YES, "1.5", "0.5");
    const id = h.ctx.place({
      tokenId: YES,
      side: "SELL",
      type: "MARKET",
      tif: "FAK",
      price: px("0.45"),
      size: sh("1.5"),
    });
    expect(h.accepted().map((p) => p.clientOrderId)).toEqual([id]);
  });

  it("fails loudly on a tight retry loop", () => {
    const { def } = probe((ctx, ev) => {
      if (ev.status === "rejected")
        ctx.place({ tokenId: YES, side: "BUY", type: "LIMIT", tif: "GTC", price: px("0.5"), size: sh("1") });
    });
    const h = new StrategyHarness(def, { markets: [market] }).start();
    expect(() =>
      h.ctx.place({ tokenId: YES, side: "BUY", type: "LIMIT", tif: "GTC", price: px("0.5"), size: sh("1") }),
    ).toThrow(/does not settle/);
  });

  it("is deterministic: same seed, same random sequence", () => {
    const a = new StrategyHarness(probe().def, { seed: 7 });
    const b = new StrategyHarness(probe().def, { seed: 7 });
    const xs = [a.ctx.random(), a.ctx.random(), a.ctx.random()];
    expect([b.ctx.random(), b.ctx.random(), b.ctx.random()]).toEqual(xs);
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
  });
});
