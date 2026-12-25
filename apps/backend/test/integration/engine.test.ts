import { eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { Registry } from "prom-client";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { EngineLock } from "../../src/bus/engine-lock.js";
import type { BusEvent } from "../../src/bus/envelope.js";
import { subscribeEvents } from "../../src/bus/events.js";
import { readHeartbeat } from "../../src/bus/heartbeat.js";
import { KEYS } from "../../src/bus/keys.js";
import { newId } from "../../src/common/ids.js";
import { createDb } from "../../src/db/client.js";
import * as s from "../../src/db/schema.js";
import { EngineKernel } from "../../src/engine/kernel.js";
import type { TradingStack } from "../../src/engine/trading.js";
import { call, connectSocket, engineConfig, login, redisClient, silentLog, startApi, type TestApi } from "./helpers.js";

const BOT = "01a0da6e-619a-7537-abe2-54e081f95c02";

describe("engine lock on Redis", () => {
  let redis: Redis;
  beforeAll(async () => {
    redis = redisClient();
  });
  afterAll(() => redis.quit());

  it("admits exactly one holder; the other fails after its acquire timeout", async () => {
    const key = "astra:test:lock";
    const opts = { onLost: vi.fn(), acquireTimeoutMs: 300, retryMs: 50, renewMs: 60_000 };
    const a = new EngineLock(redis, "a", opts, key);
    const b = new EngineLock(redis, "b", { ...opts, onLost: vi.fn() }, key);
    const results = await Promise.allSettled([a.acquire(), b.acquire()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const [winner, loser] = results[0]?.status === "fulfilled" ? [a, b] : [b, a];
    expect(await redis.get(key)).toBe(winner.instanceId);
    expect(await redis.pttl(key)).toBeGreaterThan(9_000);

    // The loser cannot release it; the winner's renewal notices a takeover.
    await loser.release();
    expect(await redis.get(key)).toBe(winner.instanceId);
    await redis.set(key, "intruder");
    expect(await winner.renew()).toBe("lost");
    expect(await redis.get(key)).toBe("intruder");
    await redis.del(key);
  });
});

describe("engine + api round trip", () => {
  let redis: Redis;
  let kernel: EngineKernel;
  let api: TestApi;
  let cookie: string;
  const onFatal = vi.fn();

  beforeAll(async () => {
    redis = redisClient();
    await redis.flushall();
    kernel = new EngineKernel(engineConfig(), silentLog, new Registry(), onFatal);
    await kernel.start();
    api = await startApi();
    cookie = await login(api);
  });
  afterAll(async () => {
    await api?.close();
    await kernel?.shutdown();
    await redis?.quit();
  });

  it("publishes the readiness heartbeat and holds the lock", async () => {
    expect(kernel.ready).toBe(true);
    const hb = await readHeartbeat(redis);
    expect(hb).toMatchObject({ instanceId: kernel.instanceId, epoch: kernel.epoch });
    expect(await redis.get(KEYS.engineLock)).toBe(kernel.instanceId);
    expect(await call(api, "GET", "/readyz")).toMatchObject({
      status: 200,
      body: { ok: true, checks: { engine: { ok: true, epoch: kernel.epoch } } },
    });
  });

  it("relays events through the engine with a per-channel seq", async () => {
    const seen: BusEvent[] = [];
    const sub = redisClient();
    const stop = await subscribeEvents(sub, (e) => seen.push(e));
    try {
      const r1 = await api.ctx.commands.send("evt.relay", {
        channel: "activity",
        event: { type: "activity", item: {} },
      });
      const r2 = await api.ctx.commands.send("evt.relay", {
        channel: "activity",
        event: { type: "activity", item: {} },
      });
      expect(r1).toEqual({ seq: { epoch: kernel.epoch, n: 1 } });
      expect(r2).toEqual({ seq: { epoch: kernel.epoch, n: 2 } });
      await vi.waitFor(() => expect(seen.filter((e) => e.channel === "activity")).toHaveLength(2));
      expect(await redis.hget(KEYS.seq(kernel.epoch), "activity")).toBe("2");
    } finally {
      await stop();
      await sub.quit();
    }
  });

  it("returns the cached reply for a repeated command id", async () => {
    const payload = { channel: "notifications", event: { type: "notification", notification: {} } };
    const a = await api.ctx.commands.send("evt.relay", payload, { id: "01a0da6e-0000-7000-8000-000000000001" });
    const b = await api.ctx.commands.send("evt.relay", payload, { id: "01a0da6e-0000-7000-8000-000000000001" });
    expect(b).toEqual(a);
    expect(await redis.hget(KEYS.seq(kernel.epoch), "notifications")).toBe("1");
  });

  it("routes the kill switch and bot commands to the trading core", async () => {
    expect(
      await call(api, "POST", "/api/v1/system/kill-switch", { cookie, body: { closePositions: false } }),
    ).toMatchObject({
      status: 200,
      body: { paused: 0, stopped: 0, skipped: 0 },
    });
    expect((await call(api, "DELETE", "/api/v1/system/kill-switch", { cookie })).status).toBe(204);
    // The summary notification; other files read an empty database.
    await vi.waitFor(async () => expect((await api.ctx.db.select().from(s.notifications)).length).toBeGreaterThan(0), {
      timeout: 5_000,
    });
    await api.ctx.db.delete(s.notifications);
    await expect(api.ctx.commands.send("bot.pause", { botId: BOT })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("delivers api-owned writes to sockets with seq = ack + 1", async () => {
    const s = await connectSocket(api, { cookie });
    try {
      const ack = (await s.emitWithAck("subscribe", { channel: "system" })) as { seq: { epoch: string; n: number } };
      expect(ack.seq.epoch).toBe(kernel.epoch);
      const got = new Promise<BusEvent>((r) => s.once("event", r));
      expect(
        (await call(api, "PUT", "/api/v1/system/settings", { cookie, body: { timezone: "Asia/Tokyo" } })).status,
      ).toBe(200);
      const e = await got;
      expect(e).toMatchObject({
        channel: "system",
        seq: { epoch: kernel.epoch, n: ack.seq.n + 1 },
        event: { type: "system" },
      });
      expect((e.event as unknown as { state: { timezone: string } }).state.timezone).toBe("Asia/Tokyo");
    } finally {
      s.close();
    }
  });

  it("coalesces snapshots and fans bot events out to bot:*", async () => {
    const s = await connectSocket(api, { cookie });
    try {
      const ack = (await s.emitWithAck("subscribe", { channel: "bot:*" })) as { seq: { epoch: string; n: number } };
      const events: BusEvent[] = [];
      s.on("event", (e: BusEvent) => events.push(e));
      for (let i = 0; i < 5; i++) {
        await api.ctx.commands.send("evt.relay", {
          channel: `bot:${BOT}`,
          event: { type: "metrics", botId: BOT, metrics: { i } },
        });
      }
      await api.ctx.commands.send("evt.relay", { channel: `bot:${BOT}`, event: { type: "bot", bot: { id: BOT } } });
      await api.ctx.commands.send("evt.relay", {
        channel: `bot:${BOT}`,
        event: { type: "trades", botId: BOT, upsert: [] },
      });
      await vi.waitFor(() => expect(events.some((e) => e.event.type === "metrics")).toBe(true), { timeout: 2_000 });
      await new Promise((r) => setTimeout(r, 300));
      const metrics = events.filter((e) => e.event.type === "metrics");
      expect(metrics.length).toBeLessThan(5);
      expect(metrics.at(-1)?.event).toMatchObject({ metrics: { i: 4 } });
      const bots = events.filter((e) => e.event.type === "bot");
      expect(bots).toHaveLength(1);
      expect(bots[0]).toMatchObject({ channel: "bot:*", seq: { epoch: kernel.epoch, n: ack.seq.n + 1 } });
      expect(events.some((e) => e.event.type === "trades")).toBe(false);
    } finally {
      s.close();
    }
  });

  it("keeps serving commands after Redis loses its data", async () => {
    await redis.flushall();
    // The engine restores the lock and the heartbeat by itself, so the api sees it as ready.
    await vi.waitFor(async () => expect(await readHeartbeat(redis)).toMatchObject({ instanceId: kernel.instanceId }), {
      timeout: 10_000,
    });
    await expect(
      api.ctx.commands.send("evt.relay", { channel: "activity", event: { type: "activity", item: {} } }),
    ).resolves.toMatchObject({ seq: { epoch: kernel.epoch } });
    cookie = await login(api); // sessions live in Redis too
  });

  it("shuts down gracefully: heartbeat removed and lock released", async () => {
    await kernel.shutdown();
    expect(await redis.get(KEYS.engineReady)).toBeNull();
    expect(await redis.get(KEYS.engineLock)).toBeNull();
    expect(onFatal).not.toHaveBeenCalled();
    expect(
      await call(api, "POST", "/api/v1/system/kill-switch", { cookie, body: { closePositions: false } }),
    ).toMatchObject({
      status: 503,
    });
  });
});

describe("an engine whose lock was taken over (it was paused for longer than the TTL)", () => {
  it("shuts down without writing its stale state", async () => {
    const redis = redisClient();
    await redis.flushall();
    const onFatal = vi.fn();
    const kernel = new EngineKernel(engineConfig(), silentLog, new Registry(), onFatal);
    const db = createDb({ DATABASE_URL: inject("databaseUrl"), DATABASE_POOL_MAX: 1 });
    try {
      await kernel.start();
      const { lock, trading } = kernel as unknown as { lock: EngineLock; trading: TradingStack };
      await redis.set(KEYS.engineLock, "the-next-engine");
      expect(await lock.renew()).toBe("lost");
      expect(onFatal).toHaveBeenCalledWith("lock lost");
      const id = newId();
      trading.persister.enqueue({
        kind: "commandLog",
        row: { id, type: "bot.start", payload: {}, fingerprint: "fp", issuedAt: new Date() },
      });
      await kernel.shutdown();
      expect(await db.db.$count(s.commandLog, eq(s.commandLog.id, id))).toBe(0);
      expect(await redis.get(KEYS.engineLock)).toBe("the-next-engine");
    } finally {
      await kernel.shutdown();
      await redis.del(KEYS.engineLock);
      await redis.quit();
      await db.close();
    }
  });
});
