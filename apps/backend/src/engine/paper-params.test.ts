import { describe, expect, it } from "vitest";
import type { MarketRuntime } from "./model.js";
import { paperParamsOf } from "./trading.js";

const base: MarketRuntime = {
  id: "0xabc",
  seriesId: "10192",
  slug: "btc-updown-15m-1759000000",
  seriesSlug: "btc-up-or-down-15m",
  eventSlug: "btc-updown-15m-1759000000",
  title: "Bitcoin Up or Down?",
  category: "Crypto",
  tokens: [
    { outcome: "Up", tokenId: "1" },
    { outcome: "Down", tokenId: "2" },
  ],
  negRisk: false,
  tick: "0.01",
  tickSize: 10_000n,
  minOrderSize: 5_000_000n,
  feesEnabled: true,
  feeSchedule: { rate: 40_000n, exponent: 1, takerOnly: true, rebateRate: 250_000n },
  takerDelayMode: "sync",
  takerDelayMs: 180,
  startDate: 1_759_000_000_000,
  endDate: 1_759_000_900_000,
  status: "open",
  acceptingOrders: true,
  winningOutcome: null,
};

describe("paperParamsOf", () => {
  it("builds the venue market from the catalog record: real slugs, tokens in Gamma order, venue params", () => {
    const p = paperParamsOf(base);
    expect(p.market).toMatchObject({
      conditionId: "0xabc",
      slug: "btc-updown-15m-1759000000",
      seriesSlug: "btc-up-or-down-15m",
      eventSlug: "btc-updown-15m-1759000000",
      question: "Bitcoin Up or Down?",
      tokens: [
        { tokenId: "1", outcome: "Up" },
        { tokenId: "2", outcome: "Down" },
      ],
      negRisk: false,
      tickSize: "0.01",
      minOrderSize: 5_000_000n,
      feesEnabled: true,
      endDate: 1_759_000_900_000,
      closed: false,
      acceptingOrders: true,
      secondsDelay: 0,
    });
    expect(p.takerDelay).toEqual({ kind: "itode", ms: 180 });
  });

  it("sports delay → `secondsDelay` and the async hold; no delay → none", () => {
    expect(paperParamsOf({ ...base, takerDelayMode: "async", takerDelayMs: 3_000 })).toMatchObject({
      market: { secondsDelay: 3 },
      takerDelay: { kind: "sports", ms: 3_000 },
    });
    expect(paperParamsOf({ ...base, takerDelayMode: null, takerDelayMs: 0 }).takerDelay).toBeNull();
  });

  it("a market restored from its row (no Gamma slug yet) falls back to the conditionId; a closed one is closed", () => {
    const { slug: _s, seriesSlug: _ss, ...restored } = base;
    expect(paperParamsOf({ ...restored, status: "closed" }).market).toMatchObject({
      slug: "0xabc",
      seriesSlug: null,
      closed: true,
    });
  });
});
