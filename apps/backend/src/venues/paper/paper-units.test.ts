import { ONE } from "@astra/shared";
import { describe, expect, it } from "vitest";
import type { Resolution } from "../polymarket/data-api.js";
import type { RouteInfo } from "../sim/exchange/server.js";
import { market, UP, DOWN, COND } from "../sim/exchange/test-kit.js";
import { simMarketOf, type SimMarket } from "../sim/exchange/core.js";
import { decodeBig, encodeBig } from "./codec.js";
import { classify, LatencyModel, sampleHistogram } from "./latency.js";
import { MarketRefresh } from "./market-refresh.js";
import { outcomeOf } from "./resolver.js";
import { RestBudget } from "./rest-budget.js";
import { isUpDown } from "./runtime.js";
import type { RttHistogram } from "./types.js";

describe("paper codec", () => {
  it("round-trips bigints anywhere in a JSON value", () => {
    const v = { a: 1n, b: [2n, { c: -3n, d: "x" }], e: null, f: 1.5, g: { $n: 7n }, h: { n: "9" } };
    const back = decodeBig(JSON.parse(JSON.stringify(encodeBig(v))));
    expect(back).toEqual(v);
  });

  it("drops undefined fields like JSON does", () => {
    expect(decodeBig(JSON.parse(JSON.stringify(encodeBig({ a: undefined, b: 1n }))))).toEqual({ b: 1n });
  });
});

const route = (o: Partial<RouteInfo>): RouteInfo => ({
  method: "GET",
  path: "/data/orders",
  body: "",
  apiKey: "k",
  ...o,
});

describe("paper latency model", () => {
  it("classifies requests", () => {
    expect(classify(route({ method: "DELETE", path: "/order" }))).toBe("cancel");
    expect(classify(route({ method: "POST", path: "/order", body: JSON.stringify({ orderType: "FAK" }) }))).toBe(
      "post_marketable",
    );
    expect(
      classify(
        route({ method: "POST", path: "/orders", body: JSON.stringify([{ orderType: "GTC" }, { orderType: "FOK" }]) }),
      ),
    ).toBe("post_marketable");
    expect(classify(route({ method: "POST", path: "/order", body: JSON.stringify({ orderType: "GTC" }) }))).toBe(
      "post_resting",
    );
    expect(classify(route({ method: "POST", path: "/order", body: "{not json" }))).toBe("post_resting");
    expect(classify(route({}))).toBe("read");
  });

  it("off: no delay, effective time is the arrival", async () => {
    const m = new LatencyModel({ mode: "off" });
    m.observeLag(300);
    expect(m.rtt("post_marketable")).toBe(0);
    expect(m.lag).toBe(0);
    expect(m.effectiveAt("k", 1000, 50)).toBe(1000);
    const slept: number[] = [];
    const m2 = new LatencyModel({ mode: "off", sleep: async (ms) => void slept.push(ms) });
    let committed = false;
    const r = await m2.around(
      route({}),
      async () => 42,
      async () => void (committed = true),
    );
    expect(r).toBe(42);
    expect(committed).toBe(true);
    expect(slept).toEqual([]);
  });

  it("model: fallback RTT stays in plausible bounds", () => {
    let seed = 1;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const m = new LatencyModel({ mode: "model", random });
    const posts = Array.from({ length: 5000 }, () => m.rtt("post_marketable")).sort((a, b) => a - b);
    const cancels = Array.from({ length: 5000 }, () => m.rtt("cancel")).sort((a, b) => a - b);
    expect(posts[0]!).toBeGreaterThan(40);
    const p50 = posts[2500]!;
    const p99 = posts[4950]!;
    expect(p50).toBeGreaterThan(55);
    expect(p50).toBeLessThan(68);
    expect(p99).toBeGreaterThan(85);
    expect(p99).toBeLessThan(110);
    expect(cancels[4950]!).toBeGreaterThan(110);
    expect(cancels[4950]!).toBeLessThan(145);
  });

  it("model: samples the live histogram once it has ≥ 200 observations", () => {
    const h: RttHistogram = { le: [0.05, 0.1], counts: [0, 300], count: 300, sum: 20 };
    const m = new LatencyModel({ mode: "model", random: () => 0.5 });
    m.setCalibration({
      windowMs: 86_400_000,
      ops: { post_resting: h, cancel: { ...h, count: 100, counts: [0, 100] } },
    });
    expect(m.calibrated("post_resting")).toBe(true);
    expect(m.calibrated("cancel")).toBe(false);
    expect(m.rtt("post_resting")).toBeCloseTo(75, 6);
    expect(sampleHistogram(h, 0)).toBeCloseTo(0.05, 9);
    expect(sampleHistogram(h, 1)).toBeCloseTo(0.1, 9);
    // Above the last bound: the last bound.
    expect(sampleHistogram({ le: [0.05], counts: [10], count: 20, sum: 1 }, 0.9)).toBe(0.05);
  });

  it("model: effective time is t + RTT/2 + L̂, monotone per API key", () => {
    const m = new LatencyModel({ mode: "model" });
    m.observeLag(20);
    expect(m.lag).toBe(20);
    m.observeLag(10_000); // clipped to 500 ms, EWMA 0.05
    expect(m.lag).toBeCloseTo(20 + 0.05 * 480, 9);
    m.observeLag(-5); // clipped to 0
    const lag = m.lag;
    expect(m.effectiveAt("a", 1000, 100)).toBeCloseTo(1050 + lag, 9);
    // A later request with a short RTT never takes effect before the previous one of the same key.
    expect(m.effectiveAt("a", 1001, 0)).toBeCloseTo(1050 + lag, 9);
    // Another key is independent.
    expect(m.effectiveAt("b", 1001, 0)).toBeCloseTo(1001 + lag, 9);
  });

  it("model: around waits for the effective time, runs, commits, answers not before t + RTT", async () => {
    let clock = 0;
    const log: string[] = [];
    const m = new LatencyModel({
      mode: "model",
      random: () => 0.5,
      now: () => clock,
      sleep: async (ms) => {
        log.push(`sleep ${Math.trunc(0.5 + ms)}`);
        clock += ms;
      },
    });
    m.setCalibration({ windowMs: 1, ops: { read: { le: [0.1], counts: [300], count: 300, sum: 1 } } });
    const r = await m.around(
      route({}),
      async () => {
        log.push(`run@${Math.trunc(0.5 + clock)}`);
        return "ok";
      },
      async () => {
        log.push("commit");
        clock += 10;
      },
    );
    expect(r).toBe("ok");
    expect(log).toEqual(["sleep 25", "run@25", "commit", "sleep 15"]);
    expect(Math.trunc(0.5 + clock)).toBe(50);
  });
});

const resolution = (o: Partial<Resolution>): Resolution =>
  ({
    conditionId: COND,
    questionId: null,
    status: "resolved",
    kind: "resolved",
    payouts: null,
    winnerIndex: null,
    wasDisputed: false,
    resolvedAt: null,
    lastUpdatedAt: null,
    transactionHash: null,
    ...o,
  }) as Resolution;

describe("paper resolver", () => {
  it("maps Data API resolutions to payout vectors", () => {
    expect(outcomeOf(resolution({ kind: "resolved", payouts: [ONE, 0n] }), 2)).toEqual([ONE, 0n]);
    expect(outcomeOf(resolution({ kind: "resolved", payouts: [ONE / 2n, ONE / 2n] }), 2)).toEqual([ONE / 2n, ONE / 2n]);
    expect(outcomeOf(resolution({ kind: "canceled", payouts: [ONE / 2n, ONE / 2n] }), 2)).toBe("voided");
    expect(outcomeOf(resolution({ kind: "pending" }), 2)).toBeNull();
    expect(outcomeOf(resolution({ kind: "resolved", payouts: null }), 2)).toBeNull();
    expect(outcomeOf(resolution({ kind: "resolved", payouts: [ONE, 0n] }), 3)).toBeNull();
  });
});

describe("paper REST budget", () => {
  it("lets perSec requests through at once, then paces", async () => {
    let t = 0;
    const b = new RestBudget(5, () => t);
    const done: number[] = [];
    for (let i = 0; i < 7; i++) void b.take().then(() => done.push(i));
    await new Promise((r) => setImmediate(r));
    expect(done).toEqual([0, 1, 2, 3, 4]);
    t += 400; // two tokens
    await new Promise((r) => setTimeout(r, 250));
    expect(done).toEqual([0, 1, 2, 3, 4, 5, 6]);
    b.stop();
  });

  it("stop releases the waiters", async () => {
    const b = new RestBudget(1, () => 0);
    await b.take();
    const p = b.take();
    b.stop();
    await expect(p).resolves.toBeUndefined();
  });
});

describe("paper market refresh", () => {
  it("polls every market on the full period and markets near their end every tick", async () => {
    let now = 1_000_000;
    const far: SimMarket = simMarketOf(market({ conditionId: `0x${"01".repeat(32)}`, endDate: now + 3_600_000 }));
    const near: SimMarket = simMarketOf(market({ conditionId: `0x${"02".repeat(32)}`, endDate: now + 5_000 }));
    const closed: SimMarket = simMarketOf(market({ conditionId: `0x${"03".repeat(32)}`, closed: true }));
    const fetched: string[][] = [];
    const applied: string[] = [];
    const r = new MarketRefresh({
      budget: new RestBudget(1000),
      fetch: async (ids) => {
        fetched.push([...ids]);
        return ids.map((id) => ({
          conditionId: id,
          closed: id === near.conditionId,
          acceptingOrders: id !== near.conditionId,
        }));
      },
      active: () => [far, near, closed],
      apply: (m, s) => {
        applied.push(m.conditionId);
        m.closed = s.closed;
        m.acceptingOrders = s.acceptingOrders;
      },
      now: () => now,
    });
    expect(r.due().full).toBe(true);
    await r.runOnce();
    expect(fetched).toEqual([[far.conditionId, near.conditionId]]);
    expect(applied).toEqual([near.conditionId]);
    expect(near.closed).toBe(true);
    now += 2_000;
    expect(r.due()).toEqual({ markets: [], full: false }); // the near one is closed now
    near.closed = false;
    expect(r.due().markets.map((m) => m.conditionId)).toEqual([near.conditionId]);
    now += 30_000;
    expect(r.due().full).toBe(true);
  });

  it("is single-flight", async () => {
    let calls = 0;
    let release!: () => void;
    const r = new MarketRefresh({
      budget: new RestBudget(1000),
      fetch: async (ids) => {
        calls++;
        await new Promise<void>((res) => (release = res));
        return ids.map((id) => ({ conditionId: id, closed: false, acceptingOrders: true }));
      },
      active: () => [simMarketOf(market())],
      apply: () => {},
    });
    const a = r.runOnce();
    const b = r.runOnce();
    expect(a).toBe(b);
    await new Promise((res) => setImmediate(res));
    release();
    await a;
    expect(calls).toBe(1);
  });
});

describe("paper up/down markets", () => {
  it("recognizes Up / Down outcome pairs", () => {
    expect(isUpDown(market())).toBe(true);
    expect(
      isUpDown(
        market({
          tokens: [
            { tokenId: UP, outcome: "Yes" },
            { tokenId: DOWN, outcome: "No" },
          ],
        }),
      ),
    ).toBe(false);
  });
});
