import { readFileSync } from "node:fs";
import { parseDec } from "@astra/shared";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { BinanceFeed, binanceStreamUrl, type BinanceBookTicker } from "../../feeds/binance.js";
import { POLYBOLT_BTC, PolyboltClient, type PolyboltPrice } from "../../feeds/polybolt.js";
import { venueMetrics } from "../../metrics.js";
import { GammaClient, seriesRefOf } from "../../polymarket/gamma.js";
import {
  L2Book,
  MarketWs,
  parseBookSnapshot,
  type LastTradePriceEvent,
  type MarketResolvedEvent,
  type NewMarketEvent,
  type TickSizeChangeEvent,
} from "../../polymarket/market-ws.js";
import { HttpTransport } from "../../transport.js";
import type { OrderBookSnapshot } from "../../types.js";
import { sleep, waitFor } from "../../ws/test-server.js";
import { FIXTURE_IDENTITIES } from "../../../scripts/sim-fixture-identities.js";
import { generateSimSession, SIM_SERIES, type SimSession } from "./generate.js";
import { parseReplay, rebaseMsg, toNdjson, type ReplayRecord } from "./records.js";
import { startReplayServer, type ReplayServer, type ReplayServerOptions } from "./server.js";

const CREDS = { apiKey: "k", secret: "c2VjcmV0", passphrase: "p" };
const FIXTURE = new URL("../../../../../../fixtures/sim-basic.ndjson", import.meta.url);

/** The committed fixture (`gen-sim-fixture.ts`: seed 1, the demo strategies' market ids). */
const session: SimSession = generateSimSession({ seed: 1, identities: FIXTURE_IDENTITIES });
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

async function replay(o: ReplayServerOptions): Promise<ReplayServer> {
  const r = await startReplayServer(o);
  closers.push(() => r.close());
  return r;
}

function track<T extends { close(): Promise<void> }>(c: T): T {
  closers.push(() => c.close());
  return c;
}

/** The final books of the session, replayed offline. */
function finalBooks(records: readonly ReplayRecord[]): Map<string, L2Book> {
  const books = new Map<string, L2Book>();
  for (const r of records) {
    if (r.source !== "market") continue;
    for (const m of (Array.isArray(r.msg) ? r.msg : [r.msg]) as Record<string, unknown>[]) {
      if (m.event_type === "book") {
        const s = parseBookSnapshot(m);
        const b = new L2Book();
        b.replace(s.bids, s.asks);
        books.set(s.assetId, b);
      } else if (m.event_type === "price_change") {
        for (const c of m.price_changes as Record<string, string>[]) {
          books.get(c.asset_id!)!.set(c.side as "BUY" | "SELL", parseDec(c.price!), parseDec(c.size!));
        }
      }
    }
  }
  return books;
}

const marketEvents = (type: string) =>
  session.records
    .filter((r) => r.source === "market")
    .flatMap((r) => (Array.isArray(r.msg) ? r.msg : [r.msg]) as Record<string, unknown>[])
    .filter((m) => m.event_type === type);

describe("records", () => {
  it("parses NDJSON in time order and rejects malformed lines", () => {
    const text =
      '{"t":2,"source":"binance","msg":1}\n\n{"t":1,"source":"market","msg":2}\n{"t":2,"source":"gamma","msg":3}\n';
    expect(parseReplay(text).map((r) => r.msg)).toEqual([2, 1, 3]);
    expect(() => parseReplay('{"t":1,"source":"x","msg":1}')).toThrow(/line 1: bad source/);
    expect(() => parseReplay("{}\nnope")).toThrow(/line 1: missing t/);
  });

  it("rebases time fields, ISO dates and slug suffixes; shifts Binance ids", () => {
    const rb = { time: (ms: number) => ms + 60_000, slugShiftSec: 900, idShift: 10n };
    expect(rebaseMsg("market", { timestamp: "1790376300000", price: "0.5" }, rb)).toEqual({
      timestamp: "1790376360000",
      price: "0.5",
    });
    expect(rebaseMsg("market", { event_type: "market_resolved", timestamp: "1790376300" }, rb)).toEqual({
      event_type: "market_resolved",
      timestamp: "1790376360",
    });
    expect(
      rebaseMsg(
        "gamma",
        {
          type: "event",
          data: {
            slug: "btc-updown-15m-1790376300",
            endDate: "2026-09-25T23:00:00Z",
            endDateIso: "2026-09-25",
            markets: [{ slug: "sim-x", question: "q-1790376300" }],
          },
        },
        rb,
      ),
    ).toEqual({
      type: "event",
      data: {
        slug: "btc-updown-15m-1790377200",
        endDate: "2026-09-25T23:01:00.000Z",
        endDateIso: "2026-09-25",
        markets: [{ slug: "sim-x", question: "q-1790376300" }],
      },
    });
    expect(
      rebaseMsg(
        "polybolt",
        { ts: 1790376300000, payload: { timestamp: 1790376300000, value: 5, data: [{ timestamp: 1790376299000 }] } },
        rb,
      ),
    ).toEqual({
      ts: 1790376360000,
      payload: { timestamp: 1790376360000, value: 5, data: [{ timestamp: 1790376359000 }] },
    });
    expect(
      rebaseMsg("binance", { stream: "btcusdt@bookTicker", data: { u: 5, s: "BTCUSDT", b: "1", a: "2" } }, rb),
    ).toEqual({ stream: "btcusdt@bookTicker", data: { u: 15, s: "BTCUSDT", b: "1", a: "2" } });
    expect(rebaseMsg("binance", { e: "aggTrade", a: 7, p: "1", T: 1790376300000 }, rb)).toEqual({
      e: "aggTrade",
      a: 17,
      p: "1",
      T: 1790376360000,
    });
  });
});

describe("generateSimSession", () => {
  it("is deterministic and matches the committed fixture", () => {
    expect(toNdjson(generateSimSession({ seed: 1, identities: FIXTURE_IDENTITIES }).records)).toBe(
      toNdjson(session.records),
    );
    expect(toNdjson(generateSimSession({ seed: 2, identities: FIXTURE_IDENTITIES }).records)).not.toBe(
      toNdjson(session.records),
    );
    expect(readFileSync(FIXTURE, "utf8")).toBe(toNdjson(session.records));
  });

  it("covers the series rollover, resolution, a liquid market, a favourite and both feeds", () => {
    const { markets: m, boundaryMs: B } = session;
    expect(session.endMs - session.startMs).toBe(240_040);
    expect([m.btcPrev.slug, m.btcNext.slug, m.btcLater.slug]).toEqual(
      [1790375400, 1790376300, 1790377200].map((s) => `${SIM_SERIES.eventSlugPrefix}-${s}`),
    );
    expect(m.btcPrev.endMs).toBe(B);
    expect(m.btcNext.startMs).toBe(B);
    expect(m.btcPrev.winner).toBe(m.btcPrev.tokens[0]);
    expect(m.fav.winner).toBe(m.fav.tokens[0]);
    expect(marketEvents("market_resolved").map((e) => e.market)).toEqual([m.btcPrev.conditionId, m.fav.conditionId]);
    expect(marketEvents("new_market").map((e) => e.slug)).toEqual([m.btcLater.slug]);
    expect(marketEvents("tick_size_change")).toHaveLength(2);
    const channels = new Set(
      session.records.filter((r) => r.source === "polybolt").map((r) => (r.msg as { channel: string }).channel),
    );
    expect(channels).toEqual(new Set(["price.crypto", "price.crypto.twap"]));
    expect(session.records.filter((r) => r.source === "binance").length).toBeGreaterThan(400);
    // Sweeps: one taker order filling at two or more price levels at the same instant.
    const trades = marketEvents("last_trade_price");
    const perTaker = new Map<string, Set<string>>();
    for (const t of trades)
      perTaker.set(
        `${String(t.asset_id)}@${String(t.timestamp)}`,
        (perTaker.get(`${String(t.asset_id)}@${String(t.timestamp)}`) ?? new Set()).add(String(t.price)),
      );
    const sweeps = [...perTaker.entries()].filter(([, p]) => p.size >= 2).map(([k]) => k.split("@")[0]);
    for (const x of [m.mm, m.fav]) expect(sweeps.some((a) => x.tokens.includes(a!))).toBe(true);
    // Both tokens trade in the liquid market.
    for (const tok of m.mm.tokens) expect(trades.some((t) => t.asset_id === tok)).toBe(true);
  });
});

describe("replay server", () => {
  it(
    "plays the session to MarketWs: snapshots on subscribe, consistent deltas, trades, custom events",
    { timeout: 20_000 },
    async () => {
      const r = await replay({ records: session.records, speed: 100 });
      const { mm, fav, btcPrev, btcNext } = session.markets;
      const assets = [mm, fav, btcPrev, btcNext].flatMap((x) => x.tokens);
      const oos: string[] = [];
      const trades: LastTradePriceEvent[] = [];
      const resolved: MarketResolvedEvent[] = [];
      const listed: NewMarketEvent[] = [];
      const ticks: TickSizeChangeEvent[] = [];
      const first = new Map<string, OrderBookSnapshot>();
      const ws = track(
        new MarketWs({
          url: r.marketWsUrl,
          snapshotGraceMs: 2_000,
          onOutOfSync: (id) => oos.push(id),
          onBook: (s) => void (first.has(s.assetId) || first.set(s.assetId, s)),
          onLastTradePrice: (e) => trades.push(e),
          onMarketResolved: (e) => resolved.push(e),
          onNewMarket: (e) => listed.push(e),
          onTickSizeChange: (e) => ticks.push(e),
        }),
      );
      ws.subscribe(assets);
      await waitFor(() => assets.every((a) => ws.isSynced(a)), 2_000, "snapshots");
      await r.finished;
      await sleep(50);
      expect(oos).toEqual([]);
      const want = finalBooks(session.records);
      for (const a of assets) {
        const got = ws.snapshot(a)!;
        expect(got.bids).toEqual(want.get(a)!.levels("BUY"));
        expect(got.asks).toEqual(want.get(a)!.levels("SELL"));
      }
      expect(first.get(mm.tokens[0])!.tickSize).toBe("0.01");
      expect(ticks.map((t) => t.newTickSize)).toEqual(["0.001", "0.001"]);
      expect(resolved.map((e) => e.winningAssetId)).toEqual([btcPrev.tokens[0], fav.tokens[0]]);
      expect(listed.map((e) => e.conditionId)).toEqual([session.markets.btcLater.conditionId]);
      // Only subscribed assets; times on the wall clock.
      expect(trades.length).toBeGreaterThan(100);
      expect(trades.every((t) => assets.includes(t.assetId))).toBe(true);
      const now = Date.now();
      expect(trades.every((t) => t.timestamp! > now - 10_000 && t.timestamp! <= now)).toBe(true);
      expect(r.toWall(session.boundaryMs) - r.toWall(session.startMs)).toBe(1_200);
    },
  );

  it("market channel: PONG, unsubscribe, GET /book", async () => {
    const recs: ReplayRecord[] = session.records.filter((x) => x.t === session.startMs);
    const r = await replay({ records: recs });
    await r.finished;
    const ws = new WebSocket(r.marketWsUrl);
    closers.push(async () => ws.close());
    const msgs: string[] = [];
    ws.on("message", (d) => msgs.push(d.toString()));
    await new Promise((res) => ws.once("open", res));
    const [up, down] = session.markets.mm.tokens;
    ws.send(JSON.stringify({ assets_ids: [up], type: "market", custom_feature_enabled: true }));
    ws.send("PING");
    await waitFor(() => msgs.length >= 2);
    const snaps = JSON.parse(msgs[0]!) as Record<string, unknown>[];
    expect(snaps.map((s) => s.asset_id)).toEqual([up]);
    expect(msgs[1]).toBe("PONG");
    ws.send(JSON.stringify({ operation: "subscribe", assets_ids: [up, down] }));
    await waitFor(() => msgs.length >= 3);
    expect((JSON.parse(msgs[2]!) as Record<string, unknown>[]).map((s) => s.asset_id)).toEqual([down]);
    const res = await fetch(`${r.url}/book?token_id=${down}`);
    const book = (await res.json()) as Record<string, unknown>;
    expect(parseBookSnapshot(book).bids).toEqual(
      parseBookSnapshot(snaps[0]!).asks.map((l) => ({ price: 1_000_000n - l.price, size: l.size })),
    );
    expect((await fetch(`${r.url}/book?token_id=1`)).status).toBe(404);
  });

  it("PolyBolt: auth, subscribe snapshot, dense seq; a bad key stops the client", { timeout: 15_000 }, async () => {
    const r = await replay({ records: session.records, speed: 100 });
    const prices: PolyboltPrice[] = [];
    const gaps: string[] = [];
    const c = track(
      new PolyboltClient({
        url: r.polyboltUrl,
        credentials: CREDS,
        onPrice: (p) => prices.push(p),
        onGap: (ch) => gaps.push(ch),
      }),
    );
    c.subscribeBtc();
    await waitFor(() => prices.filter((p) => !p.snapshot).length >= 20, 5_000, "updates");
    const snaps = prices.filter((p) => p.snapshot);
    expect(snaps.map((p) => p.channel).sort()).toEqual(POLYBOLT_BTC.map((s) => s.channel).sort());
    expect(snaps[0]!.history.length).toBeGreaterThanOrEqual(60);
    expect(gaps).toEqual([]);
    const spot = prices.filter((p) => p.channel === "price.crypto");
    for (let i = 1; i < spot.length; i++) expect(spot[i]!.seq).toBe(spot[i - 1]!.seq + 1);
    const twap = prices.find((p) => p.channel === "price.crypto.twap" && !p.snapshot)!;
    expect(twap.windowSeconds).toBe(60);
    expect(twap.value).toBeGreaterThan(90_000n * 10n ** 8n);
    expect(Math.abs(spot[spot.length - 1]!.timestamp - Date.now())).toBeLessThan(2_000);

    const stopped: string[] = [];
    track(
      new PolyboltClient({
        url: r.polyboltUrl,
        credentials: { ...CREDS, apiKey: "" },
        onStopped: (_, reason) => stopped.push(reason),
      }),
    ).subscribeBtc();
    await waitFor(() => stopped.length > 0);
    expect(stopped).toEqual(["auth_invalid"]);
  });

  it("Binance: combined stream through BinanceFeed and raw /ws SUBSCRIBE", async () => {
    const r = await replay({ records: session.records, speed: 100 });
    const got: BinanceBookTicker[] = [];
    const feed = track(new BinanceFeed({ url: r.binanceUrl, onBookTicker: (t) => got.push(t) }));
    feed.subscribe("btcusdt");
    await waitFor(() => got.length >= 10, 3_000, "tickers");
    expect(binanceStreamUrl(r.binanceUrl, ["btcusdt@bookTicker"])).toBe(
      `${r.binanceUrl.replace(/\/ws$/, "/stream")}?streams=btcusdt@bookTicker`,
    );
    expect(got.every((t) => t.symbol === "BTCUSDT" && t.askPrice > t.bidPrice)).toBe(true);

    const ws = new WebSocket(r.binanceUrl);
    closers.push(async () => ws.close());
    const msgs: Record<string, unknown>[] = [];
    ws.on("message", (d) => msgs.push(JSON.parse(d.toString()) as Record<string, unknown>));
    await new Promise((res) => ws.once("open", res));
    ws.send(JSON.stringify({ method: "SUBSCRIBE", params: ["btcusdt@bookTicker"], id: 7 }));
    await waitFor(() => msgs.length >= 3);
    expect(msgs[0]).toEqual({ result: null, id: 7 });
    expect(msgs[1]).toMatchObject({ s: "BTCUSDT" });
    expect(msgs[1]!.stream).toBeUndefined();
  });

  it("loops with increasing Binance ids", async () => {
    const recs: ReplayRecord[] = [0, 10, 20].map((t, i) => ({
      t: 1_000 + t,
      source: "binance",
      msg: { stream: "btcusdt@bookTicker", data: { u: 100 + i, s: "BTCUSDT", b: "1.00", B: "1", a: "1.01", A: "1" } },
    }));
    const r = await replay({ records: recs, loop: true, loopGapMs: 5 });
    const got: bigint[] = [];
    const feed = track(new BinanceFeed({ url: r.binanceUrl, onBookTicker: (t) => got.push(t.updateId) }));
    feed.subscribe("btcusdt");
    await waitFor(() => r.status().iteration >= 3 && got.length >= 6, 3_000, "loops");
    expect(got.some((u) => u > 200n)).toBe(true);
    expect([...got].sort((a, b) => (a < b ? -1 : 1))).toEqual(got);
  });

  it("Gamma: series, events, keyset paging and resolution through GammaClient", { timeout: 15_000 }, async () => {
    const r = await replay({ records: session.records, speed: 100 });
    const transport = track(new HttpTransport({ origin: r.gammaUrl, service: "gamma", metrics: venueMetrics() }));
    const gamma = new GammaClient(transport);
    const shift = r.slugShiftSec();
    expect(shift % 900).toBe(0);
    const slug = (m: { slug: string }) => m.slug.replace(/-(\d+)$/, (_, s: string) => `-${Number(s) + shift}`);
    const { btcPrev, btcNext, btcLater, mm, fav } = session.markets;

    const series = (await gamma.series(SIM_SERIES.slug))!;
    expect(series.events.map((e) => e.slug)).toEqual([slug(btcPrev), slug(btcNext)]);
    expect(seriesRefOf(series)).toEqual({
      seriesId: SIM_SERIES.id,
      eventSlugPrefix: SIM_SERIES.eventSlugPrefix,
      intervalSec: 900,
    });
    const prev = (await gamma.marketBySlug(slug(btcPrev)))!;
    expect(prev).toMatchObject({
      conditionId: btcPrev.conditionId,
      seriesSlug: SIM_SERIES.slug,
      closed: false,
      feesEnabled: true,
      tickSize: "0.01",
    });
    expect(prev.endDate).toBe(r.toWall(btcPrev.endMs));
    expect(await gamma.eventBySlug(slug(btcLater))).toBeNull();
    expect(await gamma.marketBySlug("nope")).toBeNull();

    await r.finished;
    const after = (await gamma.series(SIM_SERIES.slug))!;
    expect(after.events.map((e) => [e.slug, e.closed])).toEqual([
      [slug(btcPrev), true],
      [slug(btcNext), false],
      [slug(btcLater), false],
    ]);
    const open = await gamma.events({
      series_id: SIM_SERIES.id,
      closed: false,
      order: "endDate",
      ascending: true,
      limit: 10,
    });
    expect(open.map((e) => e.markets[0]!.conditionId)).toEqual([btcNext.conditionId, btcLater.conditionId]);
    expect((await gamma.eventBySlug(slug(btcPrev)))!.markets[0]).toMatchObject({
      closed: true,
      acceptingOrders: false,
    });
    expect((await gamma.marketBySlug(fav.slug))!).toMatchObject({ closed: true, tickSize: "0.001" });
    const all: string[] = [];
    for await (const m of gamma.marketsKeyset({}, { pageSize: 2 })) all.push(m.conditionId);
    expect(all.sort()).toEqual([btcPrev, btcNext, btcLater, mm, fav].map((m) => m.conditionId).sort());
    const openMm: string[] = [];
    for await (const m of gamma.markets({ slugs: [mm.slug, fav.slug], closed: false })) openMm.push(m.slug);
    expect(openMm).toEqual([mm.slug]);
  });

  it("aligned mode keeps slugs on the wall-clock grid; series lookup finds the next window", async () => {
    // Aligned to an hour ago: every record is already due, so the session plays through at once.
    const r = await replay({ records: session.records, alignSec: 900, startAt: Date.now() - 3_600_000 });
    await r.finished;
    expect(r.slugShiftSec() % 900).toBe(0);
    expect(r.toWall(session.boundaryMs) % 900_000).toBe(0);
    expect(r.toWall(session.boundaryMs)).toBeLessThan(Date.now() - 3_600_000 + 900_000);
    const transport = track(new HttpTransport({ origin: r.gammaUrl, service: "gamma", metrics: venueMetrics() }));
    const gamma = new GammaClient(transport);
    const ref = seriesRefOf((await gamma.series(SIM_SERIES.slug))!)!;
    const { btcNext, btcLater } = session.markets;
    const next = (await gamma.nextSeriesMarket(ref, r.toWall(session.boundaryMs - 60_000)))!;
    expect(next).toMatchObject({ conditionId: btcNext.conditionId, startDate: r.toWall(session.boundaryMs) });
    expect((await gamma.nextSeriesMarket(ref, r.toWall(session.boundaryMs + 1_000)))!.conditionId).toBe(
      btcLater.conditionId,
    );
  });
});
