import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { L2Book } from "../../venues/polymarket/market-ws.js";
import type { OrderBookSnapshot, Side, TickSize } from "../../venues/types.js";
import { captureLogger, sleep, TestWsServer, waitFor, type ServerConn } from "../../venues/ws/test-server.js";
import type { WebSocketLike } from "../../venues/ws/resilient-ws.js";
import type { MarketRuntime } from "../model.js";
import type { BookListener } from "../ports.js";
import type { BookView } from "../strategy-sdk/types.js";
import { PolymarketDataHub, type MarketDataHubOptions } from "./hub.js";

const MKT = "0xa08a5ce99e14ce0b22767af6f16c08a2ab012249444c20887193a9a3e98e11fc";

let server: TestWsServer;
const hubs: PolymarketDataHub[] = [];

beforeEach(async () => {
  server = await TestWsServer.start();
  server.onMessage = (conn, text) => {
    if (text === "PING") {
      conn.send("PONG");
      return true;
    }
  };
});

afterEach(async () => {
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
  await server.close();
});

const noRest = { book: () => Promise.reject(new Error("no REST in this test")) };

function make(over: Partial<MarketDataHubOptions> = {}): PolymarketDataHub {
  const h = new PolymarketDataHub({
    url: server.url,
    backoff: { initialMs: 10, maxMs: 50 },
    snapshotGraceMs: 1_000,
    clob: noRest,
    lingerMs: 0,
    ...over,
  });
  hubs.push(h);
  return h;
}

const book = (
  assetId: string,
  bids: [string, string][],
  asks: [string, string][],
  ts = "1790377185000",
  extra = {},
) => ({
  event_type: "book",
  market: MKT,
  asset_id: assetId,
  timestamp: ts,
  hash: "abc",
  bids: bids.map(([price, size]) => ({ price, size })),
  asks: asks.map(([price, size]) => ({ price, size })),
  tick_size: "0.01",
  ...extra,
});

const change = (assetId: string, price: string, size: string, side: Side, bestBid: string, bestAsk: string) => ({
  asset_id: assetId,
  price,
  size,
  side,
  hash: "h",
  best_bid: bestBid,
  best_ask: bestAsk,
});

const priceChange = (ts: string, ...changes: ReturnType<typeof change>[]) => ({
  event_type: "price_change",
  market: MKT,
  timestamp: ts,
  price_changes: changes,
});

const trade = (assetId: string, price: string, size: string, ts = "1790377187000") => ({
  event_type: "last_trade_price",
  market: MKT,
  asset_id: assetId,
  price,
  size,
  side: "BUY",
  fee_rate_bps: "0",
  timestamp: ts,
});

interface Rec extends BookListener {
  books: { tokenId: string; marketId: string; view: BookView; bid: bigint | null; ask: bigint | null }[];
  trades: unknown[][];
  ticks: unknown[][];
  resolved: unknown[][];
  stale: [string, boolean][];
  marks: [string, bigint][];
}

function recorder(): Rec {
  const r: Rec = {
    books: [],
    trades: [],
    ticks: [],
    resolved: [],
    stale: [],
    marks: [],
    onBook: (tokenId, marketId, view) =>
      r.books.push({ tokenId, marketId, view, bid: view.bestBid, ask: view.bestAsk }),
    onTrade: (...a) => r.trades.push(a),
    onTickSize: (...a) => r.ticks.push(a),
    onMarketResolved: (...a) => r.resolved.push(a),
    onStale: (id, s) => r.stale.push([id, s]),
    onMark: (id, _m, mark) => r.marks.push([id, mark]),
  };
  return r;
}

/** Started hub with `ids` retained and the subscribe frame received. */
async function started(h: PolymarketDataHub, ids: string[]): Promise<ServerConn> {
  h.retain(ids);
  h.start();
  const s = await server.conn(0);
  await s.message(0);
  return s;
}

describe("PolymarketDataHub books", () => {
  it("builds best / mid / spread / levels / mark from a snapshot and price_change deltas, reusing the view", async () => {
    const h = make();
    const rec = recorder();
    h.addListener(rec);
    const s = await started(h, ["A", "B"]);
    expect(JSON.parse(s.messages[0]!)).toMatchObject({
      assets_ids: ["A", "B"],
      type: "market",
      custom_feature_enabled: true,
    });
    expect(h.isStale("A")).toBe(true);
    expect(h.book("A")).toBeUndefined();

    s.send([
      book(
        "A",
        [
          ["0.48", "10"],
          ["0.5", "20"],
          ["0.47", "1"],
        ],
        [
          ["0.55", "7"],
          ["0.52", "5"],
        ],
      ),
      book("B", [["0.45", "1"]], [["0.5", "1"]]),
    ]);
    await waitFor(() => !h.isStale("A") && !h.isStale("B"));
    const v = h.book("A")!;
    expect(v.tokenId).toBe("A");
    expect([v.bestBid, v.bestAsk, v.mid, v.spread]).toEqual([500_000n, 520_000n, 510_000n, 20_000n]);
    expect(v.levels("BUY", 2)).toEqual([
      { price: 500_000n, size: 20_000_000n },
      { price: 480_000n, size: 10_000_000n },
    ]);
    expect(v.levels("SELL", 10)).toEqual([
      { price: 520_000n, size: 5_000_000n },
      { price: 550_000n, size: 7_000_000n },
    ]);
    expect(v.levels("BUY", 0)).toEqual([]);
    expect(v.tickSize).toBe(10_000n);
    expect(v.updatedAt).toBe(1790377185000);
    expect(v.lastTrade).toBeNull();
    expect(h.mark("A")).toBe(510_000n);
    expect(rec.marks).toEqual([
      ["A", 510_000n],
      ["B", 475_000n],
    ]);
    // Stale from the subscribe until the snapshot.
    expect(rec.stale).toEqual([
      ["A", true],
      ["B", true],
      ["A", false],
      ["B", false],
    ]);

    // One event touching A twice and B once → one onBook per token.
    s.send(
      priceChange(
        "1790377186000",
        change("A", "0.51", "3", "BUY", "0.51", "0.52"),
        change("A", "0.52", "0", "SELL", "0.51", "0.55"),
        change("B", "0.46", "2", "BUY", "0.46", "0.5"),
      ),
    );
    await waitFor(() => rec.books.length === 4);
    expect(rec.books.slice(2).map((b) => [b.tokenId, b.marketId, b.bid, b.ask])).toEqual([
      ["A", MKT, 510_000n, 550_000n],
      ["B", MKT, 460_000n, 500_000n],
    ]);
    expect(rec.books[2]!.view).toBe(v);
    expect(rec.books[0]!.view).toBe(v);
    expect(h.book("A")).toBe(v);
    expect([v.mid, v.spread, v.updatedAt]).toEqual([530_000n, 40_000n, 1790377186000]);
    expect(h.mark("A")).toBe(530_000n);

    // Removing the last ask: one side empty → no mid, the mark stays (no trade yet).
    s.send(priceChange("1790377186500", change("A", "0.55", "0", "SELL", "0.51", "0")));
    await waitFor(() => rec.books.length === 5);
    expect([v.bestAsk, v.mid, v.spread]).toEqual([null, null, null]);
    expect(h.mark("A")).toBe(530_000n);
    expect(h.isStale("A")).toBe(false);
  });

  it("rounds the mid half-even", async () => {
    const h = make();
    const s = await started(h, ["A", "B"]);
    s.send([book("A", [["0.500001", "1"]], [["0.500002", "1"]]), book("B", [["0.500002", "1"]], [["0.500003", "1"]])]);
    await waitFor(() => h.book("B") !== undefined && h.book("A") !== undefined);
    expect(h.book("A")!.mid).toBe(500_002n); // 500001.5 → even 500002
    expect(h.book("B")!.mid).toBe(500_002n); // 500002.5 → even 500002
  });

  it("marks: mid within 0.10, else last trade, else the previous mark", async () => {
    const h = make();
    const rec = recorder();
    h.addListener(rec);
    const s = await started(h, ["C"]);
    s.send(book("C", [["0.3", "10"]], [["0.6", "10"]]));
    await waitFor(() => h.book("C") !== undefined);
    expect(h.mark("C")).toBeNull(); // spread 0.30, no trade

    s.send(trade("C", "0.45", "12.5"));
    await waitFor(() => rec.trades.length === 1);
    expect(rec.trades[0]).toEqual(["C", MKT, 450_000n, 12_500_000n, "BUY", 1790377187000]);
    expect(h.mark("C")).toBe(450_000n);
    const lt = h.book("C")!.lastTrade!;
    expect(lt).toMatchObject({ price: 450_000n, size: 12_500_000n, side: "BUY", ts: 1790377187000 });

    // Spread exactly 0.10 → mid.
    s.send(
      priceChange(
        "1790377188000",
        change("C", "0.5", "1", "SELL", "0.3", "0.5"),
        change("C", "0.4", "1", "BUY", "0.4", "0.5"),
      ),
    );
    await waitFor(() => h.mark("C") === 450_000n && rec.books.length === 2);
    expect(h.book("C")!.spread).toBe(100_000n);
    expect(h.mark("C")).toBe(450_000n); // mid of 0.40 / 0.50 happens to equal the trade

    s.send(priceChange("1790377188100", change("C", "0.42", "1", "BUY", "0.42", "0.5")));
    await waitFor(() => h.mark("C") === 460_000n);

    // Spread widens past 0.10 → last trade.
    s.send(priceChange("1790377188200", change("C", "0.5", "0", "SELL", "0.42", "0.6")));
    await waitFor(() => h.mark("C") === 450_000n);

    // A second trade reuses the same record.
    s.send(trade("C", "0.55", "1", "1790377189000"));
    await waitFor(() => h.mark("C") === 550_000n);
    expect(h.book("C")!.lastTrade).toBe(lt);
    expect(rec.marks.map((m) => m[1])).toEqual([450_000n, 460_000n, 450_000n, 550_000n]);
  });

  it("a crossed local book never sets the mark; a trade does, and so does the uncrossed book", async () => {
    const h = make();
    const rec = recorder();
    h.addListener(rec);
    const s = await started(h, ["C"]);
    s.send(book("C", [["0.5", "10"]], [["0.52", "10"]]));
    await waitFor(() => h.mark("C") === 510_000n);

    // The price jumps, the new bid arrives before the removal of the stale ask at 0.52.
    s.send(priceChange("1790377188000", change("C", "0.9", "10", "BUY", "0.9", "0.92")));
    await waitFor(() => rec.books.length === 2);
    expect(h.book("C")!.bestBid! > h.book("C")!.bestAsk!).toBe(true);
    expect(h.mark("C")).toBe(510_000n);

    s.send(trade("C", "0.89", "1", "1790377188050"));
    await waitFor(() => h.mark("C") === 890_000n);

    s.send(
      priceChange(
        "1790377188100",
        change("C", "0.52", "0", "SELL", "0.9", "0.92"),
        change("C", "0.92", "10", "SELL", "0.9", "0.92"),
      ),
    );
    await waitFor(() => h.mark("C") === 910_000n);
    expect(rec.marks.map((m) => m[1])).toEqual([510_000n, 890_000n, 910_000n]);
  });

  it("takes tick size / min size from the market runtime and applies tick_size_change", async () => {
    const runtime = { tickSize: 10_000n, minOrderSize: 5_000_000n } as MarketRuntime;
    const hook = vi.fn();
    const h = make({ marketOf: (id) => (id === "A" ? runtime : undefined), onTickSize: hook });
    const rec = recorder();
    h.addListener(rec);
    const s = await started(h, ["A"]);
    s.send(book("A", [["0.5", "1"]], [["0.51", "1"]], "1790377185000", { tick_size: undefined, min_order_size: "1" }));
    await waitFor(() => h.book("A") !== undefined);
    const v = h.book("A")!;
    expect(v.tickSize).toBe(10_000n);
    expect(v.minOrderSize).toBe(5_000_000n);
    s.send({
      event_type: "tick_size_change",
      market: MKT,
      asset_id: "A",
      old_tick_size: "0.01",
      new_tick_size: "0.001",
      timestamp: "1790377186000",
    });
    await waitFor(() => rec.ticks.length === 1);
    expect(hook).toHaveBeenCalledWith("A", MKT, "0.001" satisfies TickSize);
    expect(rec.ticks[0]).toEqual(["A", MKT, "0.001"]);
    expect(v.tickSize).toBe(1_000n);
  });

  it("reports market_resolved once per market through the hook and the listeners", async () => {
    const hook = vi.fn();
    const h = make({ onMarketResolved: hook });
    const rec = recorder();
    h.addListener(rec);
    const s = await started(h, ["A", "B"]);
    const ev = {
      event_type: "market_resolved",
      market: MKT,
      assets_ids: ["A", "B"],
      winning_asset_id: "A",
      winning_outcome: "Up",
      timestamp: "1790377186",
    };
    s.send(ev);
    s.send(ev);
    await waitFor(() => rec.resolved.length === 1);
    await sleep(20);
    expect(rec.resolved).toEqual([[MKT, "A", 1790377186000]]);
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it("isolates a failing listener", async () => {
    const { logger, lines } = captureLogger();
    const h = make({ logger });
    const rec = recorder();
    h.addListener({
      ...recorder(),
      onBook: () => {
        throw new Error("boom");
      },
    });
    h.addListener(rec);
    const s = await started(h, ["A"]);
    s.send(book("A", [["0.5", "1"]], [["0.51", "1"]]));
    await waitFor(() => rec.books.length === 1);
    expect(lines.some((l) => l.startsWith("error market data listener failed") && l.includes("boom"))).toBe(true);
  });

  it("replays a real capture; top-n levels match the full book", async () => {
    const frames = readFileSync(new URL("../../../test/fixtures/ws/polymarket-market.jsonl", import.meta.url), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string);
    const ids = new Set<string>();
    for (const f of frames) {
      if (!f.startsWith("[")) continue;
      for (const b of JSON.parse(f) as { event_type?: string; asset_id?: string }[])
        if (b.asset_id) ids.add(b.asset_id);
    }
    const h = make();
    const rec = recorder();
    h.addListener(rec);
    const s = await started(h, [...ids]);
    for (const f of frames) s.send(f);
    await waitFor(() => rec.trades.length === 1);
    await sleep(20);
    expect(ids.size).toBe(4);
    for (const id of ids) {
      const v = h.book(id)!;
      expect(h.isStale(id)).toBe(false);
      for (const side of ["BUY", "SELL"] as const) {
        const all = v.levels(side, 10_000);
        const prices = all.map((l) => l.price);
        const sorted = [...prices].sort((a, b) => (side === "BUY" ? (b > a ? 1 : -1) : a > b ? 1 : -1));
        expect(prices).toEqual(sorted);
        expect(v.levels(side, 5)).toEqual(all.slice(0, 5));
        expect(all[0]?.price ?? null).toBe(side === "BUY" ? v.bestBid : v.bestAsk);
      }
      expect(v.bestBid! < v.bestAsk!).toBe(true);
    }
  });
});

describe("PolymarketDataHub staleness", () => {
  it("disconnect → stale; reconnect without a snapshot stays stale; the snapshot clears it", async () => {
    const h = make();
    const rec = recorder();
    h.addListener(rec);
    const s = await started(h, ["A"]);
    s.send(book("A", [["0.5", "10"]], [["0.52", "10"]]));
    await waitFor(() => !h.isStale("A"));
    const mark = h.mark("A");

    s.socket.terminate();
    await waitFor(() => h.isStale("A"));
    const s2 = await server.conn(1);
    await s2.message(0);
    expect(h.isStale("A")).toBe(true);
    // Deltas after the reconnect but before the snapshot: applied, still stale, no mark from the unsynced book.
    s2.send(priceChange("1790377186000", change("A", "0.51", "5", "BUY", "0.51", "0.52")));
    await waitFor(() => rec.books.length === 2);
    expect(h.isStale("A")).toBe(true);
    expect(h.mark("A")).toBe(mark);

    s2.send(book("A", [["0.4", "10"]], [["0.44", "10"]], "1790377187000"));
    await waitFor(() => !h.isStale("A"));
    expect(h.mark("A")).toBe(420_000n);
    expect(rec.stale).toEqual([
      ["A", true],
      ["A", false],
      ["A", true],
      ["A", false],
    ]);
  });

  it("no PONG within 2 pings → the shard reconnects and its tokens go stale", async () => {
    const h = make({ keepalive: { kind: "text", ping: "PING", pong: "PONG", intervalMs: 30, maxMissed: 2 } });
    const rec = recorder();
    h.addListener(rec);
    const s = await started(h, ["A"]);
    s.send(book("A", [["0.5", "10"]], [["0.52", "10"]]));
    await waitFor(() => !h.isStale("A"));
    // From now on PINGs go unanswered.
    server.onMessage = (_c, text) => text === "PING";
    await waitFor(() => h.isStale("A"), 1_000);
    expect(rec.stale.at(-1)).toEqual(["A", true]);
    await waitFor(() => server.conns.length >= 2);
  });

  it("an out-of-sync book is stale until the REST resync (fetchBook) is installed", async () => {
    const snap: OrderBookSnapshot = {
      assetId: "A",
      market: MKT,
      bids: [{ price: 400_000n, size: 1_000_000n }],
      asks: [{ price: 420_000n, size: 1_000_000n }],
      hash: "r",
      timestamp: 1790377190000,
      tickSize: "0.01",
      minOrderSize: 5_000_000n,
    };
    const book$ = vi.fn(() => Promise.resolve(snap));
    const h = make({ clob: { book: book$ } });
    const rec = recorder();
    h.addListener(rec);
    const s = await started(h, ["A"]);
    s.send(book("A", [["0.5", "10"]], [["0.52", "10"]]));
    await waitFor(() => !h.isStale("A"));
    s.send(priceChange("1790377186000", change("A", "0.51", "5", "BUY", "0.49", "0.52")));
    await waitFor(() => rec.stale.length === 4);
    expect(rec.stale).toEqual([
      ["A", true],
      ["A", false],
      ["A", true],
      ["A", false],
    ]);
    expect(book$).toHaveBeenCalledWith("A");
    expect(h.book("A")!.bestBid).toBe(400_000n);
    expect(h.mark("A")).toBe(410_000n);
    await expect(h.fetchBook("A")).resolves.toBe(snap);
  });
});

describe("PolymarketDataHub interest", () => {
  it("ref-counts retain / release and unsubscribes after the linger", async () => {
    const h = make({ lingerMs: 40 });
    const s = await started(h, ["A", "B"]);
    h.retain(["A"]);
    expect(h.refs("A")).toBe(2);
    h.release(["A"]);
    h.release(["A"]);
    expect(h.refs("A")).toBe(0);
    expect(h.subscribed()).toEqual(["A", "B"]);
    await sleep(20);
    expect(s.messages).toHaveLength(1);
    await waitFor(() => s.messages.length === 2);
    expect(JSON.parse(s.messages[1]!)).toEqual({ operation: "unsubscribe", assets_ids: ["A"] });
    expect(h.subscribed()).toEqual(["B"]);
    expect(h.isStale("A")).toBe(true);

    h.retain(["A", "C"]);
    await waitFor(() => s.messages.length === 3);
    expect(JSON.parse(s.messages[2]!)).toEqual({
      operation: "subscribe",
      assets_ids: ["A", "C"],
      custom_feature_enabled: true,
    });
  });

  it("a re-retain inside the linger keeps the subscription and the book", async () => {
    const h = make({ lingerMs: 30 });
    const s = await started(h, ["A", "B"]);
    s.send(book("A", [["0.5", "10"]], [["0.52", "10"]]));
    await waitFor(() => h.book("A") !== undefined);
    const v = h.book("A");
    h.release(["A"]);
    await sleep(10);
    h.retain(["A"]);
    await sleep(60);
    expect(s.messages).toHaveLength(1);
    expect(h.book("A")).toBe(v);
    expect(h.isStale("A")).toBe(false);
  });

  it("retains before start subscribe in one frame at start; stop closes the connection", async () => {
    const h = make();
    h.retain(["A"]);
    h.retain(["B", "C"]);
    await sleep(20);
    expect(server.conns).toHaveLength(0);
    h.start();
    const s = await server.conn(0);
    expect(JSON.parse(await s.message(0))).toMatchObject({ assets_ids: ["A", "B", "C"] });
    await h.stop();
    await waitFor(() => s.closed);
  });
});

/* ---------------------------------------------------------------- hot path */

/** In-process socket: frames are delivered synchronously, so the measured time is the hub's own work. */
class FakeSocket extends EventEmitter {
  readyState = 1;
  send(_data: string, cb?: (err?: Error) => void): void {
    cb?.();
  }
  close(): void {
    this.readyState = 3;
    this.emit("close", 1000, Buffer.alloc(0));
  }
  terminate(): void {
    this.close();
  }
  ping(): void {}
}

describe("PolymarketDataHub hot path", () => {
  it("price_change → onBook over 300 tokens stays within a loose latency bound", async () => {
    const TOKENS = 300;
    const FRAMES = 6_000;
    const WARMUP = 1_000;
    const sockets: FakeSocket[] = [];
    const h = make({
      createSocket: () => {
        const s = new FakeSocket();
        sockets.push(s);
        setImmediate(() => s.emit("open"));
        return s as unknown as WebSocketLike;
      },
      maxAssetsPerConn: 200,
    });
    const ids = Array.from({ length: TOKENS }, (_, i) => String(10n ** 70n + BigInt(i)));
    let t0 = 0n;
    const lat: number[] = [];
    let pending = false;
    let sink = 0n;
    h.addListener({
      onBook: (_t, _m, v) => {
        sink += v.bestBid ?? 0n;
        if (pending) {
          lat.push(Number(process.hrtime.bigint() - t0) / 1e6);
          pending = false;
        }
      },
      onTrade: () => {},
      onTickSize: () => {},
      onMarketResolved: () => {},
      onStale: () => {},
    });
    h.retain(ids);
    h.start();
    await waitFor(() => sockets.length === 2 && sockets.every((s) => s.listenerCount("message") > 0));
    await sleep(5);
    const shardOf = (i: number) => sockets[i < 200 ? 0 : 1]!;

    // Snapshots: 20 levels a side around 0.50, and a mirror book per token to compute the venue best prices.
    const mirrors = ids.map(() => new L2Book());
    const lvl = (p: number) => (p / 1000).toFixed(3);
    ids.forEach((id, i) => {
      const bids = Array.from({ length: 20 }, (_, k) => [lvl(490 - k), "100"] as [string, string]);
      const asks = Array.from({ length: 20 }, (_, k) => [lvl(510 + k), "100"] as [string, string]);
      mirrors[i]!.replace(
        bids.map(([p, s]) => ({ price: BigInt(Math.round(Number(p) * 1e6)), size: BigInt(s) * 1_000_000n })),
        asks.map(([p, s]) => ({ price: BigInt(Math.round(Number(p) * 1e6)), size: BigInt(s) * 1_000_000n })),
      );
      shardOf(i).emit("message", Buffer.from(JSON.stringify([book(id, bids, asks)])), false);
    });
    for (const id of ids) expect(h.isStale(id)).toBe(false);

    // Deterministic pseudo-random deltas near the top of book.
    let seed = 42;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
    const frames: { shard: FakeSocket; data: Buffer }[] = [];
    for (let f = 0; f < FRAMES; f++) {
      const i = rnd(TOKENS);
      const buy = rnd(2) === 0;
      const p = buy ? 480 + rnd(20) : 510 + rnd(20);
      const size = rnd(4) === 0 ? 0n : BigInt(1 + rnd(500));
      const m = mirrors[i]!;
      m.set(buy ? "BUY" : "SELL", BigInt(p) * 1_000n, size * 1_000_000n);
      const bb = m.bestBid();
      const ba = m.bestAsk();
      const c = change(
        ids[i]!,
        lvl(p),
        String(size),
        buy ? "BUY" : "SELL",
        bb === null ? "0" : String(Number(bb) / 1e6),
        ba === null ? "0" : String(Number(ba) / 1e6),
      );
      frames.push({ shard: shardOf(i), data: Buffer.from(JSON.stringify(priceChange(String(1790377186000 + f), c))) });
    }

    for (const fr of frames) {
      pending = true;
      t0 = process.hrtime.bigint();
      fr.shard.emit("message", fr.data, false);
    }
    expect(lat).toHaveLength(FRAMES);
    for (const id of ids) expect(h.isStale(id)).toBe(false);
    const measured = lat.slice(WARMUP).sort((a, b) => a - b);
    const q = (x: number) => measured[Math.min(measured.length - 1, Math.floor(x * measured.length))]!;
    expect(sink).toBeGreaterThan(0n);
    // Loose bounds for shared CI machines: they catch an algorithmic regression, not a slow machine.
    expect(q(0.5), "p50, ms").toBeLessThan(1);
    expect(q(0.99), "p99, ms").toBeLessThan(5);
  });
});
