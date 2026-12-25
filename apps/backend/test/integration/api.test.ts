import type { Redis } from "ioredis";
import { API_PREFIX, ROUTES } from "@astra/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { call, connectSocket, login, redisClient, startApi, USERNAME, type TestApi } from "./helpers.js";

/** Api without an engine: auth, CSRF, empty reads, readiness and the realtime handshake. */
let api: TestApi;
let redis: Redis;
beforeAll(async () => {
  redis = redisClient();
  await redis.flushall();
  api = await startApi();
});
afterAll(async () => {
  await api?.close();
  await redis?.quit();
});
/** Fresh login rate-limit window (every test logs in at least once). */
async function resetRateLimit() {
  const keys = await redis.keys("astra:rl:*");
  if (keys.length) await redis.del(...keys);
}
beforeEach(resetRateLimit);

const BOT = "01a0da6e-619a-7537-abe2-54e081f95c02";

describe("health", () => {
  it("serves /healthz and /readyz at the root", async () => {
    expect(await call(api, "GET", "/healthz")).toMatchObject({ status: 200, body: { ok: true } });
    // No engine in this suite: not ready (the engine case is in engine.test.ts).
    expect(await call(api, "GET", "/readyz")).toMatchObject({
      status: 503,
      body: { ok: false, checks: { postgres: true, redis: true, engine: { ok: false } } },
    });
  });

  it("serves /metrics only when not proxied", async () => {
    const m = await call(api, "GET", "/metrics");
    expect(m.status).toBe(200);
    expect(String(m.body)).toContain("astra_rt_connections");
    expect((await call(api, "GET", "/metrics", { headers: { "x-forwarded-for": "1.2.3.4" } })).status).toBe(404);
  });
});

describe("auth", () => {
  it("returns 401 for /auth/me and protected routes without a session", async () => {
    expect(await call(api, "GET", "/api/v1/auth/me")).toMatchObject({
      status: 401,
      body: { error: { code: "UNAUTHORIZED", message: "Not authenticated" } },
    });
    expect((await call(api, "GET", "/api/v1/bots")).status).toBe(401);
    expect((await call(api, "GET", "/api/v1/bots", { cookie: "astra_sid=forged" })).status).toBe(401);
  });

  it("requires X-Astra-Client on non-GET requests (CSRF)", async () => {
    const r = await call(api, "POST", "/api/v1/auth/login", {
      body: { username: USERNAME, password: "x" },
      csrf: false,
    });
    expect(r).toMatchObject({
      status: 400,
      body: { error: { code: "VALIDATION", message: "Missing X-Astra-Client header" } },
    });
    const cookie = await login(api);
    expect((await call(api, "POST", "/api/v1/bots/" + BOT + "/pause", { cookie, csrf: false })).status).toBe(400);
  });

  it("rejects wrong credentials with a generic message", async () => {
    for (const body of [
      { username: USERNAME, password: "wrong" },
      { username: "root", password: "wrong" },
    ]) {
      expect(await call(api, "POST", "/api/v1/auth/login", { body })).toMatchObject({
        status: 401,
        body: { error: { code: "UNAUTHORIZED", message: "Invalid username or password" } },
      });
    }
    expect((await call(api, "POST", "/api/v1/auth/login", { body: { username: USERNAME } })).status).toBe(400);
  });

  it("logs in, reads /me, logs out", async () => {
    const r = await fetch(`${api.base}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-astra-client": "web" },
      body: JSON.stringify({
        username: USERNAME,
        password: (await import("./helpers.js")).PASSWORD,
        timezone: "Europe/Berlin",
      }),
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ username: USERNAME });
    const setCookie = r.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^astra_sid=[A-Za-z0-9_-]{43};/);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Max-Age=2592000");
    expect(setCookie).not.toContain("Secure"); // NODE_ENV=test
    const cookie = setCookie.split(";")[0] as string;

    const me = await call(api, "GET", "/api/v1/auth/me", { cookie });
    expect(me).toMatchObject({ status: 200, body: { username: USERNAME } });
    expect(me.headers.get("cache-control")).toBe("no-store");
    expect(me.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect((await call(api, "GET", "/api/v1/system/state", { cookie })).body).toMatchObject({
      timezone: "Europe/Berlin",
    });

    // Redis stores only the token hash.
    const token = cookie.split("=")[1] as string;
    expect(await redis.keys(`*${token}*`)).toEqual([]);

    const out = await call(api, "POST", "/api/v1/auth/logout", { cookie });
    expect(out.status).toBe(204);
    expect(out.headers.get("set-cookie")).toMatch(/astra_sid=;.*Max-Age=0/);
    expect((await call(api, "GET", "/api/v1/auth/me", { cookie })).status).toBe(401);
  });

  it("rate-limits login attempts per IP", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) {
      codes.push(
        (await call(api, "POST", "/api/v1/auth/login", { body: { username: USERNAME, password: "wrong" } })).status,
      );
    }
    expect(codes).toEqual([401, 401, 401, 401, 401, 429, 429]);
  });
});

describe("reads on an empty database", () => {
  let cookie: string;
  beforeAll(async () => {
    await resetRateLimit();
    cookie = await login(api);
  });

  it.each([
    ["/api/v1/bots", []],
    ["/api/v1/bots?includeArchived=true", []],
    ["/api/v1/accounts", []],
    ["/api/v1/markets", []],
    ["/api/v1/notifications", []],
    ["/api/v1/overview/equity?period=24h", []],
    ["/api/v1/overview/markers?period=7d", []],
    ["/api/v1/overview/activity", { items: [], nextCursor: null }],
    ["/api/v1/leaderboard/period-metrics?period=all", []],
    ["/api/v1/leaderboard/roi-series?ids=&period=24h", {}],
    ["/api/v1/overview/equity?period=24h&scope=paper", []],
    ["/api/v1/overview/activity?scope=paper", { items: [], nextCursor: null }],
    ["/api/v1/leaderboard/period-metrics?period=7d&scope=paper", []],
    ["/api/v1/bots/name-available?name=Alpha", true],
    ["/api/v1/accounts/name-available?name=Main", true],
  ])("GET %s", async (path, expected) => {
    expect(await call(api, "GET", path, { cookie })).toMatchObject({ status: 200, body: expected });
  });

  it("lists the three demo strategies", async () => {
    const r = await call(api, "GET", "/api/v1/strategies", { cookie });
    expect(r.status).toBe(200);
    expect((r.body as { strategy: { id: string } }[]).map((s) => s.strategy.id).sort()).toEqual([
      "crypto-updown-momentum",
      "favorite-near-resolution",
      "spread-market-maker",
    ]);
  });

  it("DEMO_STRATEGIES=off: only the backtested momentum strategy is listed and a demo strategy is not found", async () => {
    // The flag is read per request; the test flips it on this api's config.
    const config = api.ctx.config as { DEMO_STRATEGIES: "on" | "off" };
    config.DEMO_STRATEGIES = "off";
    try {
      const r = await call(api, "GET", "/api/v1/strategies", { cookie });
      expect(r.status).toBe(200);
      expect((r.body as { strategy: { id: string } }[]).map((s) => s.strategy.id)).toEqual(["crypto-updown-momentum"]);
      expect((await call(api, "GET", "/api/v1/strategies/spread-market-maker", { cookie })).status).toBe(404);
      expect((await call(api, "GET", "/api/v1/markets?strategyId=spread-market-maker", { cookie })).status).toBe(404);
    } finally {
      config.DEMO_STRATEGIES = "on";
    }
  });

  it("returns the default system state", async () => {
    const r = await call(api, "GET", "/api/v1/system/state", { cookie });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ killSwitch: null, defaultRisk: { maxOrderUsd: expect.any(String) } });
    // No engine wrote `astra:engine:paper`: paper off, no taker delay.
    expect(r.body).toMatchObject({ paperEnabled: false });
    expect(r.body).not.toHaveProperty("takerDelayMs");
  });

  it("reports the paper venue state the engine publishes", async () => {
    await redis.set(
      "astra:engine:paper",
      JSON.stringify({ paperEnabled: true, takerDelayMs: 150, takerDelaySource: "config" }),
    );
    try {
      const r = await call(api, "GET", "/api/v1/system/state", { cookie });
      expect(r.body).toMatchObject({ paperEnabled: true, takerDelayMs: 150, takerDelaySource: "config" });
    } finally {
      await redis.del("astra:engine:paper");
    }
  });

  it("maps missing entities, bad input and unknown routes to the error body", async () => {
    expect(await call(api, "GET", `/api/v1/bots/${BOT}`, { cookie })).toMatchObject({
      status: 404,
      body: { error: { code: "NOT_FOUND" } },
    });
    expect((await call(api, "GET", `/api/v1/bots/${BOT}/trades`, { cookie })).status).toBe(404);
    expect(await call(api, "GET", "/api/v1/overview/activity?cursor=%%%", { cookie })).toMatchObject({
      status: 400,
      body: { error: { code: "VALIDATION" } },
    });
    expect((await call(api, "GET", "/api/v1/overview/equity?period=2y", { cookie })).status).toBe(400);
    expect(await call(api, "GET", "/api/v1/nope", { cookie })).toMatchObject({
      status: 404,
      body: { error: { code: "NOT_FOUND" } },
    });
    const bad = await fetch(`${api.base}/api/v1/system/settings`, {
      method: "PUT",
      headers: { cookie, "x-astra-client": "web", "content-type": "application/json" },
      body: "{not json",
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: { code: "VALIDATION", message: "Malformed JSON body" } });
  });

  it("serves every route of the shared contract (the frontend's http client has no route the backend lacks)", () => {
    const fastify = api.app.getHttpAdapter().getInstance();
    const missing = Object.entries(ROUTES).filter(
      ([, r]) => !fastify.hasRoute({ method: r.method, url: `${API_PREFIX}${r.path}` }),
    );
    expect(missing.map(([name]) => name)).toEqual([]);
  });

  it("answers ENGINE_UNAVAILABLE for commands while no engine runs", async () => {
    expect(
      await call(api, "POST", "/api/v1/system/kill-switch", { cookie, body: { closePositions: false } }),
    ).toMatchObject({
      status: 503,
      body: { error: { code: "ENGINE_UNAVAILABLE" } },
    });
  });

  it("requires an Idempotency-Key on money mutations", async () => {
    expect(await call(api, "POST", `/api/v1/bots/${BOT}/top-up`, { cookie, body: { amount: "10" } })).toMatchObject({
      status: 400,
      body: { error: { code: "VALIDATION" } },
    });
    for (const [path, body] of [
      ["/api/v1/accounts/paper", { name: "Sandbox", initialBalance: "100" }],
      [`/api/v1/accounts/${BOT}/paper/deposit`, { amount: "10" }],
      [`/api/v1/accounts/${BOT}/paper/withdraw`, { amount: "10" }],
    ] as const) {
      expect(await call(api, "POST", path, { cookie, body }), path).toMatchObject({
        status: 400,
        body: { error: { code: "VALIDATION" } },
      });
    }
  });
});

describe("realtime", () => {
  it("rejects a handshake without a session or from another origin", async () => {
    await expect(connectSocket(api)).rejects.toThrow("UNAUTHORIZED");
    const cookie = await login(api);
    await expect(connectSocket(api, { cookie, origin: "https://evil.example" })).rejects.toThrow();
  });

  it("acks subscriptions with the current seq", async () => {
    const cookie = await login(api);
    const s = await connectSocket(api, { cookie });
    try {
      expect(await s.emitWithAck("subscribe", { channel: "system" })).toEqual({ seq: { epoch: "none", n: 0 } });
      expect(await s.emitWithAck("subscribe", { channel: `bot:${BOT}` })).toEqual({ seq: { epoch: "none", n: 0 } });
      expect(await s.emitWithAck("subscribe", { channel: "bot:*" })).toEqual({ seq: { epoch: "none", n: 0 } });
      expect(await s.emitWithAck("subscribe", { channel: "nope" })).toMatchObject({ error: { code: "VALIDATION" } });
      expect(await s.emitWithAck("unsubscribe", { channel: "system" })).toMatchObject({ seq: expect.any(Object) });
    } finally {
      s.close();
    }
  });

  it("disconnects the sockets of a session on logout", async () => {
    const cookie = await login(api);
    const s = await connectSocket(api, { cookie });
    const gone = new Promise<string>((r) => s.once("disconnect", r));
    await call(api, "POST", "/api/v1/auth/logout", { cookie });
    expect(await gone).toBe("io server disconnect");
  });
});
