import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import type { ReplayRecord } from "../../venues/sim/replay/records.js";
import { runBacktest } from "../host.js";
import { klineFrames } from "./binance.js";
import { bookFrames, chainlinkFrames, tradeFrames } from "./convert.js";
import { datasetRecords, prepareDataset, type RowSource } from "./dataset.js";
import { windowInfo, windowRecords } from "./gamma.js";
import { writeAtomic } from "./http.js";
import type { Row } from "./parquet.js";

// A real window (fixture): BTC 15m 2026-09-26 00:00–00:15, resolved Down at 00:16:27.
const SLUG = "btc-updown-15m-1790380800";
const START = Date.UTC(2026, 8, 26);
const [UP, DOWN] = [
  "91996660634639421729016375923235138135219246469718375518844767466428920348783",
  "88803615629232679056344193496612080570832133896189687712066910004372254234299",
];
const us = (ms: number) => BigInt(ms) * 1000n;

const book = (ms: number, token: string, outcome: string, bid: string, ask: string): Row => ({
  timestamp_us: us(ms - 50),
  local_timestamp_us: us(ms),
  market_id: "m",
  asset_id: token,
  outcome,
  bid_price_0: bid,
  bid_size_0: "500",
  bid_price_1: (Number(bid) - 0.01).toFixed(2),
  bid_size_1: "800",
  ask_price_0: ask,
  ask_size_0: "500",
  ask_price_1: (Number(ask) + 0.01).toFixed(2),
  ask_size_1: "800",
});

/** BTC 100 000 until 30 s into the window, then 99 500 (−0.5 %): a Down entry for `minMovePct` 0.3. */
function chainlinkRows(fromMs: number, toMs: number): Row[] {
  const rows: Row[] = [];
  for (let t = fromMs; t < toMs; t += 1000) {
    rows.push({
      timestamp_us: us(t),
      server_timestamp_us: us(t + 100),
      local_timestamp_us: us(t + 150),
      asset_id: "btcusd",
      price: t < START + 30_000 ? "100000.123456789012" : "99500",
    });
  }
  return rows;
}

const source: RowSource = {
  async rows(channel, date, id) {
    if (channel === "crypto_prices") {
      if (date === "2026-09-25") return chainlinkRows(START - 120_000, START);
      if (date === "2026-09-26") return chainlinkRows(START, START + 25 * 60_000);
      return null;
    }
    if ("assetId" in id || date !== "2026-09-26") return null;
    const [token, sign] = id.outcome === "Up" ? [UP, 1] : [DOWN, -1];
    if (channel === "trades")
      return [
        {
          timestamp_us: us(START + 5_000),
          local_timestamp_us: us(START + 5_050),
          market_id: "m",
          asset_id: token,
          origin_asset_id: token,
          price: "0.5",
          size: "10",
          side: "buy",
        },
      ];
    const mid = (p: number) => (0.5 + sign * p).toFixed(2);
    return [
      book(START - 60_000, token, id.outcome, mid(-0.01), mid(0.01)),
      book(START + 31_000, token, id.outcome, mid(-0.21), mid(-0.19)),
    ];
  },
};

describe("backtest dataset", () => {
  const dirs: string[] = [];
  afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

  it("prepares a window from Telonex-shaped rows and replays it through the engine", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "astra-bt-"));
    dirs.push(cacheDir);
    await mkdir(join(cacheDir, "gamma", "events"), { recursive: true });
    await copyFile(
      join(import.meta.dirname, "__fixtures__", `${SLUG}.json`),
      join(cacheDir, "gamma", "events", `${SLUG}.json`),
    );
    await writeAtomic(join(cacheDir, "binance", "BTCUSDT", "BTCUSDT-1s-2026-09-26.zip.missing"), "");
    const spec = { cacheDir, asset: "btc" as const, from: "2026-09-26T00:00", to: "2026-09-26T00:15" };

    const res = await prepareDataset(spec, source);
    expect(res.missingWindows).toEqual([]);
    expect(res.windows).toHaveLength(1);
    const [w] = res.windows;
    expect(w).toMatchObject({ slug: SLUG, winner: 1, twapWinner: 1, tradeFrames: 2 });

    const r = await runBacktest({
      records: datasetRecords(spec, START, START + 15 * 60_000),
      strategyId: "crypto-updown-momentum",
      params: {
        entryWindowSec: 180,
        minMovePct: "0.3",
        maxEntryPrice: "0.85",
        orderSizeUsd: "10",
        takeProfitPrice: "0.97",
        maxEntriesPerMarket: 1,
        direction: "momentum",
      },
      marketIds: ["10192"],
      budget: "100",
      startMs: START,
      endMs: START + 20 * 60_000,
    });
    expect(r.error).toBeNull();
    expect(r.logs.filter((l) => l.level === "ERROR")).toEqual([]);
    // Down at its best ask 0.69 once BTC is 0.5 % below the opening TWAP.
    expect(r.trades[0]).toMatchObject({ side: "BUY", outcome: "Down", price: 690_000n });
    expect(r.trades[0]!.ts).toBeGreaterThanOrEqual(START + 31_000);
  });

  it("lists a window without anything that was only known after it closed", async () => {
    const ev = JSON.parse(await readFile(join(import.meta.dirname, "__fixtures__", `${SLUG}.json`), "utf8")) as Record<
      string,
      unknown
    >;
    const [listed, ended, closed] = windowRecords(ev, windowInfo(ev)!, START - 20 * 60_000);
    const data = (r: ReplayRecord) => (r.msg as { data: Record<string, unknown> }).data;
    const market = (r: ReplayRecord) =>
      Array.isArray(data(r).markets) ? (data(r).markets as Record<string, unknown>[])[0]! : data(r);
    for (const r of [listed!, ended!]) {
      expect(market(r)).toMatchObject({ closed: false, outcomePrices: '["0.5","0.5"]' });
      const keys = [...Object.keys(data(r)), ...Object.keys(market(r))].join(" ");
      expect(keys).not.toMatch(/closedTime|eventMetadata|PriceChange|lastTradePrice|bestAsk|volume|openInterest|uma/);
    }
    expect(closed!.t).toBe(Date.UTC(2026, 8, 26, 0, 16, 27));
    expect(market(closed!)).toMatchObject({ closed: true, outcomePrices: '["0", "1"]' });
  });

  it("keeps the feeds across midnight when the period does not start on the hour", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "astra-bt-"));
    dirs.push(cacheDir);
    const minute = 60_000;
    for (const date of ["2026-09-26", "2026-09-27"]) {
      const lines: string[] = [];
      for (let t = Date.parse(`${date}T00:00:00Z`), i = 0; i < 24 * 60; i++)
        lines.push(JSON.stringify({ t: t + i * minute, source: "polybolt", msg: {} }));
      await writeAtomic(
        join(cacheDir, "replay", "btc", "polybolt", `${date}.ndjson.gz`),
        gzipSync(Buffer.from(lines.join("\n"))),
      );
    }
    const from = Date.UTC(2026, 8, 26, 22, 30);
    const to = Date.UTC(2026, 8, 27, 1, 45);
    const times: number[] = [];
    const spec = { cacheDir, asset: "btc" as const, from: "2026-09-26T22:30", to: "2026-09-27T01:45" };
    for await (const batch of datasetRecords(spec, from, to, to)) for (const r of batch) times.push(r.t);
    expect(times).toEqual(Array.from({ length: 195 }, (_, i) => from + i * minute));
  });

  it("converts book rows to a snapshot and level diffs, and drops mirrored trades", () => {
    const span = { fromMs: START, toMs: START + 60_000 };
    const rows = [
      book(START - 1000, UP, "Up", "0.49", "0.51"),
      book(START + 1000, UP, "Up", "0.50", "0.51"),
      book(START + 2000, UP, "Up", "0.501", "0.51"),
    ];
    const f = bookFrames(rows, span).map((r) => r.msg as Record<string, unknown>);
    expect(f.map((m) => m.event_type)).toEqual(["book", "price_change", "tick_size_change", "price_change"]);
    expect(f[0]).toMatchObject({
      bids: [
        { price: "0.48", size: "800" },
        { price: "0.49", size: "500" },
      ],
      tick_size: "0.01",
    });
    const items = f[1]!.price_changes as Record<string, string>[];
    // 0.48 removed, 0.5 added, 0.49 → 800; each item carries the best bid after it.
    expect(items.map((i) => [i.price, i.size, i.best_bid])).toEqual([
      ["0.48", "0", "0.49"],
      ["0.5", "500", "0.5"],
      ["0.49", "800", "0.5"],
    ]);
    // Coalesced to 100 ms buckets: the 0.50 row is superseded by the 0.501 row 40 ms later, emitted at its time.
    const late = [...rows.slice(0, 2), book(START + 1040, UP, "Up", "0.501", "0.51")];
    const c = bookFrames(late, span, 100);
    expect(c.map((r) => [r.t, (r.msg as Record<string, unknown>).event_type])).toEqual([
      [START, "book"],
      [START + 1040, "tick_size_change"],
      [START + 1040, "price_change"],
    ]);
    const trades = tradeFrames(
      [
        {
          timestamp_us: us(START + 10),
          local_timestamp_us: us(START + 20),
          market_id: "m",
          asset_id: UP,
          origin_asset_id: UP,
          price: "0.5",
          size: "3",
          side: "sell",
        },
        {
          timestamp_us: us(START + 10),
          local_timestamp_us: us(START + 20),
          market_id: "m",
          asset_id: UP,
          origin_asset_id: DOWN,
          price: "0.5",
          size: "3",
          side: "buy",
        },
      ],
      span,
    );
    expect(trades.map((t) => (t.msg as Record<string, unknown>).side)).toEqual(["SELL"]);
  });

  it("computes the 60 s TWAP of per-second last prices, seeded by earlier ticks", () => {
    const rows: Row[] = [0, 1, 2].map((s) => ({ timestamp_us: us(START + s * 1000), price: String(100 + s) }));
    rows.push({ timestamp_us: us(START - 60_000), price: "40" }, { timestamp_us: us(START + 2000), price: "999" });
    const twaps = chainlinkFrames(rows, "btcusd", { fromMs: START, toMs: START + 10_000 })
      .map((r) => r.msg as { channel: string; payload: { full_accuracy_value: string } })
      .filter((m) => m.channel === "price.crypto.twap")
      .map((m) => m.payload.full_accuracy_value);
    // START: 59 s of 40 (forward-filled) + 100 → 41; then the oldest second rolls off each tick.
    expect(twaps).toEqual(["41", "42.01666666", "43.05"]);
  });

  it("turns 1 s klines (ms or µs open times) into bookTicker frames at the second's close", () => {
    const csv = `${START},1,2,0.5,1.5,7,x\n${START * 1000 + 1_000_000},1.5,2,1,1.25,3,x\n`;
    expect(klineFrames(csv, "BTCUSDT").map((r) => [r.t, (r.msg as { data: { b: string; a: string } }).data.b])).toEqual(
      [
        [START + 1000, "1.5"],
        [START + 2000, "1.25"],
      ],
    );
  });
});
