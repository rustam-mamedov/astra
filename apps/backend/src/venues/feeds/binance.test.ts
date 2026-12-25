import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sleep, TestWsServer, waitFor } from "../ws/test-server.js";
import {
  BinanceFeed,
  binanceStreamUrl,
  type BinanceAggTrade,
  type BinanceBookTicker,
  type BinanceFeedOptions,
} from "./binance.js";

let server: TestWsServer;
const clients: BinanceFeed[] = [];

beforeEach(async () => {
  server = await TestWsServer.start();
  server.onMessage = (conn, text) => {
    const f = JSON.parse(text) as { id: number };
    conn.send({ result: null, id: f.id });
  };
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await server.close();
});

function make(over: Partial<BinanceFeedOptions> = {}): BinanceFeed {
  const c = new BinanceFeed({ url: server.url, backoff: { initialMs: 10, maxMs: 50 }, opSpacingMs: 20, ...over });
  clients.push(c);
  return c;
}

const fixture = readFileSync(new URL("../../../test/fixtures/ws/binance-combined.jsonl", import.meta.url), "utf8")
  .trim()
  .split("\n");
const ticker = (u: number, bid = "84083.05000000") => ({
  stream: "btcusdt@bookTicker",
  data: { u, s: "BTCUSDT", b: bid, B: "3.27242000", a: "84083.06000000", A: "0.74707000" },
});

describe("binanceStreamUrl", () => {
  it("derives the combined stream URL from the /ws base", () => {
    expect(binanceStreamUrl("wss://stream.binance.com:9443/ws", ["btcusdt@bookTicker", "ethusdt@aggTrade"])).toBe(
      "wss://stream.binance.com:9443/stream?streams=btcusdt@bookTicker/ethusdt@aggTrade",
    );
    expect(binanceStreamUrl("wss://stream.binance.com:9443/ws/", ["a@bookTicker"])).toBe(
      "wss://stream.binance.com:9443/stream?streams=a@bookTicker",
    );
    expect(binanceStreamUrl("wss://data-stream.binance.vision/stream", ["a@bookTicker"])).toBe(
      "wss://data-stream.binance.vision/stream?streams=a@bookTicker",
    );
    expect(binanceStreamUrl("wss://example.test", ["a@bookTicker"])).toBe(
      "wss://example.test/stream?streams=a@bookTicker",
    );
  });
});

describe("BinanceFeed", () => {
  it("connects lazily with the streams in the URL and parses bookTicker / aggTrade at 8 dp", async () => {
    const tickers: BinanceBookTicker[] = [];
    const trades: BinanceAggTrade[] = [];
    const c = make({ onBookTicker: (t) => tickers.push(t), onAggTrade: (t) => trades.push(t) });
    await sleep(20);
    expect(server.conns).toHaveLength(0);
    c.subscribe("BTCUSDT");
    c.subscribe("btcusdt", "aggTrade");
    const s = await server.conn(0);
    expect(s.path).toMatch(/^\/stream\?streams=btcusdt@bookTicker(\/btcusdt@aggTrade)?$/);
    await waitFor(() => c.connected);
    for (const line of fixture) s.send(line);
    await waitFor(() => trades.length === 2);
    expect(tickers.length).toBeGreaterThan(10);
    expect(tickers[0]).toMatchObject({
      symbol: "BTCUSDT",
      updateId: 100688044456n,
      bidPrice: 8408305000000n,
      bidQty: 327242000n,
      askPrice: 8408306000000n,
      askQty: 74707000n,
    });
    expect(trades[0]).toMatchObject({
      symbol: "BTCUSDT",
      aggId: 4074190288n,
      price: 8408306000000n,
      qty: 11000n,
      buyerIsMaker: false,
    });
    expect(c.lastUpdateMs("BTCUSDT")).not.toBeNull();
    expect(c.isStale("btcusdt")).toBe(false);
  });

  it("drops duplicate / older update ids", async () => {
    const tickers: BinanceBookTicker[] = [];
    const c = make({ onBookTicker: (t) => tickers.push(t) });
    c.subscribe("btcusdt");
    const s = await server.conn(0);
    await waitFor(() => c.connected);
    s.send(ticker(10));
    s.send(ticker(10));
    s.send(ticker(9));
    s.send(ticker(11, "1.5"));
    await waitFor(() => tickers.length === 2);
    await sleep(10);
    expect(tickers.map((t) => t.updateId)).toEqual([10n, 11n]);
    expect(tickers[1]!.bidPrice).toBe(150_000_000n);
  });

  it("does not count an unreadable ticker as an update", async () => {
    const tickers: BinanceBookTicker[] = [];
    const c = make({ onBookTicker: (t) => tickers.push(t) });
    c.subscribe("btcusdt");
    const s = await server.conn(0);
    await waitFor(() => c.connected);
    s.send(ticker(10, "n/a"));
    await sleep(20);
    expect(c.lastUpdateMs("btcusdt")).toBeNull();
    // The same update id is still new when it arrives intact.
    s.send(ticker(10));
    await waitFor(() => tickers.length === 1);
    expect(c.lastUpdateMs("btcusdt")).toBe(tickers[0]!.receivedAt);
  });

  it("subscribes dynamically and unsubscribes only after the linger; closes when nothing is wanted", async () => {
    const c = make({ lingerMs: 60 });
    c.subscribe("btcusdt");
    const s = await server.conn(0);
    await waitFor(() => c.connected);
    c.subscribe("ethusdt");
    expect(await s.json(0)).toMatchObject({ method: "SUBSCRIBE", params: ["ethusdt@bookTicker"] });
    c.unsubscribe("ethusdt");
    await sleep(30);
    expect(s.messages).toHaveLength(1);
    expect(await s.json(1)).toMatchObject({ method: "UNSUBSCRIBE", params: ["ethusdt@bookTicker"] });
    expect(c.activeStreams()).toEqual(["btcusdt@bookTicker"]);
    c.unsubscribe("btcusdt");
    await waitFor(() => s.closed, 1_000);
    expect(c.connected).toBe(false);
    expect(server.conns).toHaveLength(1);
  });

  it("rotates proactively with overlap and dedupes the overlap by u", async () => {
    const tickers: BinanceBookTicker[] = [];
    const c = make({ rotateMs: 80, overlapMs: 60, onBookTicker: (t) => tickers.push(t) });
    c.subscribe("btcusdt");
    const s0 = await server.conn(0);
    await waitFor(() => c.connected);
    const s1 = await server.conn(1, 1_000);
    expect(s1.path).toBe("/stream?streams=btcusdt@bookTicker");
    await waitFor(() => s1.socket.readyState === 1);
    // Both connections deliver the same updates during the overlap.
    s0.send(ticker(100));
    s1.send(ticker(100));
    s1.send(ticker(101));
    s0.send(ticker(101));
    await waitFor(() => tickers.length === 2);
    expect(s0.closed).toBe(false);
    await waitFor(() => s0.closed, 1_000);
    expect(s1.closed).toBe(false);
    expect(tickers.map((t) => t.updateId)).toEqual([100n, 101n]);
  });

  it("reports staleness with STALE_FEED_MS", async () => {
    const events: [string[], boolean][] = [];
    const c = make({ staleMs: 60, onStale: (k, s) => events.push([k, s]) });
    c.subscribe("btcusdt");
    const s = await server.conn(0);
    await waitFor(() => c.connected);
    s.send(ticker(1));
    await waitFor(() => c.lastUpdateMs("btcusdt") !== null);
    await waitFor(() => events.some(([, st]) => st), 1_000);
    expect(c.isStale("btcusdt")).toBe(true);
    s.send(ticker(2));
    await waitFor(() => events.length >= 2 && events[events.length - 1]![1] === false);
  });
});
