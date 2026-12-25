import { describe, expect, it } from "vitest";
import { generateSimSession } from "../venues/sim/replay/generate.js";
import { DEFAULT_RISK, runBacktest } from "./host.js";

const MOMENTUM = {
  records: [] as ReturnType<typeof generateSimSession>["records"],
  strategyId: "crypto-updown-momentum",
  params: {
    entryWindowSec: 180,
    minMovePct: "0.05",
    maxEntryPrice: "0.95",
    orderSizeUsd: "10",
    takeProfitPrice: "0.99",
    maxEntriesPerMarket: 1,
    direction: "momentum",
  },
  marketIds: ["10192"],
  budget: "100",
  allLogs: true,
};

describe("runBacktest", () => {
  it("honours the trading schedule: no BUY inside a block window", async () => {
    const s = generateSimSession({ seed: 1, tailSec: 600 });
    const base = await runBacktest({ ...MOMENTUM, records: s.records });
    const entry = base.trades.find((t) => t.side === "BUY")!;
    // Block the 10 minutes around the entry (UTC).
    const from = Math.floor(entry.ts / 60_000) * 60_000 - 5 * 60_000;
    const to = from + 10 * 60_000;
    const hm = (t: number) => new Date(t).toISOString().slice(11, 16);
    const day = ((new Date(from).getUTCDay() + 6) % 7) + 1;
    expect(hm(from) < hm(to)).toBe(true); // the window doesn't cross midnight
    const r = await runBacktest({
      ...MOMENTUM,
      records: s.records,
      risk: {
        ...DEFAULT_RISK,
        schedule: { mode: "block", timezone: "UTC", windows: [{ days: [day], start: hm(from), end: hm(to) }] },
      },
    });
    expect(r.error).toBeNull();
    expect(r.logs.filter((l) => /^Placed \S+ BUY /.test(l.message) && l.ts >= from && l.ts < to)).toEqual([]);
    expect(r.trades.filter((t) => t.side === "BUY" && t.ts >= from && t.ts < to)).toEqual([]);
    expect(
      r.logs.some((l) => /^(Trading schedule: new entries blocked|Started outside trading hours)/.test(l.message)),
    ).toBe(true);
    expect(r.logs.some((l) => l.message.startsWith("Order rejected"))).toBe(false);
  });

  it("runs the momentum strategy over a replay session through the engine and the paper matching model", async () => {
    const s = generateSimSession({ seed: 1, tailSec: 600 });
    const r = await runBacktest({ ...MOMENTUM, records: s.records });
    expect(r.error).toBeNull();
    expect(r.status).toBe("running");
    const msgs = r.logs.map((l) => l.message);
    expect(msgs.some((m) => m.startsWith("Opening price of"))).toBe(true);
    // One entry (a taker BUY at ≤ maxEntryPrice), then the take-profit SELL rests at 0.99.
    expect(r.trades).toHaveLength(1);
    const [buy] = r.trades;
    expect(buy).toMatchObject({ side: "BUY", role: "taker", amount: 10_000_000n });
    expect(buy!.price).toBeLessThanOrEqual(950_000n);
    expect(buy!.fee).toBeGreaterThan(0n);
    // The take-profit is rejected until the BUY is MINED (3 s): at once and after 1 s, then it rests.
    expect(r.stats.ordersSent).toBe(4);
    expect(msgs.filter((m) => m.startsWith("Take-profit rejected: not enough balance"))).toHaveLength(2);
    const tp = r.logs.find((l) => l.message.startsWith("Placed LIMIT SELL"));
    const fill = r.logs.find((l) => l.message.startsWith("Filled"));
    // 95¢ is the limit of the order; the fill line has the price it got.
    expect(msgs).toContainEqual(expect.stringMatching(/^Placed MARKET BUY \$10\.00 Down, worst price 95¢ \(order /));
    expect(tp!.ts - fill!.ts).toBe(3_000);
    expect(r.acct!.tradesCount).toBe(1);
    expect(r.acct!.cash).toBe(100_000_000n - 10_000_000n - buy!.fee);
    expect(r.logs.filter((l) => l.level === "ERROR")).toEqual([]);
  });

  it("gives the same trades, logs and equity on every run", async () => {
    const run = async () => {
      const { trades, logs, equity, stats } = await runBacktest({
        ...MOMENTUM,
        records: generateSimSession({ seed: 1, tailSec: 600 }).records,
      });
      // Order ids are hashes over a random salt and a throw-away key; nothing else may differ.
      const messages = logs.map((l) => ({ ...l, message: l.message.replace(/0x[0-9a-f]+…[0-9a-f]+/g, "0x…") }));
      return { trades, messages, equity, ordersSent: stats.ordersSent };
    };
    expect(await run()).toEqual(await run());
  });

  it("lets an order reach the exchange only after latencyMs", async () => {
    const s = generateSimSession({ seed: 1, tailSec: 600 });
    const placedAt = async (latencyMs: number) => {
      const r = await runBacktest({ ...MOMENTUM, records: s.records, latencyMs });
      return r.logs.find((l) => l.message.startsWith("Placed MARKET BUY"))!.ts;
    };
    expect((await placedAt(700)) - (await placedAt(0))).toBe(700);
  });

  it("holds a marketable order for the venue's taker delay from the first order in a market", async () => {
    const s = generateSimSession({ seed: 1, tailSec: 600 });
    const placedAt = async (itodeMs: number) => {
      const r = await runBacktest({ ...MOMENTUM, records: s.records, itodeMs });
      return r.logs.find((l) => l.message.startsWith("Placed MARKET BUY"))!.ts;
    };
    expect((await placedAt(1_000)) - (await placedAt(0))).toBe(1_000);
  });
});
