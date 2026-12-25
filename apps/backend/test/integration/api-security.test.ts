import { createHash, randomBytes } from "node:crypto";
import { hash } from "argon2";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RealtimeService } from "../../src/api/realtime/realtime.service.js";
import { call, connectSocket, login, redisClient, startApi, USERNAME, type TestApi } from "./helpers.js";

/** Sessions, sockets and hostile input of the api, without an engine. */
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
beforeEach(async () => {
  const keys = await redis.keys("astra:rl:*");
  if (keys.length) await redis.del(...keys);
});

describe("sessions", () => {
  it("end when the admin password is rotated", async () => {
    const cookie = await login(api);
    expect((await call(api, "GET", "/api/v1/auth/me", { cookie })).status).toBe(200);
    // A restart with another hash, on the same Redis.
    const config = api.ctx.config as { ADMIN_PASSWORD_HASH: string };
    const before = config.ADMIN_PASSWORD_HASH;
    config.ADMIN_PASSWORD_HASH = await hash(randomBytes(12).toString("hex"), { memoryCost: 19_456, timeCost: 2 });
    try {
      expect((await call(api, "GET", "/api/v1/auth/me", { cookie })).status).toBe(401);
      await expect(connectSocket(api, { cookie })).rejects.toThrow("UNAUTHORIZED");
    } finally {
      config.ADMIN_PASSWORD_HASH = before;
    }
  });

  it("close their open sockets once expired, and only theirs", async () => {
    const [expired, alive] = [await login(api), await login(api)];
    const [a, b] = [await connectSocket(api, { cookie: expired }), await connectSocket(api, { cookie: alive })];
    try {
      const gone = new Promise<string>((r) => a.once("disconnect", r));
      const token = expired.split("=")[1] as string;
      await redis.del(`astra:sess:${createHash("sha256").update(token).digest("hex")}`);
      await api.app.get(RealtimeService).dropExpiredSessions();
      expect(await gone).toBe("io server disconnect");
      expect(b.connected).toBe(true);
    } finally {
      a.close();
      b.close();
    }
  });

  it("a forwarded address from an untrusted peer does not open a new rate-limit bucket", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) {
      const headers = { "x-forwarded-for": `203.0.113.${i}` };
      const body = { username: USERNAME, password: "wrong" };
      codes.push((await call(api, "POST", "/api/v1/auth/login", { headers, body })).status);
    }
    expect(codes).toEqual([401, 401, 401, 401, 401, 429]);
  });
});

describe("input Postgres cannot store is a 400, not a 500", () => {
  it.each([
    ["GET", "/api/v1/bots/name-available?name=a%00b"],
    ["GET", "/api/v1/accounts/name-available?name=a%00b"],
    ["GET", "/api/v1/markets?ids=a%00b"],
    ["POST", "/api/v1/groups", { name: "a\0b" }],
  ])("%s %s", async (method, path, body?: unknown) => {
    const cookie = await login(api);
    expect(await call(api, method, path, { cookie, body })).toMatchObject({
      status: 400,
      body: { error: { code: "VALIDATION" } },
    });
  });
});

it("a malformed URL gets the same error body as everything else", async () => {
  expect(await call(api, "GET", "/api/v1/bots/%ZZ")).toMatchObject({
    status: 400,
    body: { error: { code: "VALIDATION", message: "Bad request" } },
  });
});
