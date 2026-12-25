import { afterEach, describe, expect, it, vi } from "vitest";
import type { BinanceFeedOptions } from "../../venues/feeds/binance.js";
import type { PolyboltFilter, PolyboltOptions, PolyboltPrice } from "../../venues/feeds/polybolt.js";
import { captureLogger, TestWsServer, waitFor } from "../../venues/ws/test-server.js";
import type { FeedListener, FeedValue } from "../ports.js";
import { feedSymbol, ReferenceFeedHub, type BinanceLike, type FeedHubOptions, type PolyboltLike } from "./feeds.js";

const creds = { apiKey: "k-test-77aa", secret: "c2VjcmV0LXBi", passphrase: "pp-test-31bc" };

class FakePolybolt implements PolyboltLike {
  subs: [string, PolyboltFilter][] = [];
  unsubs: [string, PolyboltFilter][] = [];
  closed = false;
  constructor(readonly opts: PolyboltOptions) {}
  subscribe(channel: string, filter: PolyboltFilter): string {
    this.subs.push([channel, filter]);
    return `${channel}:${JSON.stringify(filter)}`;
  }
  unsubscribe(channel: string, filter: PolyboltFilter): void {
    this.unsubs.push([channel, filter]);
  }
  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
  price(key: string, value: bigint, timestamp: number): void {
    this.opts.onPrice!({ key, value, timestamp } as PolyboltPrice);
  }
}

class FakeBinance implements BinanceLike {
  subs: [string, string | undefined][] = [];
  unsubs: [string, string | undefined][] = [];
  constructor(readonly opts: BinanceFeedOptions) {}
  subscribe(symbol: string, kind?: "bookTicker" | "aggTrade"): void {
    this.subs.push([symbol, kind]);
  }
  unsubscribe(symbol: string, kind?: "bookTicker" | "aggTrade"): void {
    this.unsubs.push([symbol, kind]);
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

interface Rec extends FeedListener {
  feeds: FeedValue[];
  values: bigint[];
  stale: [string, string, boolean][];
}

function recorder(): Rec {
  const r: Rec = {
    feeds: [],
    values: [],
    stale: [],
    onFeed: (v) => {
      r.feeds.push(v);
      r.values.push(v.value);
    },
    onStale: (source, symbol, stale) => r.stale.push([source, symbol, stale]),
  };
  return r;
}

const hubs: ReferenceFeedHub[] = [];
afterEach(async () => {
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

function make(over: Partial<FeedHubOptions> = {}) {
  let pb!: FakePolybolt;
  let bn!: FakeBinance;
  const h = new ReferenceFeedHub({
    polybolt: { url: "ws://polybolt.test", credentials: creds },
    binance: {},
    clock: { now: () => 1_790_000_000_000, mono: () => 0n },
    createPolybolt: (o) => (pb = new FakePolybolt(o)),
    createBinance: (o) => (bn = new FakeBinance(o)),
    ...over,
  });
  hubs.push(h);
  const rec = recorder();
  h.addListener(rec);
  return { h, rec, pb, bn };
}

describe("ReferenceFeedHub", () => {
  it("normalises symbols per source", () => {
    expect(feedSymbol("binance/bookTicker", "btcusdt")).toBe("BTCUSDT");
    expect(feedSymbol("polybolt/price.crypto", "BTCUSD")).toBe("btcusd");
  });

  it("ref-counts interest: one upstream subscribe, unsubscribe on the last release", () => {
    const { h, pb, bn } = make();
    h.retain("polybolt/price.crypto", "btcusd");
    h.retain("polybolt/price.crypto", "BTCUSD");
    h.retain("polybolt/price.crypto.twap", "btcusd");
    h.retain("binance/bookTicker", "btcusdt");
    expect(pb.subs).toEqual([]); // nothing before start
    h.start();
    expect(pb.subs).toEqual([
      ["price.crypto", { symbol: "btcusd" }],
      ["price.crypto.twap", { symbol: "btcusd", window_seconds: 60 }],
    ]);
    expect(bn.subs).toEqual([["BTCUSDT", "bookTicker"]]);
    expect(h.refs("polybolt/price.crypto", "btcusd")).toBe(2);

    h.release("polybolt/price.crypto", "btcusd");
    expect(pb.unsubs).toEqual([]);
    h.release("polybolt/price.crypto", "btcusd");
    h.release("polybolt/price.crypto", "btcusd"); // extra release is a no-op
    expect(pb.unsubs).toEqual([["price.crypto", { symbol: "btcusd" }]]);
    expect(h.refs("polybolt/price.crypto", "btcusd")).toBe(0);

    h.retain("binance/aggTrade", "ETHUSDT");
    expect(bn.subs.at(-1)).toEqual(["ETHUSDT", "aggTrade"]);
    expect(() => h.retain("coinbase/ticker", "btcusd")).toThrow(/Unknown feed source/);
  });

  it("passes PolyBolt values through at 8 dp and reuses one FeedValue per key", () => {
    const { h, rec, pb } = make();
    h.retain("polybolt/price.crypto", "btcusd");
    h.start();
    expect(h.isStale("polybolt/price.crypto", "btcusd")).toBe(true);
    const key = 'price.crypto:{"symbol":"btcusd"}';
    pb.price(key, 11_234_512_345_678n, 1_789_999_999_500);
    pb.price(key, 11_234_600_000_000n, 1_789_999_999_900);
    pb.price("unknown", 1n, 0);
    expect(rec.values).toEqual([11_234_512_345_678n, 11_234_600_000_000n]);
    expect(rec.feeds[0]).toBe(rec.feeds[1]);
    const v = h.get("polybolt/price.crypto", "BTCUSD")!;
    expect(v).toEqual({
      source: "polybolt/price.crypto",
      symbol: "btcusd",
      value: 11_234_600_000_000n,
      ts: 1_789_999_999_900,
      receivedAt: 1_790_000_000_000,
      stale: false,
    });
    // The first value clears the initial staleness.
    expect(rec.stale).toEqual([["polybolt/price.crypto", "btcusd", false]]);

    pb.opts.onStale!([key], true);
    pb.opts.onStale!([key], true);
    expect(h.isStale("polybolt/price.crypto", "btcusd")).toBe(true);
    expect(v.stale).toBe(true);
    expect(rec.stale).toHaveLength(2);
    pb.opts.onStale!([key], false);
    expect(rec.stale.at(-1)).toEqual(["polybolt/price.crypto", "btcusd", false]);
  });

  it("converts Binance bookTicker to the half-even mid and aggTrade to the trade price", () => {
    const { h, rec, bn } = make();
    h.retain("binance/bookTicker", "btcusdt");
    h.retain("binance/aggTrade", "btcusdt");
    h.start();
    const t = { symbol: "BTCUSDT", updateId: 1n, bidQty: 1n, askQty: 1n, receivedAt: 1_790_000_000_100 };
    bn.opts.onBookTicker!({ ...t, bidPrice: 8_408_305_000_000n, askPrice: 8_408_306_000_001n });
    expect(h.get("binance/bookTicker", "BTCUSDT")).toMatchObject({ value: 8_408_305_500_000n, ts: 1_790_000_000_100 });
    bn.opts.onBookTicker!({ ...t, bidPrice: 1n, askPrice: 2n }); // 1.5 → 2
    bn.opts.onBookTicker!({ ...t, bidPrice: 3n, askPrice: 4n }); // 3.5 → 4
    bn.opts.onBookTicker!({ ...t, bidPrice: 0n, askPrice: 7n }); // one side only
    bn.opts.onBookTicker!({ ...t, bidPrice: 0n, askPrice: 0n }); // nothing → ignored
    bn.opts.onAggTrade!({
      symbol: "BTCUSDT",
      aggId: 1n,
      price: 8_408_306_000_000n,
      qty: 1n,
      tradeTime: 1_789_999_999_000,
      eventTime: 0,
      buyerIsMaker: false,
      receivedAt: 1_790_000_000_200,
    });
    expect(rec.values).toEqual([8_408_305_500_000n, 2n, 4n, 7n, 8_408_306_000_000n]);
    expect(h.get("binance/aggTrade", "btcusdt")).toMatchObject({
      ts: 1_789_999_999_000,
      receivedAt: 1_790_000_000_200,
    });

    // Binance reports staleness per symbol (lower case): both live kinds follow it.
    bn.opts.onStale!(["btcusdt"], true);
    expect(h.isStale("binance/bookTicker", "BTCUSDT")).toBe(true);
    expect(h.isStale("binance/aggTrade", "BTCUSDT")).toBe(true);
    expect(rec.stale.filter((s) => s[2])).toEqual([
      ["binance/bookTicker", "BTCUSDT", true],
      ["binance/aggTrade", "BTCUSDT", true],
    ]);
  });

  it("keeps the last value after the last release but stops notifying", () => {
    const { h, rec, pb } = make();
    h.retain("polybolt/price.crypto", "ethusd");
    h.start();
    const key = 'price.crypto:{"symbol":"ethusd"}';
    pb.price(key, 400_000_000_000n, 1);
    h.release("polybolt/price.crypto", "ethusd");
    pb.price(key, 410_000_000_000n, 2); // lingering upstream
    expect(rec.values).toEqual([400_000_000_000n]);
    expect(h.get("polybolt/price.crypto", "ethusd")?.value).toBe(410_000_000_000n);
  });

  it("logs an unconfigured source and a failing listener, stays stale", () => {
    const { logger, lines } = captureLogger();
    const h = new ReferenceFeedHub({ logger, createPolybolt: () => new FakePolybolt({} as PolyboltOptions) });
    hubs.push(h);
    h.start();
    h.retain("binance/bookTicker", "btcusdt");
    expect(h.isStale("binance/bookTicker", "btcusdt")).toBe(true);
    expect(lines.some((l) => l.includes("feed subscribe failed") && l.includes("Binance is not configured"))).toBe(
      true,
    );

    const m = make({ logger });
    m.h.addListener({
      onFeed: () => {
        throw new Error("boom");
      },
      onStale: vi.fn(),
    });
    m.h.retain("polybolt/price.crypto", "btcusd");
    m.h.start();
    m.pb.price('price.crypto:{"symbol":"btcusd"}', 5n, 1);
    expect(m.rec.values).toEqual([5n]);
    expect(lines.some((l) => l.includes("feed listener failed") && l.includes("boom"))).toBe(true);
  });

  it("closes the clients on stop", async () => {
    const { h, pb } = make();
    await h.stop();
    expect(pb.closed).toBe(true);
    h.retain("polybolt/price.crypto", "btcusd");
    expect(h.refs("polybolt/price.crypto", "btcusd")).toBe(0);
  });
});

describe("ReferenceFeedHub over a real BinanceFeed", () => {
  it("delivers a bookTicker mid and goes stale after STALE_FEED_MS without data", async () => {
    const server = await TestWsServer.start();
    try {
      server.onMessage = (conn, text) => {
        const f = JSON.parse(text) as { id: number };
        conn.send({ result: null, id: f.id });
      };
      const h = new ReferenceFeedHub({
        binance: { url: server.url, backoff: { initialMs: 10, maxMs: 50 } },
        staleMs: 80,
      });
      hubs.push(h);
      const rec = recorder();
      h.addListener(rec);
      h.retain("binance/bookTicker", "btcusdt");
      h.start();
      const s = await server.conn(0);
      await waitFor(() => s.path.includes("btcusdt@bookTicker"));
      s.send({
        stream: "btcusdt@bookTicker",
        data: { u: 1, s: "BTCUSDT", b: "84083.05000000", B: "1", a: "84083.06000000", A: "1" },
      });
      await waitFor(() => rec.values.length === 1);
      expect(rec.values[0]).toBe(8_408_305_500_000n);
      expect(h.isStale("binance/bookTicker", "BTCUSDT")).toBe(false);
      await waitFor(() => h.isStale("binance/bookTicker", "BTCUSDT"), 2_000);
      expect(rec.stale.at(-1)).toEqual(["binance/bookTicker", "BTCUSDT", true]);
    } finally {
      await Promise.all(hubs.splice(0).map((h) => h.stop()));
      await server.close();
    }
  });
});
