import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixture, mockHttp, type MockHttp } from "../../../test/helpers/polymarket-http.js";
import { ClobClient } from "../../venues/polymarket/clob.js";
import type { Resolution } from "../../venues/polymarket/data-api.js";
import { GammaClient } from "../../venues/polymarket/gamma.js";
import { ServerClock } from "../../venues/transport.js";
import { captureLogger } from "../../venues/ws/test-server.js";
import {
  assetSymbolOf,
  categoryOf,
  PolymarketCatalog,
  takerDelayOf,
  type CatalogRecord,
  type MarketCatalogOptions,
} from "./catalog.js";

const GAMMA = "https://gamma-api.polymarket.com";
const CLOB = "https://clob.polymarket.com";
/** Window start of `gamma-event-btc15m.json` (2026-09-25T22:45:00Z), unix s. */
const T0 = 1_790_376_300;
const BTC = "0xf1f49a676dcd6ecf1bfa8de7c408a78251bf73687f769a1f9bd8a86fa108a2fa";
const UP = "78559106519354657012765307015915334210695045196037283654423485046148311920808";
const DOWN = "48399337863267087542557837326609065176754768598680969797652096755621554568260";
const NEXT_BTC = "0xb72db0a462c027d7a7c2ffba51626668a28bed9d21b17c940c9fc0800a71948b";
const XI = "0xa467b14d51f01b957109d9cbb1d6c124fab2a089d52ed8f471d23c2812e743b7";
const XI_YES = "32338220190071351435772801779725302244575775216413325951443816017994629993401";
const XI_NO = "25659310674993675562345759665114759892400026242514633218387667107987341231962";

const clobBody = (tokens: [string, string][], mts = 0.01, r = 0.07) => ({
  nr: false,
  mts,
  mos: 5,
  t: tokens.map(([t, o]) => ({ t, o })),
  fd: { r, e: 1 },
});

let gamma: MockHttp;
let clob: MockHttp;
let rows: CatalogRecord[];
let now: number;

beforeEach(() => {
  gamma = mockHttp(GAMMA, "gamma");
  clob = mockHttp(CLOB, "clob");
  rows = [];
  now = T0 * 1000 + 60_000;
});

afterEach(async () => {
  await gamma.agent.close();
  await clob.agent.close();
});

function make(over: Partial<MarketCatalogOptions> = {}): PolymarketCatalog {
  return new PolymarketCatalog({
    gamma: new GammaClient(gamma.transport),
    clob: new ClobClient({ transport: clob.transport, clock: new ServerClock() }),
    enqueue: (r) => rows.push(r),
    clock: { now: () => now, mono: () => 0n },
    ...over,
  });
}

const path = (p: string) => (u: URL) => u.pathname === p;
const seriesFixture = () => (JSON.parse(fixture("gamma-series.json")) as object[])[0]!;
const eventsFixture = () => JSON.parse(fixture("gamma-events-series.json")) as object[];

describe("PolymarketCatalog.ensure", () => {
  it("maps Gamma + /clob-markets to the runtime record and the markets row", async () => {
    gamma.on(path("/markets/keyset"), 200, fixture("gamma-markets-keyset.json"));
    clob.on(
      path(`/clob-markets/${XI}`),
      200,
      clobBody(
        [
          [XI_YES, "Yes"],
          [XI_NO, "No"],
        ],
        0.01,
        0.04,
      ),
    );
    const cat = make();
    const [m, again] = await Promise.all([cat.ensure(XI.toUpperCase().replace("0X", "0x")), cat.ensure(XI)]);
    expect(again).toBe(m);
    expect(gamma.seen).toHaveLength(1);
    expect(gamma.seen[0]).toContain(`condition_ids=${XI}`);
    expect(m).toEqual({
      id: XI,
      seriesId: null,
      slug: "xi-jinping-out-before-2027",
      seriesSlug: "xi-jinping-out",
      eventSlug: "xi-jinping-out-before-2027",
      title: "Xi Jinping out before 2027?",
      category: "Other",
      tokens: [
        { outcome: "Yes", tokenId: XI_YES },
        { outcome: "No", tokenId: XI_NO },
      ],
      negRisk: false,
      // CLOB `mts` wins over Gamma's 0.001.
      tick: "0.01",
      tickSize: 10_000n,
      minOrderSize: 5_000_000n,
      feesEnabled: true,
      feeSchedule: { rate: 40_000n, exponent: 1, takerOnly: true, rebateRate: 250_000n },
      takerDelayMode: null,
      takerDelayMs: 0,
      startDate: m.startDate,
      endDate: Date.parse("2027-01-01T04:59:00Z"),
      status: "open",
      acceptingOrders: true,
      winningOutcome: null,
    });
    expect(cat.get(XI)).toBe(m);
    expect(cat.byToken(XI_NO)).toBe(m);
    expect(rows).toEqual([
      {
        kind: "market",
        row: {
          id: XI,
          seriesId: null,
          eventSlug: "xi-jinping-out-before-2027",
          title: "Xi Jinping out before 2027?",
          category: "Other",
          outcomes: ["Yes", "No"],
          tokenIds: { Yes: XI_YES, No: XI_NO },
          negRisk: false,
          tickSizeMicros: 10_000n,
          minOrderSizeMicros: 5_000_000n,
          feeSchedule: { rate: "0.04", exponent: "1", takerOnly: true, rebateRate: "0.25" },
          takerDelayMs: 0,
          takerDelayMode: null,
          endDate: Date.parse("2027-01-01T04:59:00Z"),
          status: "open",
          acceptingOrders: true,
          winningOutcome: null,
          updatedAt: now,
        },
      },
    ]);
  });

  it("keeps the CLOB params of a known market when /clob-markets fails; updates the record in place", async () => {
    const { logger, lines } = captureLogger();
    gamma.on(path("/markets/keyset"), 200, fixture("gamma-markets-keyset.json"), 2);
    clob.on(
      path(`/clob-markets/${XI}`),
      200,
      clobBody(
        [
          [XI_YES, "Yes"],
          [XI_NO, "No"],
        ],
        0.01,
        0.04,
      ),
    );
    clob.on(path(`/clob-markets/${XI}`), 404, { error: "not found" });
    const cat = make({ logger });
    const m = await cat.ensure(XI);
    const again = await cat.ensure(XI);
    expect(again).toBe(m);
    expect(m.tick).toBe("0.01");
    expect(m.feeSchedule?.rate).toBe(40_000n);
    expect(lines.some((l) => l.includes("clob-markets failed"))).toBe(true);
  });

  it("rejects a market Gamma does not know", async () => {
    gamma.on(path("/markets/keyset"), 200, { markets: [] }, 2);
    await expect(make().ensure(XI)).rejects.toThrow(/not found on Gamma/);
  });
});

describe("PolymarketCatalog series", () => {
  it("a market closed before its endDate is found among the closed ones and closed on refresh", async () => {
    const page = JSON.parse(fixture("gamma-markets-keyset.json")) as {
      markets: { conditionId: string; closed?: boolean }[];
    };
    const xiClosed = { markets: page.markets.filter((m) => m.conditionId === XI).map((m) => ({ ...m, closed: true })) };
    gamma.on(path("/markets/keyset"), 200, page);
    clob.on(
      path(`/clob-markets/${XI}`),
      200,
      clobBody([
        [XI_YES, "Yes"],
        [XI_NO, "No"],
      ]),
      2,
    );
    const cat = make();
    const m = await cat.ensure(XI);
    expect(m.status).toBe("open");
    gamma.on((u) => u.pathname === "/markets/keyset" && u.searchParams.get("closed") === "false", 200, { markets: [] });
    gamma.on((u) => u.pathname === "/markets/keyset" && u.searchParams.get("closed") === "true", 200, xiClosed);
    await cat.refresh();
    expect(m).toMatchObject({ status: "closed", acceptingOrders: false });
  });

  it("finds the current window by slug, writes the series row before the market row, and caches it", async () => {
    gamma.on(path("/series/10192"), 200, seriesFixture());
    gamma.on(path(`/events/slug/btc-updown-15m-${T0}`), 200, fixture("gamma-event-btc15m.json"));
    clob.on(
      path(`/clob-markets/${BTC}`),
      200,
      clobBody([
        [UP, "Up"],
        [DOWN, "Down"],
      ]),
    );
    const cat = make();
    const m = (await cat.currentOfSeries("10192"))!;
    expect(m).toMatchObject({
      id: BTC,
      seriesId: "10192",
      eventSlug: `btc-updown-15m-${T0}`,
      category: "Crypto",
      tokens: [
        { outcome: "Up", tokenId: UP },
        { outcome: "Down", tokenId: DOWN },
      ],
      tick: "0.01",
      minOrderSize: 5_000_000n,
      feeSchedule: { rate: 70_000n, exponent: 1, takerOnly: true, rebateRate: 200_000n },
      startDate: T0 * 1000,
      endDate: (T0 + 900) * 1000,
      status: "open",
    });
    expect(rows.map((r) => r.kind)).toEqual(["series", "market"]);
    expect(rows[0]!.row).toEqual({
      id: "10192",
      slug: "btc-up-or-down-15m",
      title: "BTC Up or Down 15m",
      category: "Crypto",
      recurrence: "15m",
      eventSlugPrefix: "btc-updown-15m",
      intervalSec: 900,
      assetSymbol: "BTC",
      updatedAt: now,
    });
    expect(rows[1]!.row).toMatchObject({
      seriesId: "10192",
      tokenIds: { Up: UP, Down: DOWN },
      tickSizeMicros: 10_000n,
    });

    // Known and inside its window: no HTTP.
    const seen = gamma.seen.length;
    expect(await cat.currentOfSeries("10192")).toBe(m);
    expect(gamma.seen).toHaveLength(seen);
  });

  it("falls back to /events?series_id= when the slug is missing", async () => {
    gamma.on(path("/series/10192"), 200, seriesFixture());
    gamma.on(path(`/events/slug/btc-updown-15m-${T0}`), 404, { error: "not found" });
    gamma.on(path("/events"), 200, eventsFixture());
    clob.on(
      path(`/clob-markets/${BTC}`),
      200,
      clobBody([
        [UP, "Up"],
        [DOWN, "Down"],
      ]),
    );
    const m = await make().currentOfSeries("10192");
    expect(m?.id).toBe(BTC);
    const q = new URL(gamma.seen.at(-1)!, GAMMA).searchParams;
    expect([q.get("series_id"), q.get("closed")]).toEqual(["10192", "false"]);
  });

  it("a slug hit of a later window (off the wall-clock grid, a fast replay) → the listed window containing now", async () => {
    gamma.on(path("/series/10192"), 200, seriesFixture());
    // The grid slug of now (T0) answers with the next window (T0 + 900); the listed events give this one.
    gamma.on(path(`/events/slug/btc-updown-15m-${T0}`), 200, eventsFixture()[1]!);
    gamma.on(path("/events"), 200, eventsFixture());
    clob.on(
      path(`/clob-markets/${BTC}`),
      200,
      clobBody([
        [UP, "Up"],
        [DOWN, "Down"],
      ]),
    );
    const m = await make().currentOfSeries("10192");
    expect(m).toMatchObject({ id: BTC, startDate: T0 * 1000 });
  });

  it("prefetches the next window, and returns null for an unknown series", async () => {
    gamma.on(path("/series/10192"), 200, seriesFixture());
    gamma.on(path(`/events/slug/btc-updown-15m-${T0 + 900}`), 200, eventsFixture()[1]!);
    clob.on(path(`/clob-markets/${NEXT_BTC}`), 404, { error: "not found" });
    gamma.on(path("/series/1"), 404, { error: "not found" });
    const cat = make();
    const next = await cat.nextOfSeries("10192");
    expect(next).toMatchObject({ id: NEXT_BTC, seriesId: "10192", startDate: (T0 + 900) * 1000, status: "open" });
    // No CLOB answer: Gamma's params.
    expect(next?.tick).toBe("0.01");
    expect(await cat.currentOfSeries("1")).toBeNull();
  });

  it("closes a market at endDate on refresh, then resolves it from the Data API; live WS events update it", async () => {
    gamma.on(path("/series/10192"), 200, seriesFixture());
    gamma.on(path(`/events/slug/btc-updown-15m-${T0}`), 200, fixture("gamma-event-btc15m.json"));
    clob.on(
      path(`/clob-markets/${BTC}`),
      200,
      clobBody([
        [UP, "Up"],
        [DOWN, "Down"],
      ]),
    );
    const asked: string[][] = [];
    const resolution: Resolution = {
      conditionId: BTC,
      questionId: null,
      status: "resolved",
      kind: "resolved",
      payouts: [1_000_000n, 0n],
      winnerIndex: 0,
      wasDisputed: false,
      resolvedAt: (T0 + 960) * 1000,
      lastUpdatedAt: null,
      transactionHash: null,
    };
    const cat = make({
      resolutions: (ids) => {
        asked.push([...ids]);
        return Promise.resolve(
          asked.length === 1 ? [{ ...resolution, kind: "pending", payouts: null, winnerIndex: null }] : [resolution],
        );
      },
    });
    const m = (await cat.currentOfSeries("10192"))!;

    cat.applyTickSize(UP, BTC, "0.001");
    cat.applyTickSize(UP, BTC, "0.001");
    expect(m.tickSize).toBe(1_000n);
    expect(rows.filter((r) => r.kind === "market")).toHaveLength(2);

    now = (T0 + 900) * 1000;
    await cat.refresh();
    expect(m.status).toBe("closed");
    expect(m.acceptingOrders).toBe(false);
    expect(asked).toEqual([[BTC]]);
    expect(rows.at(-1)!.row).toMatchObject({ status: "closed", acceptingOrders: false });

    await cat.refresh();
    expect(m).toMatchObject({ status: "resolved", winningOutcome: "Up" });
    expect(rows.at(-1)!.row).toMatchObject({
      status: "resolved",
      winningOutcome: "Up",
      payoutNumerators: ["1000000", "0"],
      resolvedAt: (T0 + 960) * 1000,
    });
    const n = rows.length;
    cat.applyResolved(BTC, DOWN, 1);
    expect(rows).toHaveLength(n);
  });

  it("applies market_resolved from the WS", async () => {
    gamma.on(path("/markets/keyset"), 200, fixture("gamma-markets-keyset.json"));
    clob.on(
      path(`/clob-markets/${XI}`),
      200,
      clobBody(
        [
          [XI_YES, "Yes"],
          [XI_NO, "No"],
        ],
        0.01,
        0.04,
      ),
    );
    const cat = make();
    const m = await cat.ensure(XI);
    cat.applyResolved(XI, XI_NO, 1_790_000_000_000);
    expect(m).toMatchObject({ status: "resolved", acceptingOrders: false, winningOutcome: "No" });
    expect(rows.at(-1)!.row).toMatchObject({ status: "resolved", winningOutcome: "No", resolvedAt: 1_790_000_000_000 });
  });

  it("market_resolved without a known winner only closes the market; the Data API then resolves it", async () => {
    gamma.on(path("/markets/keyset"), 200, fixture("gamma-markets-keyset.json"));
    const resolution: Resolution = {
      conditionId: XI,
      questionId: null,
      status: "resolved",
      kind: "resolved",
      payouts: [0n, 1_000_000n],
      winnerIndex: 1,
      wasDisputed: false,
      resolvedAt: 1_790_000_100_000,
      lastUpdatedAt: null,
      transactionHash: null,
    };
    const cat = make({ resolutions: () => Promise.resolve([resolution]) });
    const changes: string[] = [];
    cat.setStatusListener((m, prev) => changes.push(`${prev}->${m.status}`));
    const m = await cat.ensure(XI);
    cat.applyResolved(XI, null, 1_790_000_000_000);
    expect(m).toMatchObject({ status: "closed", acceptingOrders: false, winningOutcome: null });
    cat.applyResolved(XI, "some other token", 1_790_000_000_001);
    await cat.checkResolutions([XI]);
    expect(m).toMatchObject({ status: "resolved", winningOutcome: "No" });
    expect(changes).toEqual(["open->closed", "closed->resolved"]);
  });
});

describe("taker delay", () => {
  const venue = (secondsDelay = 0) => ({ secondsDelay });
  it("the CLOB answer wins: itode → sync D_itode, sd → async", () => {
    expect(takerDelayOf(venue(3), { takerDelay: { kind: "itode" } }, undefined, 150)).toEqual({
      mode: "sync",
      ms: 150,
    });
    expect(takerDelayOf(venue(), { takerDelay: { kind: "sports", ms: 3000 } }, undefined, 150)).toEqual({
      mode: "async",
      ms: 3000,
    });
    expect(takerDelayOf(venue(), { takerDelay: null }, undefined, 150)).toEqual({ mode: null, ms: 0 });
  });

  it("without a CLOB answer a known market keeps its mode (sync takes the current D_itode); Gamma is the fallback", () => {
    expect(takerDelayOf(venue(), null, { takerDelayMode: "sync", takerDelayMs: 150 }, 90)).toEqual({
      mode: "sync",
      ms: 90,
    });
    expect(takerDelayOf(venue(), null, { takerDelayMode: "async", takerDelayMs: 2000 }, 90)).toEqual({
      mode: "async",
      ms: 2000,
    });
    expect(takerDelayOf(venue(2), null, undefined, 90)).toEqual({ mode: "async", ms: 2000 });
    expect(takerDelayOf(venue(2), { takerDelay: null }, undefined, 90)).toEqual({ mode: "async", ms: 2000 });
  });

  it("an itode market is stored sync with D_itode; applyItodeMs moves it and rewrites the row", async () => {
    gamma.on(path("/markets/keyset"), 200, fixture("gamma-markets-keyset.json"));
    clob.on(path(`/clob-markets/${XI}`), 200, {
      ...clobBody([
        [XI_YES, "Yes"],
        [XI_NO, "No"],
      ]),
      itode: true,
    });
    let itode = 150;
    const cat = make({ itodeMs: () => itode });
    const m = await cat.ensure(XI);
    expect(m).toMatchObject({ takerDelayMode: "sync", takerDelayMs: 150 });
    expect(cat.applyItodeMs()).toEqual([]);
    itode = 95;
    expect(cat.applyItodeMs()).toEqual([m]);
    expect(m.takerDelayMs).toBe(95);
    expect(rows.at(-1)).toMatchObject({ kind: "market", row: { takerDelayMode: "sync", takerDelayMs: 95 } });
  });
});

describe("catalog helpers", () => {
  it("derives the category and the asset symbol", () => {
    expect(
      categoryOf({ slug: "xi-jinping-out-before-2027", title: "Xi Jinping out before 2027?", feeRate: 40_000n }),
    ).toBe("Other");
    expect(categoryOf({ slug: "eth-updown-1h", title: "Ethereum Up or Down", feeRate: null })).toBe("Crypto");
    expect(categoryOf({ slug: null, title: "Anything", feeRate: 70_000n })).toBe("Crypto");
    expect(assetSymbolOf("btc-updown-15m")).toBe("BTC");
    expect(assetSymbolOf("fed-decision")).toBeNull();
    expect(assetSymbolOf(null)).toBeNull();
  });
});
