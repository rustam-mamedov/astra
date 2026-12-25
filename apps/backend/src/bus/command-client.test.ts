import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import type { Redis } from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TransitCipher } from "../crypto/transit.js";
import { CommandClient, REPLY_MARGIN_MS } from "./command-client.js";
import { commandFingerprint } from "./fingerprint.js";
import type { WireCommand } from "./envelope.js";
import { KEYS } from "./keys.js";

const BOT = "01a0da6e-619a-7537-abe2-54e081f95c02";

class FakeRedis {
  heartbeat: string | null = JSON.stringify({ instanceId: "e1", epoch: "ep1", ts: Date.now() });
  added: WireCommand[] = [];
  get = vi.fn(async (k: string) => (k === KEYS.engineReady ? this.heartbeat : null));
  xadd = vi.fn(async (...args: string[]) => {
    this.added.push(JSON.parse(args.at(-1) as string) as WireCommand);
    return "1-0";
  });
}
class FakeSub extends EventEmitter {
  subscribe = vi.fn(async () => 1);
  unsubscribe = vi.fn(async () => 0);
}

const cipher = new TransitCipher(randomBytes(32).toString("base64"));
let redis: FakeRedis;
let sub: FakeSub;
let client: CommandClient;

const reply = (msg: unknown) => sub.emit("message", client.replyTo, JSON.stringify(msg));
const flush = () => new Promise((r) => setImmediate(r));

beforeEach(async () => {
  redis = new FakeRedis();
  sub = new FakeSub();
  client = new CommandClient(redis as unknown as Redis, sub as unknown as Redis, cipher, 1_000);
  await client.start();
});
afterEach(() => vi.useRealTimers());

describe("CommandClient", () => {
  it("enqueues on astra:cmd and resolves with the engine reply", async () => {
    const p = client.send("bot.pause", { botId: BOT });
    await flush();
    expect(redis.xadd).toHaveBeenCalledOnce();
    expect(redis.xadd.mock.calls[0]?.[0]).toBe(KEYS.cmdStream);
    const wire = redis.added[0] as WireCommand;
    expect(wire).toMatchObject({ type: "bot.pause", payload: { botId: BOT }, replyTo: client.replyTo });
    reply({ id: wire.id, ok: true, result: { botId: BOT } });
    await expect(p).resolves.toEqual({ botId: BOT });
    expect(client.inFlight).toBe(0);
  });

  it("maps an error reply to ApiError", async () => {
    const p = client.send("bot.pause", { botId: BOT }, { id: "cmd-1" });
    await flush();
    reply({ id: "cmd-1", ok: false, error: { code: "ACTION_NOT_ALLOWED", message: "Not implemented yet" } });
    await expect(p).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED", message: "Not implemented yet" });
  });

  it("dedups concurrent sends with the same id (Idempotency-Key)", async () => {
    const a = client.send("bot.topUp", { botId: BOT, amount: "10" }, { id: "k1" });
    const b = client.send("bot.topUp", { amount: "10", botId: BOT }, { id: "k1" });
    await flush();
    expect(redis.xadd).toHaveBeenCalledOnce();
    reply({ id: "k1", ok: true, result: 1 });
    await expect(Promise.all([a, b])).resolves.toEqual([1, 1]);
  });

  it("rejects a reused key with a different payload as IDEMPOTENCY_CONFLICT", async () => {
    void client.send("bot.topUp", { botId: BOT, amount: "10" }, { id: "k2" }).catch(() => {});
    await expect(client.send("bot.topUp", { botId: BOT, amount: "11" }, { id: "k2" })).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
    await expect(client.send("bot.withdraw", { botId: BOT, amount: "10" }, { id: "k2" })).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
  });

  it("times out after the deadline plus margin", async () => {
    vi.useFakeTimers();
    const p = client.send("bot.pause", { botId: BOT }, { deadlineMs: 100 });
    const assertion = expect(p).rejects.toMatchObject({ code: "TIMEOUT" });
    await vi.advanceTimersByTimeAsync(100 + REPLY_MARGIN_MS + 1);
    await assertion;
    expect(client.inFlight).toBe(0);
  });

  it("answers ENGINE_UNAVAILABLE without enqueueing when there is no heartbeat", async () => {
    redis.heartbeat = null;
    await expect(client.send("bot.pause", { botId: BOT })).rejects.toMatchObject({ code: "ENGINE_UNAVAILABLE" });
    expect(redis.xadd).not.toHaveBeenCalled();
  });

  it("validates payloads with the command schema before sending", async () => {
    await expect(client.send("bot.topUp", { botId: BOT, amount: "-1" })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(client.send("bot.pause", { botId: "" })).rejects.toMatchObject({ code: "VALIDATION" });
    expect(redis.xadd).not.toHaveBeenCalled();
  });

  it("transit-encrypts secret-bearing payloads", async () => {
    // Placeholder strings, not keys: the point is that they never reach the stream in clear text.
    const input = {
      name: "Main",
      platform: "polymarket" as const,
      walletAddress: `0x${"22".repeat(20)}`,
      privateKey: "placeholder-signer-marker",
      relayerApiKey: "placeholder-relayer-marker",
    };
    void client.send("account.testConnection", { input }, { id: "t1" }).catch(() => {});
    await flush();
    const wire = redis.added[0] as WireCommand;
    expect(wire.payload).toBeUndefined();
    expect(JSON.stringify(wire)).not.toContain("placeholder");
    const clear = JSON.parse(cipher.decrypt(wire.payloadEnc as string, "t1|account.testConnection")) as {
      input: typeof input;
    };
    expect(clear.input).toEqual(input);
    // Bound to id|type: a replay under another id does not decrypt.
    expect(() => cipher.decrypt(wire.payloadEnc as string, "t2|account.testConnection")).toThrow();
  });

  it("forwards progress messages to the listener", async () => {
    const seen: unknown[] = [];
    const p = client.send("bot.pause", { botId: BOT }, { id: "p1", onProgress: (x) => seen.push(x) });
    await flush();
    reply({ id: "p1", progress: { step: "signer", state: "ok" } });
    reply({ id: "p1", ok: true, result: null });
    await p;
    expect(seen).toEqual([{ step: "signer", state: "ok" }]);
  });

  it("rejects pending commands on stop", async () => {
    const p = client.send("bot.pause", { botId: BOT });
    await flush();
    await client.stop();
    await expect(p).rejects.toMatchObject({ code: "ENGINE_UNAVAILABLE" });
  });
});

describe("commandFingerprint", () => {
  const c = new TransitCipher(randomBytes(32).toString("base64"));
  const fp = (t: string, p: unknown) => commandFingerprint(c, t, p);
  it("ignores key order and undefined fields", () => {
    expect(fp("t", { a: 1, b: { c: [1, 2] } })).toBe(fp("t", { b: { c: [1, 2] }, a: 1, d: undefined }));
    expect(fp("t", { a: 1 })).not.toBe(fp("u", { a: 1 }));
  });
  it("is keyed: another transit key gives another fingerprint", () => {
    const other = new TransitCipher(randomBytes(32).toString("base64"));
    expect(fp("t", { privateKey: "0xab" })).not.toBe(commandFingerprint(other, "t", { privateKey: "0xab" }));
  });
});
