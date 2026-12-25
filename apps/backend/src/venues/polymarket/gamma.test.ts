import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixture, mockHttp, type MockHttp } from "../../../test/helpers/polymarket-http.js";
import { parseJson } from "../json.js";
import {
  GAMMA_PAGE_MAX,
  GammaClient,
  GammaFormatError,
  nextWindowStart,
  seriesEventSlug,
  seriesRefOf,
  tickSizeOf,
  toGammaEvent,
  toGammaSeries,
  toVenueMarket,
} from "./gamma.js";

const ORIGIN = "https://gamma-api.polymarket.com";
const SERIES = { seriesId: "10192", eventSlugPrefix: "btc-updown-15m", intervalSec: 900 };
/** Window start of the event in `gamma-event-btc15m.json` (2026-09-25T22:45:00Z). */
const T0 = 1_790_376_300;

type Raw = Record<string, unknown>;
const eventRaw = (): Raw => parseJson(fixture("gamma-event-btc15m.json")) as Raw;
const btcMarketRaw = (): Raw => (eventRaw().markets as Raw[])[0];
const keysetRaw = (): { markets: Raw[]; next_cursor: string } =>
  parseJson(fixture("gamma-markets-keyset.json")) as never;

describe("toVenueMarket", () => {
  it("maps a recurring market (JSON-string arrays, tick, fee schedule in micros, window dates)", () => {
    const m = toVenueMarket(btcMarketRaw(), {
      eventSlug: "btc-updown-15m-1790376300",
      seriesSlug: "btc-up-or-down-15m",
    });
    expect(m).toEqual({
      conditionId: "0xf1f49a676dcd6ecf1bfa8de7c408a78251bf73687f769a1f9bd8a86fa108a2fa",
      question: "Bitcoin Up or Down - September 25, 6:45PM-7:00PM ET",
      slug: "btc-updown-15m-1790376300",
      eventSlug: "btc-updown-15m-1790376300",
      seriesSlug: "btc-up-or-down-15m",
      tokens: [
        {
          tokenId: "78559106519354657012765307015915334210695045196037283654423485046148311920808",
          outcome: "Up",
        },
        {
          tokenId: "48399337863267087542557837326609065176754768598680969797652096755621554568260",
          outcome: "Down",
        },
      ],
      negRisk: false,
      tickSize: "0.01",
      minOrderSize: 5_000_000n,
      acceptingOrders: true,
      closed: false,
      // eventStartTime (window start), not startDate (creation time 2026-09-24T22:53:54Z)
      startDate: T0 * 1000,
      endDate: Date.parse("2026-09-25T23:00:00Z"),
      feesEnabled: true,
      feeSchedule: { rate: 70_000n, exponent: 1, takerOnly: true, rebateRate: 200_000n },
      secondsDelay: 0,
    });
  });

  it("takes eventSlug / seriesSlug from the embedded events[0] and falls back to startDate", () => {
    const [a, b] = keysetRaw().markets.map((r) => toVenueMarket(r));
    expect(a).toMatchObject({
      slug: "xi-jinping-out-before-2027",
      eventSlug: "xi-jinping-out-before-2027",
      seriesSlug: "xi-jinping-out",
      tickSize: "0.001",
      startDate: Date.parse("2025-07-03T20:37:00.228Z"),
      feeSchedule: { rate: 40_000n, exponent: 1, takerOnly: true, rebateRate: 250_000n },
      tokens: [{ outcome: "Yes" }, { outcome: "No" }],
    });
    expect(b.negRisk).toBe(true);
  });

  it("accepts real arrays as well as JSON-string arrays", () => {
    const raw = { ...btcMarketRaw(), outcomes: ["Up", "Down"], clobTokenIds: ["1", "2"] };
    expect(toVenueMarket(raw).tokens).toEqual([
      { tokenId: "1", outcome: "Up" },
      { tokenId: "2", outcome: "Down" },
    ]);
  });

  it("keeps secondsDelay and defaults a missing feeSchedule to null", () => {
    const raw = { ...btcMarketRaw(), secondsDelay: 3, feeSchedule: null, feesEnabled: false };
    expect(toVenueMarket(raw)).toMatchObject({
      secondsDelay: 3,
      feeSchedule: null,
      feesEnabled: false,
    });
  });

  it.each<[string, Raw]>([
    ["a broken JSON array string", { clobTokenIds: '["1",' }],
    ["three tokens", { clobTokenIds: '["1","2","3"]' }],
    ["a non-decimal token id", { clobTokenIds: '["0x01","2"]' }],
    ["one outcome", { outcomes: '["Up"]' }],
    ["a tick outside TICK_SIZES", { orderPriceMinTickSize: "0.02" }],
    ["a zero tick", { orderPriceMinTickSize: 0 }],
    ["a missing tick (old closed markets)", { orderPriceMinTickSize: undefined }],
    ["a missing min size", { orderMinSize: undefined }],
    [
      "a fee rate beyond 6 decimals",
      { feeSchedule: { exponent: 1, rate: "0.0700001", takerOnly: true, rebateRate: "0.2" } },
    ],
    ["a fractional fee exponent", { feeSchedule: { exponent: 1.5, rate: "0.07", takerOnly: true, rebateRate: "0.2" } }],
    ["an unparsable end date", { endDate: "tomorrow" }],
    ["a bad conditionId", { conditionId: "0x1234" }],
  ])("rejects %s", (_name, patch) => {
    const raw: Raw = { ...btcMarketRaw(), ...patch };
    expect(() => toVenueMarket(raw)).toThrow(GammaFormatError);
    expect(() => toVenueMarket(raw)).toThrow(/btc-updown-15m-1790376300/);
  });

  it("never coerces money through floats: sizes and fees arrive as source text", () => {
    const raw = {
      ...btcMarketRaw(),
      orderMinSize: "0.000001",
      feeSchedule: { exponent: 2, rate: "0.25", takerOnly: false, rebateRate: 0 },
    };
    expect(toVenueMarket(raw)).toMatchObject({
      minOrderSize: 1n,
      feeSchedule: { rate: 250_000n, exponent: 2, takerOnly: false, rebateRate: 0n },
    });
  });
});

describe("tickSizeOf", () => {
  it.each([
    ["0.01", "0.01"],
    ["0.010", "0.01"],
    ["0.001", "0.001"],
    ["0.1", "0.1"],
    ["0.0001", "0.0001"],
    ["0.005", "0.005"],
  ])("%s → %s", (v, t) => expect(tickSizeOf(v)).toBe(t));

  it.each([["0.02"], ["0"], ["abc"], [null], ["0.00001"]])("rejects %s", (v) =>
    expect(() => tickSizeOf(v)).toThrow(GammaFormatError),
  );
});

describe("toGammaEvent / toGammaSeries", () => {
  it("maps an event with its series and window start", () => {
    const e = toGammaEvent(eventRaw());
    expect(e).toMatchObject({
      id: "1076446",
      slug: "btc-updown-15m-1790376300",
      seriesSlug: "btc-up-or-down-15m",
      seriesId: "10192",
      startTime: T0 * 1000,
      endDate: Date.parse("2026-09-25T23:00:00Z"),
      closed: false,
      negRisk: false,
    });
    expect(e.markets).toHaveLength(1);
    expect(e.markets[0]).toMatchObject({ eventSlug: e.slug, seriesSlug: "btc-up-or-down-15m" });
  });

  it("skips malformed markets through onMalformed, else throws", () => {
    const raw = eventRaw();
    raw.markets = [btcMarketRaw(), { ...btcMarketRaw(), slug: "bad", orderPriceMinTickSize: 0 }];
    expect(() => toGammaEvent(raw)).toThrow(/bad/);
    const skipped: string[] = [];
    const e = toGammaEvent(raw, (_r, err) => skipped.push(err.ref ?? ""));
    expect(e.markets.map((m) => m.slug)).toEqual(["btc-updown-15m-1790376300"]);
    expect(skipped).toEqual(["bad"]);
  });

  it("maps a series and derives its SeriesRef", () => {
    const s = toGammaSeries((parseJson(fixture("gamma-series.json")) as unknown[])[0]);
    expect(s).toMatchObject({
      id: "10192",
      slug: "btc-up-or-down-15m",
      recurrence: "15m",
      active: true,
      closed: false,
    });
    expect(s.events.map((e) => e.slug)).toEqual(["btc-updown-15m-1790371800", "btc-updown-15m-1790372700"]);
    expect(s.events[0].startTime).toBe(1_790_371_800_000);
    expect(seriesRefOf(s)).toEqual(SERIES);
  });

  it("returns no SeriesRef for non-timestamp slugs, misaligned starts or unknown recurrences", () => {
    const base = toGammaSeries((parseJson(fixture("gamma-series.json")) as unknown[])[0]);
    const withSlugs = (slugs: string[], recurrence = "15m") => ({
      ...base,
      recurrence,
      events: slugs.map((slug, i) => ({
        id: String(i),
        slug,
        startTime: null,
        endDate: null,
        closed: false,
      })),
    });
    expect(seriesRefOf(withSlugs(["bitcoin-up-or-down-september-25-7pm-et"], "1h"))).toBeNull();
    expect(seriesRefOf(withSlugs(["btc-updown-15m-1790376301"]))).toBeNull();
    expect(seriesRefOf(withSlugs(["btc-updown-15m-1790376300", "eth-updown-15m-1790376300"]))).toBeNull();
    expect(seriesRefOf(withSlugs(["btc-updown-15m-1790376300"], "daily"))).toBeNull();
    expect(seriesRefOf(withSlugs([]))).toBeNull();
    expect(seriesRefOf(withSlugs(["btc-updown-1h-1790373600"], "1h"))).toEqual({
      seriesId: "10192",
      eventSlugPrefix: "btc-updown-1h",
      intervalSec: 3600,
    });
  });
});

describe("series slug math", () => {
  it.each([
    [T0 - 900, T0], // first second of the previous window
    [T0 - 1, T0], // last second before the boundary
    [T0, T0 + 900], // exactly on the boundary: the window has started, the next one is due
    [T0 + 1, T0 + 900],
    [T0 + 899, T0 + 900],
  ])("nextWindowStart(%i, 900) = %i", (now, start) => expect(nextWindowStart(now, 900)).toBe(start));

  it("builds the event slug and rejects a bad interval", () => {
    expect(seriesEventSlug(SERIES, T0)).toBe("btc-updown-15m-1790376300");
    expect(nextWindowStart(3599, 3600)).toBe(3600);
    expect(() => nextWindowStart(1, 0)).toThrow(RangeError);
    expect(() => nextWindowStart(1, 1.5)).toThrow(RangeError);
  });
});

describe("GammaClient", () => {
  let http: MockHttp;
  let gamma: GammaClient;
  beforeEach(() => {
    http = mockHttp(ORIGIN, "gamma");
    gamma = new GammaClient(http.transport);
  });
  afterEach(async () => {
    http.agent.assertNoPendingInterceptors();
    await http.agent.close();
  });

  const eventsFixture = () => fixture("gamma-events-series.json");
  const notFound = { type: "not found error", error: "slug not found" };

  describe("nextSeriesMarket", () => {
    it("reads the next window by slug just before a boundary", async () => {
      http.on((u) => u.pathname === `/events/slug/btc-updown-15m-${T0}`, 200, fixture("gamma-event-btc15m.json"));
      const m = await gamma.nextSeriesMarket(SERIES, (T0 - 1) * 1000 + 999);
      expect(m).toMatchObject({ slug: `btc-updown-15m-${T0}`, startDate: T0 * 1000 });
    });

    it("moves to the following window exactly at the boundary", async () => {
      const second = (parseJson(eventsFixture()) as Raw[])[1];
      http.on((u) => u.pathname === `/events/slug/btc-updown-15m-${T0 + 900}`, 200, second);
      const m = await gamma.nextSeriesMarket(SERIES, T0 * 1000);
      expect(m?.slug).toBe(`btc-updown-15m-${T0 + 900}`);
    });

    it("falls back to /events?series_id when the slug is not found", async () => {
      http.on((u) => u.pathname === `/events/slug/btc-updown-15m-${T0 + 900}`, 404, notFound);
      http.on((u) => u.pathname === "/events", 200, eventsFixture());
      const m = await gamma.nextSeriesMarket(SERIES, T0 * 1000 + 5_000);
      // the first listed event (window T0) has already started; the next one is picked
      expect(m).toMatchObject({
        slug: `btc-updown-15m-${T0 + 900}`,
        conditionId: "0xb72db0a462c027d7a7c2ffba51626668a28bed9d21b17c940c9fc0800a71948b",
      });
      const q = new URL(http.seen[1], ORIGIN).searchParams;
      expect(Object.fromEntries(q)).toEqual({
        series_id: "10192",
        closed: "false",
        order: "endDate",
        ascending: "true",
        limit: "20",
      });
    });

    it("falls back when the event exists without markets, and returns null when nothing matches", async () => {
      http.on((u) => u.pathname.startsWith("/events/slug/"), 200, { ...eventRaw(), markets: [] });
      http.on((u) => u.pathname === "/events", 200, eventsFixture());
      expect(await gamma.nextSeriesMarket(SERIES, (T0 + 900) * 1000)).toBeNull();
    });

    it("uses the market endDate in the fallback when the event has no startTime", async () => {
      const events = (parseJson(eventsFixture()) as Raw[]).map((e) => ({ ...e, startTime: null }));
      http.on((u) => u.pathname.startsWith("/events/slug/"), 404, notFound);
      http.on((u) => u.pathname === "/events", 200, events);
      expect((await gamma.nextSeriesMarket(SERIES, T0 * 1000))?.slug).toBe(`btc-updown-15m-${T0 + 900}`);
    });
  });

  describe("keyset pagination", () => {
    it("follows next_cursor until a page without one, clamping the page size to 100", async () => {
      const page1 = fixture("gamma-markets-keyset.json");
      const { next_cursor: cursor } = keysetRaw();
      const page2 = {
        markets: [
          {
            ...btcMarketRaw(),
            events: [{ slug: "btc-updown-15m-1790376300", seriesSlug: "btc-up-or-down-15m" }],
          },
        ],
        next_cursor: "c2",
      };
      http.on((u) => u.pathname === "/markets/keyset" && !u.searchParams.has("after_cursor"), 200, page1);
      http.on((u) => u.searchParams.get("after_cursor") === cursor, 200, page2);
      http.on((u) => u.searchParams.get("after_cursor") === "c2", 200, { markets: [] });
      const out = [];
      for await (const m of gamma.marketsKeyset({ closed: false }, { pageSize: 500 })) out.push(m);
      expect(out.map((m) => m.slug)).toEqual([
        "xi-jinping-out-before-2027",
        "will-gavin-newsom-win-the-2028-democratic-presidential-nomination-568",
        "btc-updown-15m-1790376300",
      ]);
      expect(out[2].seriesSlug).toBe("btc-up-or-down-15m");
      expect(http.seen).toHaveLength(3);
      for (const p of http.seen) expect(new URL(p, ORIGIN).searchParams.get("limit")).toBe(String(GAMMA_PAGE_MAX));
      expect(new URL(http.seen[0], ORIGIN).searchParams.get("closed")).toBe("false");
    });

    it("stops at max without fetching further pages", async () => {
      http.on((u) => u.pathname === "/markets/keyset", 200, fixture("gamma-markets-keyset.json"));
      const out = [];
      for await (const m of gamma.marketsKeyset({}, { max: 1 })) out.push(m);
      expect(out).toHaveLength(1);
      expect(http.seen).toHaveLength(1);
    });

    it("rejects a repeated cursor and a response without the list", async () => {
      http.on((u) => u.pathname === "/events/keyset", 200, { events: [eventRaw()], next_cursor: "same" }, 2);
      const drain = async () => {
        for await (const _ of gamma.eventsKeyset()) void _;
      };
      await expect(drain()).rejects.toThrow(/cursor repeated/);
      http.on((u) => u.pathname === "/markets/keyset", 200, { data: [] });
      await expect(gamma.marketsKeyset().next()).rejects.toThrow(/without a "markets" array/);
    });

    it("skips malformed items with onMalformed", async () => {
      const bad = {
        ...btcMarketRaw(),
        slug: "old-closed",
        orderPriceMinTickSize: undefined,
        orderMinSize: undefined,
      };
      http.on((u) => u.pathname === "/markets/keyset", 200, { markets: [bad, btcMarketRaw()] });
      const skipped: unknown[] = [];
      const lenient = new GammaClient(http.transport, { onMalformed: (r) => skipped.push(r) });
      const out = [];
      for await (const m of lenient.marketsKeyset()) out.push(m.slug);
      expect(out).toEqual(["btc-updown-15m-1790376300"]);
      expect(skipped).toHaveLength(1);
    });
  });

  describe("markets(query)", () => {
    it("sends repeated slug / condition_ids keys and caps the total with limit", async () => {
      http.on((u) => u.pathname === "/markets/keyset", 200, fixture("gamma-markets-keyset.json"));
      const out = [];
      for await (const m of gamma.markets({
        slugs: ["a", "b"],
        conditionIds: ["0x01"],
        closed: false,
        limit: 1,
      }))
        out.push(m);
      expect(out).toHaveLength(1);
      const q = new URL(http.seen[0], ORIGIN).searchParams;
      expect(q.getAll("slug")).toEqual(["a", "b"]);
      expect(q.getAll("condition_ids")).toEqual(["0x01"]);
      expect(q.get("limit")).toBe("1");
    });

    it("looks a condition id up among open and then closed markets when closed is omitted", async () => {
      const closedOne: Raw = { ...btcMarketRaw(), closed: true };
      http.on((u) => u.pathname === "/markets/keyset" && u.searchParams.get("closed") === "false", 200, {
        markets: [],
      });
      http.on((u) => u.pathname === "/markets/keyset" && u.searchParams.get("closed") === "true", 200, {
        markets: [closedOne],
      });
      const out = [];
      for await (const m of gamma.markets({ conditionIds: [closedOne.conditionId as string], limit: 1 })) out.push(m);
      expect(out.map((m) => m.closed)).toEqual([true]);
      expect(http.seen.map((p) => new URL(p, ORIGIN).searchParams.get("closed"))).toEqual(["false", "true"]);
    });

    it("stops after the open markets once limit is reached", async () => {
      http.on((u) => u.pathname === "/markets/keyset", 200, fixture("gamma-markets-keyset.json"));
      const out = [];
      for await (const m of gamma.markets({ conditionIds: ["0x01"], limit: 1 })) out.push(m);
      expect(out).toHaveLength(1);
      expect(http.seen).toHaveLength(1);
    });

    it("reads an event's markets for eventSlug and filters them", async () => {
      http.on((u) => u.pathname === `/events/slug/btc-updown-15m-${T0}`, 200, fixture("gamma-event-btc15m.json"), 2);
      const all = [];
      for await (const m of gamma.markets({ eventSlug: `btc-updown-15m-${T0}` })) all.push(m);
      expect(all).toHaveLength(1);
      const none = [];
      for await (const m of gamma.markets({ eventSlug: `btc-updown-15m-${T0}`, closed: true })) none.push(m);
      expect(none).toHaveLength(0);
    });
  });

  it("returns null on 404 and parses /series", async () => {
    http.on((u) => u.pathname === "/markets/slug/nope", 404, notFound);
    http.on((u) => u.pathname === "/series/999", 404, notFound);
    http.on(
      (u) => u.pathname === "/series" && u.searchParams.get("slug") === "btc-up-or-down-15m",
      200,
      fixture("gamma-series.json"),
    );
    http.on((u) => u.pathname === "/markets/slug/btc-updown-15m-1790376300", 200, btcMarketRaw());
    expect(await gamma.marketBySlug("nope")).toBeNull();
    expect(await gamma.seriesById("999")).toBeNull();
    expect((await gamma.series("btc-up-or-down-15m"))?.id).toBe("10192");
    expect((await gamma.marketBySlug("btc-updown-15m-1790376300"))?.tickSize).toBe("0.01");
  });

  it("throws a VenueError on other HTTP errors", async () => {
    http.on((u) => u.pathname === "/markets/slug/x", 500, { error: "boom" });
    await expect(gamma.marketBySlug("x")).rejects.toMatchObject({ name: "VenueError" });
  });
});
