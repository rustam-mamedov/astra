import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderBookSnapshot } from "../types.js";
import { captureLogger, sleep, TestWsServer, waitFor, type ServerConn } from "../ws/test-server.js";
import {
  L2Book,
  MarketWs,
  MAX_ASSETS_PER_MSG,
  tickSizeOf,
  type MarketWsOptions,
  type OutOfSyncReason,
} from "./market-ws.js";

const MKT = "0xa08a5ce99e14ce0b22767af6f16c08a2ab012249444c20887193a9a3e98e11fc";

let server: TestWsServer;
const clients: MarketWs[] = [];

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
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await server.close();
});

function make(over: Partial<MarketWsOptions> = {}): MarketWs {
  const c = new MarketWs({
    url: server.url,
    backoff: { initialMs: 10, maxMs: 50 },
    snapshotGraceMs: 1_000,
    bestMismatchGraceMs: 50,
    ...over,
  });
  clients.push(c);
  return c;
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

const change = (
  assetId: string,
  price: string,
  size: string,
  side: "BUY" | "SELL",
  bestBid: string,
  bestAsk: string,
) => ({
  asset_id: assetId,
  price,
  size,
  side,
  hash: "h",
  best_bid: bestBid,
  best_ask: bestAsk,
});

const priceChange = (...changes: ReturnType<typeof change>[]) => ({
  event_type: "price_change",
  market: MKT,
  timestamp: "1790377186000",
  price_changes: changes,
});

describe("L2Book", () => {
  it("tracks best bid / ask through inserts and removals", () => {
    const b = new L2Book();
    b.replace(
      [
        { price: 480_000n, size: 1n },
        { price: 500_000n, size: 2n },
      ],
      [{ price: 520_000n, size: 3n }],
    );
    expect(b.bestBid()).toBe(500_000n);
    b.set("BUY", 510_000n, 5n);
    expect(b.bestBid()).toBe(510_000n);
    b.set("BUY", 510_000n, 0n);
    expect(b.bestBid()).toBe(500_000n);
    b.set("SELL", 520_000n, 0n);
    expect(b.bestAsk()).toBeNull();
    expect(b.levels("BUY").map((l) => l.price)).toEqual([500_000n, 480_000n]);
  });

  it("normalises tick sizes", () => {
    expect(tickSizeOf("0.010")).toBe("0.01");
    expect(tickSizeOf("0.001")).toBe("0.001");
    expect(tickSizeOf("0.02")).toBeNull();
    expect(tickSizeOf(undefined)).toBeNull();
  });
});

describe("MarketWs", () => {
  it("sends the initial subscribe frame and shards by maxAssetsPerConn", async () => {
    const c = make({ maxAssetsPerConn: 2 });
    c.subscribe(["a1", "a2", "a3", "a4", "a5"]);
    expect(c.shardCount).toBe(3);
    await server.conn(2);
    const frames = await Promise.all(server.conns.map((s) => s.json(0)));
    const byAssets = frames.map((f) => f.assets_ids as string[]).sort((x, y) => x[0]!.localeCompare(y[0]!));
    expect(byAssets).toEqual([["a1", "a2"], ["a3", "a4"], ["a5"]]);
    for (const f of frames) expect(f).toMatchObject({ type: "market", custom_feature_enabled: true });
  });

  it("subscribes and unsubscribes dynamically without reconnecting; an emptied shard closes", async () => {
    const c = make({ maxAssetsPerConn: 3 });
    c.subscribe(["a1", "a2"]);
    const s0 = await server.conn(0);
    await s0.message(0);
    await waitFor(() => c.shardCount === 1);
    await sleep(20);
    c.subscribe(["a3", "a1"]);
    expect(await s0.json(1)).toEqual({ operation: "subscribe", assets_ids: ["a3"], custom_feature_enabled: true });
    // Shard 0 is full: a4 opens shard 1.
    c.subscribe(["a4"]);
    const s1 = await server.conn(1);
    expect(await s1.json(0)).toMatchObject({ assets_ids: ["a4"] });
    c.unsubscribe(["a2"]);
    expect(await s0.json(2)).toEqual({ operation: "unsubscribe", assets_ids: ["a2"] });
    c.unsubscribe(["a4"]);
    await waitFor(() => s1.closed);
    expect(c.shardCount).toBe(1);
    expect(server.conns).toHaveLength(2);
    expect(c.subscribed().sort()).toEqual(["a1", "a3"]);
  });

  it("splits large subscribe frames into chunks of MAX_ASSETS_PER_MSG", async () => {
    const ids = (from: number, n: number) => Array.from({ length: n }, (_, i) => `a${from + i}`);
    const c = make({ maxAssetsPerConn: 1_000 });
    c.subscribe(ids(0, 250));
    const s0 = await server.conn(0);
    const initial = [await s0.json(0), await s0.json(1), await s0.json(2)];
    expect(initial.map((f) => (f.assets_ids as string[]).length)).toEqual([100, 100, 50]);
    expect(initial[0]).toMatchObject({ type: "market", custom_feature_enabled: true });
    for (const f of initial.slice(1)) expect(f).toMatchObject({ operation: "subscribe", custom_feature_enabled: true });
    expect(initial.flatMap((f) => f.assets_ids as string[])).toEqual(ids(0, 250));
    await waitFor(() => c.shardCount === 1);
    c.subscribe(ids(250, 150));
    const added = [await s0.json(3), await s0.json(4)];
    expect(added.map((f) => [f.operation, (f.assets_ids as string[]).length])).toEqual([
      ["subscribe", 100],
      ["subscribe", 50],
    ]);
    c.unsubscribe(ids(0, 120));
    const removed = [await s0.json(5), await s0.json(6)];
    expect(removed.map((f) => [f.operation, (f.assets_ids as string[]).length])).toEqual([
      ["unsubscribe", 100],
      ["unsubscribe", 20],
    ]);
    expect(MAX_ASSETS_PER_MSG).toBe(100);
  });

  it("builds the book from a snapshot array and applies deltas (size 0 removes a level)", async () => {
    const books: OrderBookSnapshot[] = [];
    const changes: unknown[] = [];
    const c = make({ onBook: (b) => books.push(b), onPriceChange: (e) => changes.push(e) });
    c.subscribe(["A", "B"]);
    const s = await server.conn(0);
    await s.message(0);
    // Real format: bids ascending, first snapshots arrive as one array.
    s.send([
      book(
        "A",
        [
          ["0.48", "10"],
          ["0.5", "20"],
        ],
        [
          ["0.53", "5"],
          ["0.52", "7"],
        ],
      ),
      book("B", [["0.47", "1"]], [["0.5", "1"]]),
    ]);
    await waitFor(() => books.length === 2);
    expect(c.best("A")).toEqual({
      bid: { price: 500_000n, size: 20_000_000n },
      ask: { price: 520_000n, size: 7_000_000n },
      stale: false,
    });
    expect(books[0]!.bids.map((l) => l.price)).toEqual([500_000n, 480_000n]);
    expect(books[0]!.tickSize).toBe("0.01");

    s.send(priceChange(change("A", "0.51", "3", "BUY", "0.51", "0.52"), change("B", "0.5", "0", "SELL", "0.47", "0")));
    await waitFor(() => changes.length === 1);
    expect(c.best("A")!.bid).toEqual({ price: 510_000n, size: 3_000_000n });
    expect(c.best("B")!.ask).toBeNull();
    expect(c.isSynced("B")).toBe(true); // an emptied ask reported as `best_ask: "0"`
    s.send(priceChange(change("A", "0.52", "0", "SELL", "0.51", "0.53")));
    await waitFor(() => changes.length === 2);
    expect(c.best("A")!.ask!.price).toBe(530_000n);
    expect(c.snapshot("A")!.asks).toEqual([{ price: 530_000n, size: 5_000_000n }]);
    expect(changes[1]).toMatchObject({
      changes: [{ assetId: "A", price: 520_000n, size: 0n, side: "SELL", bestAsk: 530_000n }],
    });
    expect(c.isSynced("A")).toBe(true);
  });

  it("detects a best bid/ask mismatch, calls resync and applies the returned snapshot", async () => {
    const reasons: [string, OutOfSyncReason][] = [];
    const stale: [string[], boolean][] = [];
    const resync = vi.fn((assetId: string): Promise<OrderBookSnapshot> =>
      Promise.resolve({
        assetId,
        market: MKT,
        bids: [{ price: 400_000n, size: 1_000_000n }],
        asks: [{ price: 600_000n, size: 1_000_000n }],
        hash: null,
        timestamp: 1790377187000,
        tickSize: null,
        minOrderSize: null,
      }),
    );
    const c = make({ resync, onOutOfSync: (a, r) => reasons.push([a, r]), onStale: (ids, s) => stale.push([ids, s]) });
    c.subscribe(["A"]);
    const s = await server.conn(0);
    await s.message(0);
    s.send([book("A", [["0.5", "1"]], [["0.52", "1"]])]);
    await waitFor(() => !c.isStale("A"));
    // The venue says the best bid is 0.49 but the local book still has 0.5.
    s.send(priceChange(change("A", "0.3", "1", "BUY", "0.49", "0.52")));
    await waitFor(() => resync.mock.calls.length === 1);
    expect(resync).toHaveBeenCalledWith("A");
    expect(reasons).toEqual([["A", "best_mismatch"]]);
    await waitFor(() => c.isSynced("A"));
    expect(c.best("A")!.bid!.price).toBe(400_000n);
    expect(stale).toEqual([
      [["A"], true],
      [["A"], false],
      [["A"], true],
      [["A"], false],
    ]);
  });

  it("a mismatch explained by the deltas that follow within the grace is not out of sync", async () => {
    const resync = vi.fn();
    const c = make({ resync, bestMismatchGraceMs: 200 });
    c.subscribe(["A"]);
    const s = await server.conn(0);
    await s.message(0);
    s.send(
      book(
        "A",
        [["0.5", "1"]],
        [
          ["0.52", "1"],
          ["0.53", "1"],
        ],
      ),
    );
    await waitFor(() => c.isSynced("A"));
    // best_bid_ask leads the price_changes it reflects (same match, same timestamp) ...
    s.send({
      event_type: "best_bid_ask",
      market: MKT,
      asset_id: "A",
      best_bid: "0.49",
      best_ask: "0.53",
      timestamp: "1790377186000",
    });
    // ... and every price_change of one match carries the best prices after the whole match.
    s.send(priceChange(change("A", "0.52", "0", "SELL", "0.49", "0.53")));
    s.send(
      priceChange(change("A", "0.5", "0", "BUY", "0.49", "0.53"), change("A", "0.49", "2", "BUY", "0.49", "0.53")),
    );
    await sleep(300);
    expect(resync).not.toHaveBeenCalled();
    expect(c.isSynced("A")).toBe(true);
    expect(c.best("A")!.bid!.price).toBe(490_000n);
    // A disagreement that outlives the grace is reported once it expires.
    s.send({
      event_type: "best_bid_ask",
      market: MKT,
      asset_id: "A",
      best_bid: "0.48",
      best_ask: "0.53",
      timestamp: "1790377187000",
    });
    await sleep(50);
    expect(resync).not.toHaveBeenCalled();
    await waitFor(() => resync.mock.calls.length === 1);
    expect(c.isSynced("A")).toBe(false);
  });

  it("replays a live capture where best_bid_ask leads its price_change: no resync", async () => {
    const frames = readFileSync(
      new URL("../../../test/fixtures/ws/polymarket-market-bba-lead.jsonl", import.meta.url),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string);
    const resync = vi.fn();
    const reasons: OutOfSyncReason[] = [];
    let bba = 0;
    const c = make({ resync, onOutOfSync: (_a, r) => reasons.push(r), onBestBidAsk: () => void bba++ });
    const assets = [
      "104488576692924736982086433180151725393577126785694625806215419151789377212227",
      "37707903111907150857943027808608356448033330074054543930120696469716937582219",
    ];
    c.subscribe(assets);
    const s = await server.conn(0);
    await s.message(0);
    for (const f of frames) s.send(f);
    await waitFor(() => bba === 32);
    await sleep(100);
    expect(reasons).toEqual([]);
    expect(resync).not.toHaveBeenCalled();
    for (const a of assets) expect(c.isSynced(a)).toBe(true);
  });

  it("replays a live capture of a one-sided book reported as best_ask 1 / best_bid 0: no resync", async () => {
    const frames = readFileSync(
      new URL("../../../test/fixtures/ws/polymarket-market-empty-ask-one.jsonl", import.meta.url),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string);
    const resync = vi.fn();
    const reasons: OutOfSyncReason[] = [];
    let changes = 0;
    const c = make({ resync, onOutOfSync: (_a, r) => reasons.push(r), onPriceChange: () => void changes++ });
    const assets = [
      "55799752013971103266705645143684060625737370754051461154099754359535259893517",
      "8296971298453278747227033499505406598505441776138324379403946934787863633604",
    ];
    c.subscribe(assets);
    const s = await server.conn(0);
    await s.message(0);
    for (const f of frames) s.send(f);
    await waitFor(() => changes === 79);
    await sleep(100);
    expect(reasons).toEqual([]);
    expect(resync).not.toHaveBeenCalled();
    for (const a of assets) expect(c.isSynced(a)).toBe(true);
    expect(c.best(assets[0]!)!.ask).toBeNull();
    expect(c.best(assets[1]!)!.bid).toBeNull();
  });

  it("best_ask 1 against a book that has asks is a mismatch", async () => {
    const resync = vi.fn();
    const c = make({ resync });
    c.subscribe(["A"]);
    const s = await server.conn(0);
    await s.message(0);
    s.send(book("A", [["0.5", "1"]], [["0.52", "1"]]));
    await waitFor(() => c.isSynced("A"));
    s.send(priceChange(change("A", "0.3", "1", "BUY", "0.5", "1")));
    await waitFor(() => resync.mock.calls.length === 1);
    expect(c.isSynced("A")).toBe(false);
  });

  it("a later subscribe does not postpone the grace deadline of assets already waiting", async () => {
    const at: [string, number][] = [];
    const t0 = Date.now();
    const c = make({ snapshotGraceMs: 300, resync: (id) => void at.push([id, Date.now() - t0]) });
    c.subscribe(["A"]);
    const s = await server.conn(0);
    await s.message(0);
    await sleep(150);
    c.subscribe(["B"]);
    await s.message(1);
    await waitFor(() => at.length === 2, 2_000);
    expect(at.map(([id]) => id)).toEqual(["A", "B"]);
    // A is due ~300 ms after the open, not ~300 ms after B's subscribe; B follows at its own deadline.
    expect(at[0]![1]).toBeLessThan(420);
    expect(at[1]![1]).toBeGreaterThanOrEqual(440);
  });

  it("flags deltas without a snapshot after the grace period and supports applySnapshot", async () => {
    const reasons: OutOfSyncReason[] = [];
    const resync = vi.fn(() => undefined);
    const c = make({ snapshotGraceMs: 0, resync, onOutOfSync: (_a, r) => reasons.push(r) });
    c.subscribe(["A"]);
    const s = await server.conn(0);
    await s.message(0);
    s.send(priceChange(change("A", "0.5", "1", "BUY", "0.5", "0.6")));
    await waitFor(() => resync.mock.calls.length === 1);
    expect(reasons[0]).toMatch(/no_snapshot|snapshot_timeout/);
    expect(c.best("A")).toBeNull();
    expect(
      c.applySnapshot({
        assetId: "A",
        market: MKT,
        bids: [{ price: 500_000n, size: 1n }],
        asks: [],
        hash: null,
        timestamp: 1,
        tickSize: "0.01",
        minOrderSize: 5_000_000n,
      }),
    ).toBe(true);
    expect(c.isStale("A")).toBe(false);
    expect(c.snapshot("A")!.minOrderSize).toBe(5_000_000n);
  });

  describe("resync retries while out of sync on a quiet market", () => {
    const snapA = (bid: bigint, ts: number): OrderBookSnapshot => ({
      assetId: "A",
      market: MKT,
      bids: [{ price: bid, size: 1_000_000n }],
      asks: [{ price: 600_000n, size: 1_000_000n }],
      hash: null,
      timestamp: ts,
      tickSize: null,
      minOrderSize: null,
    });

    async function outOfSync(c: MarketWs, resync: { mock: { calls: unknown[] } }): Promise<ServerConn> {
      c.subscribe(["A"]);
      const s = await server.conn(0);
      await s.message(0);
      s.send(book("A", [["0.5", "1"]], [["0.52", "1"]]));
      await waitFor(() => c.isSynced("A"));
      s.send(priceChange(change("A", "0.3", "1", "BUY", "0.49", "0.52")));
      await waitFor(() => resync.mock.calls.length >= 1);
      return s;
    }

    it("retries after the hook rejects", async () => {
      let n = 0;
      const resync = vi.fn(async () => {
        if (++n < 3) throw new Error("book fetch failed");
        return snapA(400_000n, 1790377187000);
      });
      const { logger, lines } = captureLogger();
      const c = make({ resync, resyncMinIntervalMs: 10, resyncMaxIntervalMs: 20, logger });
      const s = await outOfSync(c, resync);
      const frames = s.messages.length;
      await waitFor(() => c.isSynced("A"));
      expect(resync).toHaveBeenCalledTimes(3);
      // One warning per failure streak: a token without an order book fails every retry.
      expect(lines.filter((l) => l.includes("resync failed")).map((l) => l.split(" ")[0])).toEqual(["warn", "debug"]);
      expect(c.best("A")!.bid!.price).toBe(400_000n);
      expect(s.messages.length).toBe(frames);
      await sleep(60);
      expect(resync).toHaveBeenCalledTimes(3);
    });

    it("retries after the hook returns nothing", async () => {
      let n = 0;
      const resync = vi.fn(() => Promise.resolve(++n < 3 ? null : snapA(410_000n, 1790377187000)));
      const c = make({ resync, resyncMinIntervalMs: 10, resyncMaxIntervalMs: 20 });
      await outOfSync(c, resync);
      await waitFor(() => c.isSynced("A"));
      expect(resync).toHaveBeenCalledTimes(3);
      expect(c.best("A")!.bid!.price).toBe(410_000n);
    });

    it("defers a resync requested inside the throttle window instead of dropping it", async () => {
      const resync = vi.fn((): Promise<OrderBookSnapshot> =>
        Promise.resolve(snapA(400_000n, 1790377187000 + resync.mock.calls.length)),
      );
      const c = make({ resync, resyncMinIntervalMs: 400, snapshotGraceMs: 10_000 });
      const s = await outOfSync(c, resync);
      await waitFor(() => c.isSynced("A"));
      expect(resync).toHaveBeenCalledTimes(1);
      // A second mismatch right away falls inside the 400 ms window; nothing else arrives afterwards.
      s.send({
        event_type: "best_bid_ask",
        market: MKT,
        asset_id: "A",
        best_bid: "0.3",
        best_ask: "0.6",
        timestamp: "1790377199000",
      });
      await waitFor(() => !c.isSynced("A"));
      await waitFor(() => resync.mock.calls.length === 2);
      await waitFor(() => c.isSynced("A"));
    });

    it("stops retrying once unsubscribed", async () => {
      const resync = vi.fn(() => Promise.resolve(null));
      const c = make({ resync, resyncMinIntervalMs: 10, resyncMaxIntervalMs: 10 });
      await outOfSync(c, resync);
      await waitFor(() => resync.mock.calls.length >= 2);
      c.unsubscribe(["A"]);
      const calls = resync.mock.calls.length;
      await sleep(50);
      expect(resync.mock.calls.length).toBeLessThanOrEqual(calls + 1);
      const settled = resync.mock.calls.length;
      await sleep(50);
      expect(resync.mock.calls.length).toBe(settled);
    });

    it("does not resync or clear stale while the shard is disconnected", async () => {
      let n = 0;
      const resync = vi.fn(async () => {
        if (++n < 2) throw new Error("book fetch failed");
        return snapA(400_000n, 1790377187000);
      });
      const stale: boolean[] = [];
      const c = make({
        resync,
        resyncMinIntervalMs: 10,
        resyncMaxIntervalMs: 20,
        onStale: (_ids, v) => stale.push(v),
        logger: captureLogger().logger,
      });
      await outOfSync(c, resync);
      const before = stale.length;
      await server.close(); // venue WS down, REST still up
      await sleep(100);
      expect(resync).toHaveBeenCalledTimes(1);
      expect(c.isStale("A")).toBe(true);
      expect(c.isSynced("A")).toBe(false);
      expect(c.applySnapshot(snapA(400_000n, 1790377187000))).toBe(false);
      expect(stale.at(-1)).toBe(true);
      expect(stale.slice(before)).not.toContain(false);
    });

    it("discards a resync that started on a connection that has since dropped", async () => {
      let release!: (v: OrderBookSnapshot) => void;
      const resync = vi.fn(() => new Promise<OrderBookSnapshot>((r) => (release = r)));
      const c = make({ resync, resyncMinIntervalMs: 10, resyncMaxIntervalMs: 20, snapshotGraceMs: 10_000 });
      const s = await outOfSync(c, resync);
      s.socket.terminate();
      await (await server.conn(1)).message(0); // reopened, no snapshot yet
      release(snapA(400_000n, 1790377187000));
      await sleep(30);
      expect(c.isSynced("A")).toBe(false);
      expect(c.isStale("A")).toBe(true);
    });

    it("resyncs after a reconnect even when the grace resync was blocked by a discarded one", async () => {
      let release!: (v: OrderBookSnapshot) => void;
      let n = 0;
      const resync = vi.fn(() =>
        ++n === 1
          ? new Promise<OrderBookSnapshot>((r) => (release = r))
          : Promise.resolve(snapA(410_000n, 1790377189000)),
      );
      const c = make({ resync, resyncMinIntervalMs: 10, resyncMaxIntervalMs: 20, snapshotGraceMs: 30 });
      const s = await outOfSync(c, resync);
      s.socket.terminate();
      await (await server.conn(1)).message(0); // reopened; the market is quiet, no WS snapshot
      await sleep(80); // the grace timer fired while the first resync was still pending
      expect(resync).toHaveBeenCalledTimes(1);
      release(snapA(400_000n, 1790377187000));
      await waitFor(() => c.isSynced("A"));
      expect(resync).toHaveBeenCalledTimes(2);
      expect(c.isStale("A")).toBe(false);
      expect(c.best("A")).toMatchObject({ bid: { price: 410_000n } });
    });
  });

  it("drops early deltas silently within the grace period", async () => {
    const resync = vi.fn();
    const c = make({ snapshotGraceMs: 5_000, resync });
    c.subscribe(["A"]);
    const s = await server.conn(0);
    await s.message(0);
    s.send(priceChange(change("A", "0.5", "1", "BUY", "0.5", "0.6")));
    await sleep(30);
    expect(resync).not.toHaveBeenCalled();
  });

  it("checks best_bid_ask events against the book", async () => {
    const resync = vi.fn();
    const events: unknown[] = [];
    const c = make({ resync, onBestBidAsk: (e) => events.push(e) });
    c.subscribe(["A"]);
    const s = await server.conn(0);
    await s.message(0);
    s.send(book("A", [["0.5", "1"]], [["0.52", "1"]]));
    await waitFor(() => c.isSynced("A"));
    s.send({
      event_type: "best_bid_ask",
      market: MKT,
      asset_id: "A",
      best_bid: "0.5",
      best_ask: "0.52",
      spread: "0.02",
      timestamp: "1790377185500",
    });
    await waitFor(() => events.length === 1);
    expect(resync).not.toHaveBeenCalled();
    // An older event is not a control.
    s.send({
      event_type: "best_bid_ask",
      market: MKT,
      asset_id: "A",
      best_bid: "0.4",
      best_ask: "0.52",
      timestamp: "1790377184000",
    });
    await waitFor(() => events.length === 2);
    expect(resync).not.toHaveBeenCalled();
    s.send({
      event_type: "best_bid_ask",
      market: MKT,
      asset_id: "A",
      best_bid: "0.4",
      best_ask: "0.52",
      timestamp: "1790377186000",
    });
    await waitFor(() => resync.mock.calls.length === 1);
    expect(events[0]).toMatchObject({ bestBid: 500_000n, bestAsk: 520_000n, spread: 20_000n });
  });

  it("marks assets stale while disconnected, resubscribes on reconnect and clears on the new snapshot", async () => {
    const stale: [string[], boolean][] = [];
    const c = make({ onStale: (ids, s) => stale.push([[...ids].sort(), s]) });
    c.subscribe(["A", "B"]);
    const s0 = await server.conn(0);
    await s0.message(0);
    s0.send([book("A", [["0.5", "1"]], []), book("B", [["0.4", "1"]], [])]);
    await waitFor(() => !c.isStale("A") && !c.isStale("B"));
    s0.socket.terminate();
    await waitFor(() => c.isStale("A"));
    expect(c.isStale("B")).toBe(true);
    // The last book stays readable, flagged stale.
    expect(c.best("A")).toMatchObject({ stale: true, bid: { price: 500_000n } });
    const s1 = await server.conn(1);
    expect(await s1.json(0)).toEqual({ assets_ids: ["A", "B"], type: "market", custom_feature_enabled: true });
    expect(c.isStale("A")).toBe(true);
    s1.send(book("A", [["0.55", "1"]], []));
    await waitFor(() => !c.isStale("A"));
    expect(c.isStale("B")).toBe(true);
    expect(stale).toEqual([
      [["A", "B"], true],
      [["A"], false],
      [["B"], false],
      [["A", "B"], true],
      [["A"], false],
    ]);
  });

  it("parses the other typed events", async () => {
    const got: Record<string, unknown> = {};
    const c = make({
      onLastTradePrice: (e) => (got.ltp = e),
      onTickSizeChange: (e) => (got.tick = e),
      onNewMarket: (e) => (got.nm = e),
      onMarketResolved: (e) => (got.res = e),
    });
    c.subscribe(["A"]);
    const s = await server.conn(0);
    await s.message(0);
    s.send([
      {
        event_type: "last_trade_price",
        market: MKT,
        asset_id: "A",
        price: "0.52",
        size: "5",
        fee_rate_bps: "0",
        side: "BUY",
        timestamp: "1790377186000",
        transaction_hash: "0xabc",
      },
      {
        event_type: "tick_size_change",
        market: MKT,
        asset_id: "A",
        old_tick_size: "0.01",
        new_tick_size: "0.001",
        timestamp: "1790377186000",
      },
      {
        event_type: "new_market",
        id: "1",
        market: MKT,
        question: "Q?",
        assets_ids: ["x", "y"],
        outcomes: ["Yes", "No"],
        active: true,
        order_price_min_tick_size: "0.01",
        timestamp: "1790377186000",
      },
      {
        event_type: "market_resolved",
        market: MKT,
        assets_ids: ["x", "y"],
        winning_asset_id: "x",
        winning_outcome: "Yes",
        timestamp: "1790377186",
      },
    ]);
    await waitFor(() => Object.keys(got).length === 4);
    expect(got.ltp).toMatchObject({
      price: 520_000n,
      size: 5_000_000n,
      side: "BUY",
      feeRateBps: 0,
      transactionHash: "0xabc",
    });
    expect(got.tick).toMatchObject({ oldTickSize: "0.01", newTickSize: "0.001" });
    expect(got.nm).toMatchObject({ conditionId: MKT, assetIds: ["x", "y"], tickSize: "0.01", active: true });
    expect(got.res).toMatchObject({ winningAssetId: "x", assetIds: ["x", "y"], timestamp: 1790377186000 });
  });

  it("replays a real capture: books stay consistent with the venue best prices", async () => {
    const frames = readFileSync(new URL("../../../test/fixtures/ws/polymarket-market.jsonl", import.meta.url), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string);
    const { logger, lines } = captureLogger();
    const resync = vi.fn();
    const counts: Record<string, number> = {};
    const bump = (k: string) => () => (counts[k] = (counts[k] ?? 0) + 1);
    const assets = [
      "111344475342969784116702975577723982549674037196345086059563486202499238579830",
      "23545193122217391289335133742859160842475987880562465754342378273033942179195",
    ];
    const c = make({
      logger,
      resync,
      onBook: bump("book"),
      onPriceChange: bump("price_change"),
      onBestBidAsk: bump("best_bid_ask"),
      onLastTradePrice: bump("last_trade_price"),
      onNewMarket: bump("new_market"),
    });
    const s: ServerConn = await (async () => {
      c.subscribe(assets);
      const conn = await server.conn(0);
      await conn.message(0);
      return conn;
    })();
    // The second market of the capture as well.
    const first = JSON.parse(frames[4]!) as { asset_id: string }[];
    c.subscribe(first.map((b) => b.asset_id));
    await s.message(1);
    for (const f of frames) s.send(f);
    await waitFor(() => (counts.new_market ?? 0) >= 1);
    await sleep(20);
    expect(counts.book).toBe(6);
    expect(counts.price_change).toBeGreaterThan(25);
    expect(counts.best_bid_ask).toBe(2);
    expect(counts.last_trade_price).toBe(1);
    expect(resync).not.toHaveBeenCalled();
    for (const a of c.subscribed()) expect(c.isSynced(a)).toBe(true);
    const b = c.best(assets[0]!)!;
    expect(b.bid!.price).toBeLessThan(b.ask!.price);
    expect(lines.some((l) => l.includes("INVALID MESSAGE"))).toBe(true);
  });
});
