import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { MockAgent } from "undici";
import { Registry } from "prom-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VenueError } from "./errors.js";
import { venueMetrics } from "./metrics.js";
import { buildQuery, HttpTransport, parseRateLimit, routeOf, ServerClock, type RateLimitInfo } from "./transport.js";

const origin = "https://venue.test";
let agent: MockAgent;
let registry: Registry;
let seen: RateLimitInfo[];
let t: HttpTransport;

beforeEach(() => {
  agent = new MockAgent();
  agent.disableNetConnect();
  registry = new Registry();
  seen = [];
  t = new HttpTransport({
    origin,
    service: "clob",
    dispatcher: agent,
    metrics: venueMetrics(registry),
    onRateLimit: (i) => seen.push(i),
  });
});
afterEach(async () => {
  await t.close();
  await agent.close();
});

describe("HttpTransport", () => {
  it("parses lossless JSON, rate-limit headers and records metrics", async () => {
    agent
      .get(origin)
      .intercept({ path: "/book?token_id=1", method: "GET" })
      .reply(200, '{"price":0.1}', {
        headers: { "Poly-RateLimit-Remaining": "7", "Poly-RateLimit-Reset": "2", "Poly-RateLimit-Warning": "true" },
      });
    const r = await t.get<{ price: string }>("/book", { token_id: 1, skip: undefined });
    expect(r.body.price).toBe("0.1");
    expect(r.rateLimit).toMatchObject({ remaining: 7, reset: 2, warning: true });
    expect(seen).toHaveLength(1);
    const metrics = await registry.getMetricsAsJSON();
    const warn = metrics.find((m) => m.name === "astra_rate_limit_would_reject_total");
    expect(warn?.values[0]?.value).toBe(1);
  });

  it("normalises HTTP errors", async () => {
    const p = agent.get(origin);
    p.intercept({ path: "/order", method: "POST" }).reply(
      429,
      { error: "slow down" },
      { headers: { "retry-after": "2" } },
    );
    const e = await t.request({ method: "POST", path: "/order", body: "{}" }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(VenueError);
    expect(e).toMatchObject({ kind: "rate_limit", httpStatus: 429, retryAfterMs: 2000 });
    p.intercept({ path: "/v1/heartbeats", method: "POST" }).reply(400, { heartbeat_id: "x" });
    expect((await t.request({ method: "POST", path: "/v1/heartbeats", body: "{}", accept: [400] })).status).toBe(400);
  });

  it("turns network failures into network errors", async () => {
    agent.get(origin).intercept({ path: "/time", method: "GET" }).replyWithError(new Error("socket hang up"));
    await expect(t.get("/time")).rejects.toMatchObject({ kind: "network" });
  });

  it("builds queries and bounded routes", () => {
    expect(buildQuery({ a: "x y", b: undefined, c: null, d: 0 })).toBe("?a=x%20y&d=0");
    expect(buildQuery({})).toBe("");
    expect(routeOf(`/data/order/0x${"a".repeat(64)}`)).toBe("/data/order/:id");
    expect(routeOf("/markets-by-token/71321045679252212594")).toBe("/markets-by-token/:id");
  });

  it("reads retry-after from the body when the header is missing", () => {
    expect(parseRateLimit({}, { retry_after_seconds: 30 }).retryAfterMs).toBe(30_000);
    expect(parseRateLimit({ "retry-after": "bogus" }, null).retryAfterMs).toBeNull();
  });
});

describe("ServerClock", () => {
  it("keeps the offset when it fits and corrects it when it does not", () => {
    const c = new ServerClock();
    const now = Date.now();
    // Server says the same second we are in: offset 0 fits.
    c.observe(Math.floor(now / 1000), now - 5, now + 5);
    expect(c.offset).toBe(0);
    // Server is 10 s ahead.
    c.observe(Math.floor(now / 1000) + 10, now, now + 20);
    expect(c.offset).toBeGreaterThanOrEqual(9_000);
    expect(c.offset).toBeLessThanOrEqual(11_000);
    expect(Math.abs(c.nowSec() - (Math.floor(now / 1000) + 10))).toBeLessThanOrEqual(1);
  });
});

describe("HttpTransport queue-wait metric", () => {
  it("keeps measuring an origin while any transport of it is open", async () => {
    const server = createServer((_req, res) => res.end("{}"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const reg = new Registry();
    const metrics = venueMetrics(reg);
    const a = new HttpTransport({ origin: local, service: "clob", metrics });
    const b = new HttpTransport({ origin: local, service: "clob", metrics });
    const count = async () => {
      const values = (await reg.getSingleMetric("astra_http_queue_wait_seconds")?.get())?.values ?? [];
      return values.find((v) => (v as { metricName?: string }).metricName?.endsWith("_count"))?.value ?? 0;
    };
    try {
      await a.close();
      await a.close();
      await b.get("/time");
      expect(await count()).toBe(1);
      await b.close();
      const c = new HttpTransport({ origin: local, service: "clob", metrics });
      await c.get("/time");
      await c.close();
      expect(await count()).toBe(2);
    } finally {
      await b.close();
      await new Promise((r) => server.close(r));
    }
  });
});
