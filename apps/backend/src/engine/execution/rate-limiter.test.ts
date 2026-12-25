import { afterEach, describe, expect, it } from "vitest";
import type { RateLimitInfo } from "../../venues/transport.js";
import { type Clock, Scheduler } from "../core/clock.js";
import type { RateBucket, RateLane, RateRequest } from "../ports.js";
import { TokenBucketRateLimiter } from "./rate-limiter.js";

const T0 = 1_700_000_000_000;

class FakeClock implements Clock {
  t = T0;
  now(): number {
    return this.t;
  }
  mono(): bigint {
    return BigInt(this.t) * 1_000_000n;
  }
}

interface Probe {
  req: RateRequest;
  sentAt: number;
  ranAt: number | null;
  runs: number;
  expires: number;
}

interface ProbeOpts {
  bucket?: RateBucket;
  lane?: RateLane;
  cost?: number;
  /** Queue timeout; default 500 ms for orders, `null` (never) for cancels. */
  timeoutMs?: number | null;
}

const live: TokenBucketRateLimiter[] = [];

function setup(tier?: string) {
  const clock = new FakeClock();
  const errors: unknown[] = [];
  const scheduler = new Scheduler(clock);
  const rl = new TokenBucketRateLimiter(clock, scheduler, { tier, onError: (e) => errors.push(e) });
  live.push(rl);
  /** Advances the fake clock 1 ms at a time, firing due timers. */
  const advance = (ms: number) => {
    for (let i = 0; i < ms; i++) {
      clock.t++;
      scheduler.runDue();
    }
  };
  const probe = (botId: string, o: ProbeOpts = {}): Probe => {
    const bucket = o.bucket ?? "order";
    const timeout = o.timeoutMs === undefined ? (bucket === "cancel" ? null : 500) : o.timeoutMs;
    const p = { sentAt: clock.now(), ranAt: null, runs: 0, expires: 0 } as unknown as Probe;
    p.req = {
      botId,
      bucket,
      cost: o.cost ?? 1,
      lane: o.lane ?? (bucket === "cancel" ? "priority" : "normal"),
      deadlineMs: timeout === null ? null : clock.now() + timeout,
      run: () => {
        p.runs++;
        p.ranAt = clock.now();
      },
      expire: () => {
        p.expires++;
      },
    };
    return p;
  };
  const send = (botId: string, o: ProbeOpts = {}): Probe => {
    const p = probe(botId, o);
    rl.request(p.req);
    return p;
  };
  const sendN = (n: number, botId: string, o: ProbeOpts = {}): Probe[] =>
    Array.from({ length: n }, () => send(botId, o));
  return { clock, scheduler, rl, errors, advance, probe, send, sendN };
}

const info = (r: Partial<RateLimitInfo>): RateLimitInfo => ({
  remaining: null,
  reset: null,
  tier: null,
  warning: false,
  retryAfterMs: null,
  ...r,
});

const ran = (ps: Probe[]) => ps.filter((p) => p.runs > 0).length;
/** Grants after the start instant (i.e. out of the queue, not the initial burst). */
const ranLater = (ps: Probe[]) => ps.filter((p) => p.ranAt !== null && p.ranAt > T0).length;
const onceEach = (ps: Probe[]) => ps.every((p) => p.runs + p.expires === 1);

afterEach(() => {
  for (const rl of live.splice(0)) rl.stop();
});

describe("TokenBucketRateLimiter: buckets (A.10)", () => {
  it("Standard orders: burst 60, then 40/s, one grant per 25 ms", () => {
    const { rl, advance, sendN } = setup();
    const ps = sendN(200, "a", { timeoutMs: null });
    expect(ran(ps)).toBe(60);
    expect(rl.queued("order")).toBe(140);
    advance(24);
    expect(ran(ps)).toBe(60);
    advance(1);
    expect(ran(ps)).toBe(61);
    advance(975);
    expect(ran(ps)).toBe(100);
    advance(2000);
    expect(ran(ps)).toBe(180);
    const times = ps.slice(60, 180).map((p) => p.ranAt as number);
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBe(25);
  });

  it("the cancel bucket is separate: burst 120, 80/s", () => {
    const { rl, advance, sendN } = setup();
    sendN(60, "a");
    expect(rl.available("order")).toBe(0);
    const cs = sendN(130, "a", { bucket: "cancel" });
    expect(ran(cs)).toBe(120);
    advance(125);
    expect(ran(cs)).toBe(130);
  });

  it("refill is capped at the burst", () => {
    const { rl, advance } = setup();
    expect(rl.tryAcquire("a", "order", 60)).toBe(true);
    advance(60_000);
    expect(rl.available("order")).toBe(60);
    expect(rl.tryAcquire("a", "order", 61)).toBe(false);
  });

  it("a batch costs N and waits for N tokens; above the capacity it is refused", () => {
    const { rl, advance, send, probe } = setup();
    expect(rl.tryAcquire("x", "order", 55)).toBe(true);
    const batch = send("a", { cost: 15, timeoutMs: null });
    advance(249); // 5 + 9.96 tokens
    expect(batch.runs).toBe(0);
    advance(1);
    expect(batch.runs).toBe(1);
    expect(rl.available("order")).toBe(0);
    expect(() => rl.request(probe("a", { cost: 61 }).req)).toThrow(RangeError);
    expect(() => rl.request(probe("a", { cost: 121, bucket: "cancel" }).req)).toThrow(RangeError);
    expect(() => rl.request(probe("a", { cost: 0 }).req)).toThrow(RangeError);
    expect(() => rl.request(probe("a", { cost: 1.5 }).req)).toThrow(RangeError);
    expect(rl.request(probe("a", { cost: 120, bucket: "cancel" }).req)).toBeUndefined();
    expect(rl.cancelChunk()).toBe(60);
  });

  it("tryAcquire takes without queueing and never jumps a queue", () => {
    const { rl, advance, send } = setup();
    expect(rl.tryAcquire("a", "order", 60)).toBe(true);
    expect(rl.tryAcquire("a", "order", 1)).toBe(false);
    expect(rl.queued()).toBe(0);
    const p = send("b", { cost: 2, timeoutMs: null });
    advance(30); // 1.2 tokens: enough for a 1, but b's 2 waits first
    expect(rl.tryAcquire("a", "order", 1)).toBe(false);
    advance(20);
    expect(p.runs).toBe(1);
  });
});

describe("TokenBucketRateLimiter: fairness", () => {
  it.each([2, 3, 5, 10, 20])("%i saturating bots split the budget evenly, FIFO per bot", (n) => {
    const { advance, sendN } = setup();
    const qs = Array.from({ length: n }, (_, i) => sendN(800, `bot${i}`, { timeoutMs: null }));
    advance(10_000);
    const later = qs.map(ranLater);
    expect(later.reduce((a, b) => a + b, 0)).toBe(400);
    for (const c of later) expect(c).toBeGreaterThanOrEqual(Math.floor(400 / n) - 1);
    for (const q of qs) {
      const k = ran(q);
      expect(q.slice(0, k).every((p) => p.runs === 1)).toBe(true);
      expect(q.slice(k).every((p) => p.runs === 0)).toBe(true);
    }
  });

  it.each([2, 5, 20])("N = %i: a bot within 1/N next to saturating bots is served at once", (n) => {
    const { advance, send, sendN } = setup();
    // The light bot orders every max(100, 30·N) ms: below its 1/N share of 40/s.
    const every = Math.max(100, 30 * n);
    const light = [send("light")];
    const noisy = Array.from({ length: n - 1 }, (_, i) => sendN(1000, `noisy${i}`, { timeoutMs: null }));
    for (let t = 0; t < 10_000; t += every) {
      advance(every);
      light.push(send("light"));
    }
    advance(100);
    expect(light.every((p) => p.runs === 1)).toBe(true);
    // Queue wait of every light order (p99 and max) is 0: the headroom leaves it a token.
    expect(Math.max(...light.map((p) => (p.ranAt as number) - p.sentAt))).toBe(0);
    // The noisy bots take the rest: at most the one-token headroom stays unused.
    const total = noisy.reduce((a, q) => a + ran(q), 0) + ran(light);
    expect(total).toBeGreaterThanOrEqual(60 + 404 - 2);
  });

  it("a bot asking more than 1/N is held to its share, the others keep theirs", () => {
    const { advance, sendN } = setup();
    const a = sendN(1000, "a", { timeoutMs: null });
    advance(1000); // alone: burst + the whole refill
    expect(ran(a)).toBe(100);
    const b = sendN(1000, "b", { timeoutMs: null });
    const c = sendN(1000, "c", { timeoutMs: null });
    advance(3000);
    expect(ran(b)).toBe(40);
    expect(ran(c)).toBe(40);
    expect(ran(a)).toBe(140);
  });

  it("round-robin is in tokens: a batching bot does not outrun a single-order bot", () => {
    const { advance, sendN } = setup();
    const batches = sendN(100, "batch", { cost: 15, timeoutMs: null });
    const singles = sendN(1000, "single", { timeoutMs: null });
    advance(10_000);
    const tb = ranLater(batches) * 15;
    const ts = ranLater(singles);
    expect(tb + ts).toBeGreaterThanOrEqual(400 - 15);
    expect(Math.abs(tb - ts)).toBeLessThanOrEqual(15);
  });

  it("a batch is not starved by singles of other bots", () => {
    const { advance, send, sendN } = setup();
    for (let i = 0; i < 3; i++) sendN(1000, `s${i}`, { timeoutMs: null });
    advance(110); // first round served (25, 50, 75), the second started at 100
    const batch = send("batch", { cost: 15 });
    advance(500);
    expect(batch.runs).toBe(1);
    expect(batch.ranAt).toBe(T0 + 100 + 375);
  });

  it("an idle bot banks nothing", () => {
    const { advance, sendN } = setup();
    const b = sendN(1000, "b", { timeoutMs: null });
    advance(5000);
    const before = ran(b);
    const a = sendN(1000, "a", { timeoutMs: null });
    advance(1000);
    expect(ran(a)).toBe(20);
    expect(ran(b) - before).toBe(20);
  });

  it("headroom: a saturating bot leaves one token per idle known bot", () => {
    const { rl, advance, send, sendN } = setup();
    for (const id of ["q1", "q2", "q3"]) send(id);
    advance(1000); // bucket full again
    const noisy = sendN(500, "noisy", { timeoutMs: null });
    expect(ran(noisy)).toBe(60); // uncontended burst
    advance(1000);
    // The first 3 refilled tokens build the headroom, the rest go to the noisy bot.
    expect(ran(noisy)).toBe(97);
    expect(rl.available("order")).toBe(3);
    const q = [send("q1"), send("q2"), send("q3")];
    expect(q.every((p) => p.runs === 1)).toBe(true);
    advance(1000);
    expect(ran(noisy)).toBe(134);
    // Removed bots stop holding headroom.
    for (const id of ["q1", "q2", "q3"]) rl.removeBot(id);
    expect(ran(noisy)).toBe(137);
  });
});

describe("TokenBucketRateLimiter: priority lane", () => {
  it("closing SELLs are granted before queued new orders", () => {
    const { rl, advance, send, sendN } = setup();
    expect(rl.tryAcquire("x", "order", 60)).toBe(true);
    const normal = sendN(5, "a");
    advance(10);
    const close = send("b", { lane: "priority" });
    advance(15);
    expect(close.runs).toBe(1);
    expect(ran(normal)).toBe(0);
    // a has a backlog: one token of headroom stays for the now idle b.
    advance(49);
    expect(ran(normal)).toBe(0);
    advance(1);
    expect(ran(normal)).toBe(1);
  });

  it("a priority request takes free tokens while a normal batch waits", () => {
    const { rl, advance, send } = setup();
    expect(rl.tryAcquire("x", "order", 55)).toBe(true);
    const batch = send("a", { cost: 15 });
    const close = send("b", { lane: "priority" });
    expect(close.runs).toBe(1);
    expect(batch.runs).toBe(0);
    // 4 left, 11 more to come.
    advance(274);
    expect(batch.runs).toBe(0);
    advance(1);
    expect(batch.runs).toBe(1);
  });

  it("the priority lane is round-robin between bots too", () => {
    const { rl, advance, sendN } = setup();
    expect(rl.tryAcquire("x", "order", 60)).toBe(true);
    const a = sendN(10, "a", { lane: "priority", timeoutMs: null });
    const b = sendN(10, "b", { lane: "priority", timeoutMs: null });
    advance(250);
    expect(ran(a)).toBe(5);
    expect(ran(b)).toBe(5);
  });
});

describe("TokenBucketRateLimiter: expiry", () => {
  it("expires at the deadline, exactly once, and never runs afterwards", () => {
    const { rl, advance, send, sendN } = setup();
    expect(rl.tryAcquire("x", "order", 60)).toBe(true);
    sendN(10, "x", { lane: "priority", timeoutMs: null });
    const p = send("a", { timeoutMs: 100 });
    advance(99);
    expect(p.expires).toBe(0);
    advance(1);
    expect(p.expires).toBe(1);
    // x got 25, 50, 75; from 100 on it leaves a token of headroom for the idle a.
    expect(rl.queued("order")).toBe(7);
    advance(2000);
    expect(p.runs).toBe(0);
    expect(p.expires).toBe(1);
  });

  it("a granted request never expires", () => {
    const { rl, advance, send } = setup();
    expect(rl.tryAcquire("x", "order", 60)).toBe(true);
    const p = send("a", { timeoutMs: 30 });
    advance(1000);
    expect(p.ranAt).toBe(T0 + 25);
    expect(p.expires).toBe(0);
  });

  it("the head waiting for tokens expires at its deadline and the next bot gets the tokens", () => {
    const { rl, advance, send } = setup();
    expect(rl.tryAcquire("x", "order", 60)).toBe(true);
    const batch = send("a", { cost: 15, timeoutMs: 200 });
    const single = send("b", { timeoutMs: 1000 });
    advance(199);
    expect(batch.runs + batch.expires + single.runs).toBe(0);
    advance(1);
    expect(batch.expires).toBe(1);
    expect(single.ranAt).toBe(T0 + 200);
  });

  it("a request that would queue with a past deadline expires at once; with tokens it runs", () => {
    const { rl, advance, send } = setup();
    expect(send("a", { timeoutMs: -1 }).runs).toBe(1);
    expect(rl.tryAcquire("x", "order", 59)).toBe(true);
    const p = send("a", { timeoutMs: 0 });
    expect(p.expires).toBe(1);
    advance(100);
    expect(p.runs).toBe(0);
  });

  it("one scheduler timer however many requests wait; every request ends exactly once", () => {
    const { rl, scheduler, advance, send } = setup();
    expect(rl.tryAcquire("x", "order", 60)).toBe(true);
    const ps: Probe[] = [];
    for (let i = 0; i < 500; i++) ps.push(send(`b${i % 7}`, { timeoutMs: 100 + (i % 13) * 37 }));
    for (let i = 0; i < 50; i++) ps.push(send(`c${i % 3}`, { bucket: "cancel" }));
    expect(scheduler.size).toBeLessThanOrEqual(1);
    advance(1000);
    expect(onceEach(ps)).toBe(true);
    expect(rl.queued()).toBe(0);
    expect(scheduler.size).toBe(0);
  });
});

describe("TokenBucketRateLimiter: 429 and headers", () => {
  it("retryAfter pauses every bucket; orders expire at their deadline, cancels wait and run", () => {
    const { rl, advance, send } = setup();
    rl.retryAfter(1000);
    expect(rl.tryAcquire("a", "cancel", 1)).toBe(false);
    const order = send("a");
    const cancels = [0, 1, 2].map(() => send("a", { bucket: "cancel", cost: 60 }));
    advance(500);
    expect(order.expires).toBe(1);
    expect(order.runs).toBe(0);
    advance(499);
    expect(ran(cancels)).toBe(0);
    advance(1);
    // Restarted from 0 at the 429: 80 tokens after 1 s → one chunk; the next once 60 are back (+500 ms), then +750 ms.
    expect(ran(cancels)).toBe(1);
    advance(500);
    expect(ran(cancels)).toBe(2);
    advance(750);
    expect(ran(cancels)).toBe(3);
    expect(cancels.every((c) => c.expires === 0)).toBe(true);
  });

  it("kill switch: 500 cancels in chunks of 60 finish without losses across repeated 429s", () => {
    const { rl, advance, send } = setup();
    const chunks: Probe[] = [];
    for (let left = 500; left > 0; left -= rl.cancelChunk()) {
      chunks.push(send("k", { bucket: "cancel", cost: Math.min(left, rl.cancelChunk()) }));
    }
    expect(chunks.length).toBe(9);
    expect(ran(chunks)).toBe(2);
    // The venue refuses two sent chunks: the caller reports the 429 and re-queues them.
    rl.retryAfter(1500);
    chunks.push(send("k", { bucket: "cancel", cost: 60 }), send("k", { bucket: "cancel", cost: 60 }));
    advance(700);
    rl.retryAfter(800);
    rl.removeBot("k");
    advance(10_000);
    expect(chunks.every((c) => c.runs === 1 && c.expires === 0)).toBe(true);
    expect(rl.queued()).toBe(0);
  });

  it("remaining clamps the local count down, never up", () => {
    const { rl, advance, send, sendN } = setup();
    rl.observe("order", info({ remaining: 5 }));
    expect(rl.available("order")).toBe(5);
    const ps = sendN(10, "a", { timeoutMs: null });
    expect(ran(ps)).toBe(5);
    rl.observe("order", info({ remaining: 50 }));
    expect(rl.available("order")).toBe(0);
    advance(125);
    expect(ran(ps)).toBe(10);
    rl.observe("cancel", info({ remaining: 0 }));
    expect(rl.available("order")).toBe(0);
    const c = send("a", { bucket: "cancel" });
    expect(c.runs).toBe(0);
    advance(13);
    expect(c.runs).toBe(1);
  });

  it("the tier header switches both buckets without raising the current count", () => {
    const { rl, advance } = setup();
    rl.observe("order", info({ tier: "Elite", remaining: 10 }));
    expect(rl.tier()).toBe("elite");
    expect(rl.limits("order")).toEqual({ rate: 600, burst: 900 });
    expect(rl.limits("cancel")).toEqual({ rate: 1200, burst: 1800 });
    expect(rl.available("order")).toBe(10);
    expect(rl.available("cancel")).toBe(120);
    advance(1000);
    expect(rl.available("order")).toBe(610);
    expect(rl.cancelChunk()).toBe(900);
    rl.observe("order", info({ tier: "standard" }));
    expect(rl.limits("order")).toEqual({ rate: 40, burst: 60 });
    expect(rl.available("order")).toBe(60);
  });

  it("an unknown tier keeps the current limits", () => {
    const { rl } = setup();
    rl.observe("order", info({ tier: "platinum-x", remaining: 60 }));
    expect(rl.tier()).toBe("standard");
    expect(rl.limits("order")).toEqual({ rate: 40, burst: 60 });
    expect(() => setup("platinum-x")).toThrow();
  });

  it("a tier upgrade grants waiting requests at the new rate", () => {
    const { rl, advance, sendN } = setup();
    expect(rl.tryAcquire("x", "order", 60)).toBe(true);
    const ps = sendN(30, "a", { timeoutMs: null });
    rl.observe("order", info({ tier: "elite" }));
    advance(50);
    expect(ran(ps)).toBe(30);
  });
});

describe("TokenBucketRateLimiter: removeBot, re-entrancy, stop", () => {
  it("removeBot expires queued orders of both lanes and keeps cancels", () => {
    const { rl, advance, send } = setup();
    expect(rl.tryAcquire("x", "order", 60)).toBe(true);
    expect(rl.tryAcquire("x", "cancel", 120)).toBe(true);
    const orders = [send("a"), send("a", { lane: "priority" })];
    const cancels = [send("a", { bucket: "cancel" }), send("a", { bucket: "cancel", cost: 10 })];
    const other = send("b");
    rl.removeBot("a");
    expect(orders.every((p) => p.expires === 1 && p.runs === 0)).toBe(true);
    expect(rl.queued("cancel")).toBe(2);
    advance(25);
    expect(other.runs).toBe(1);
    advance(200);
    expect(cancels.every((p) => p.runs === 1 && p.expires === 0)).toBe(true);
    expect(rl.queued()).toBe(0);
    rl.removeBot("nobody");
  });

  it("run() may request again", () => {
    const { rl, advance, probe } = setup();
    let runs = 0;
    const chain = (): RateRequest => ({
      ...probe("a", { timeoutMs: null }).req,
      run: () => {
        runs++;
        if (runs < 100) rl.request(chain());
      },
    });
    rl.request(chain());
    expect(runs).toBe(60);
    advance(1000);
    expect(runs).toBe(100);
  });

  it("a throwing callback is reported and does not stall the queue", () => {
    const { rl, errors, advance, probe } = setup();
    expect(rl.tryAcquire("x", "order", 60)).toBe(true);
    let ok = 0;
    const base = probe("a", { timeoutMs: null }).req;
    rl.request({
      ...base,
      run: () => {
        throw new Error("boom");
      },
    });
    rl.request({ ...base, run: () => ok++ });
    advance(50);
    expect(errors).toHaveLength(1);
    expect(ok).toBe(1);
  });

  it("stop clears the timer; later requests expire", () => {
    const { rl, scheduler, send } = setup();
    expect(rl.tryAcquire("x", "order", 60)).toBe(true);
    send("a");
    expect(scheduler.size).toBe(1);
    rl.stop();
    expect(scheduler.size).toBe(0);
    expect(rl.queued()).toBe(0);
    expect(send("a").expires).toBe(1);
    expect(rl.tryAcquire("a", "cancel", 1)).toBe(false);
  });
});

describe("TokenBucketRateLimiter: hot path", () => {
  it("request + grant averages well under 50 µs over 100k requests", () => {
    const { clock, scheduler, rl } = setup();
    let granted = 0;
    let expired = 0;
    const reqs: RateRequest[] = Array.from({ length: 16 }, (_, i) => ({
      botId: `bot${i}`,
      bucket: "order",
      cost: 1,
      lane: i === 0 ? "priority" : "normal",
      deadlineMs: null,
      run: () => granted++,
      expire: () => expired++,
    }));
    const n = 100_000;
    const t0 = performance.now();
    for (let i = 0; i < n; i++) {
      // 16 bots at 40 orders/s against a 40/s bucket: fast-path grants, queued grants and expiries.
      const r = reqs[i & 15];
      r.deadlineMs = clock.t + 500;
      rl.request(r);
      if ((i & 15) === 15) {
        clock.t += 25;
        scheduler.runDue();
      }
    }
    const perReqUs = ((performance.now() - t0) * 1000) / n;
    expect(granted + expired + rl.queued()).toBe(n);
    expect(granted).toBeGreaterThan(n / 20);
    expect(expired).toBeGreaterThan(n / 2);
    expect(perReqUs).toBeLessThan(50);
  });
});
