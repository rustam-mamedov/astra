import { randomBytes } from "node:crypto";
import { ApiError } from "@astra/shared";
import type { Redis } from "ioredis";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TransitCipher } from "../crypto/transit.js";
import {
  CommandConsumer,
  type CommandHandler,
  type CommandJournal,
  type CommandOutcome,
  type JournalEntry,
} from "./command-consumer.js";
import { RISK_REDUCING_LOOKUP_MS } from "./commands.js";
import type { EngineCommand, EngineReply, WireCommand } from "./envelope.js";
import { KEYS } from "./keys.js";

const BOT = "01a0da6e-619a-7537-abe2-54e081f95c02";
const CMD_ID = "01a0da6e-619a-7537-abe2-54e081f95c03";

/** Only what `execute` touches; `get` resolves on a later tick like the real client. */
class FakeRedis {
  store = new Map<string, string>();
  get = vi.fn(async (k: string) => {
    await new Promise((r) => setImmediate(r));
    return this.store.get(k) ?? null;
  });
  set = vi.fn(async (k: string, v: string) => {
    this.store.set(k, v);
    return "OK";
  });
  publish = vi.fn(async () => 1);
}

const cipher = new TransitCipher(randomBytes(32).toString("base64"));
let redis: FakeRedis;
let handler: ReturnType<typeof vi.fn<CommandHandler>>;
let consumer: CommandConsumer;

const wire = (type: string, payload: unknown, over: Partial<WireCommand> = {}): WireCommand => ({
  id: CMD_ID,
  type,
  payload,
  replyTo: "astra:reply:api-1",
  issuedAt: Date.now(),
  deadlineMs: 10_000,
  ...over,
});
const execute = (w: WireCommand) =>
  (consumer as unknown as { execute(w: WireCommand): Promise<EngineReply> }).execute(w);
const topUp = (amount: string) => wire("bot.topUp", { botId: BOT, amount });

beforeEach(() => {
  redis = new FakeRedis();
  handler = vi.fn<CommandHandler>(async (cmd: EngineCommand) => ({ echo: cmd.payload }));
  consumer = new CommandConsumer(
    redis as unknown as Redis,
    redis as unknown as Redis,
    cipher,
    "e1",
    handler,
    pino({ level: "silent" }),
  );
});

describe("CommandConsumer idempotency", () => {
  it("a duplicate id delivered concurrently runs the handler once", async () => {
    const [a, b] = await Promise.all([execute(topUp("5")), execute(topUp("5"))]);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
    expect(a.ok).toBe(true);
  });

  it("a concurrent duplicate with another payload is a conflict", async () => {
    const [a, b] = await Promise.all([execute(topUp("5")), execute(topUp("6"))]);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(a.ok).toBe(true);
    expect(b.error?.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("a repeat after success returns the cached reply; another payload or type is a conflict", async () => {
    const first = await execute(topUp("5"));
    expect(await execute(topUp("5"))).toEqual(first);
    expect((await execute(topUp("7"))).error?.code).toBe("IDEMPOTENCY_CONFLICT");
    expect((await execute(wire("bot.withdraw", { botId: BOT, amount: "5" }))).error?.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("the payload order does not change the fingerprint", async () => {
    await execute(wire("bot.topUp", { botId: BOT, amount: "5" }));
    const again = await execute(wire("bot.topUp", { amount: "5", botId: BOT }));
    expect(again.ok).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("a business rejection is not cached: a corrected retry with the same key runs", async () => {
    handler.mockRejectedValueOnce(new ApiError("INSUFFICIENT_UNALLOCATED", "Not enough unallocated cash"));
    expect((await execute(topUp("500"))).error?.code).toBe("INSUFFICIENT_UNALLOCATED");
    const retry = await execute(topUp("5"));
    expect(retry.ok).toBe(true);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("a kill-switch confirmation retry with the same key runs", async () => {
    handler.mockRejectedValueOnce(
      new ApiError("KILL_SWITCH_CONFIRM_REQUIRED", "Confirm to start while the kill switch is active"),
    );
    expect((await execute(wire("bot.start", { botId: BOT }))).error?.code).toBe("KILL_SWITCH_CONFIRM_REQUIRED");
    expect((await execute(wire("bot.start", { botId: BOT, confirmKillSwitch: true }))).ok).toBe(true);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("a handler crash is cached (effects unknown): the retry does not run it again", async () => {
    handler.mockRejectedValueOnce(new Error("boom"));
    expect((await execute(topUp("5"))).error?.code).toBe("INTERNAL");
    expect((await execute(topUp("5"))).error?.code).toBe("INTERNAL");
    expect((await execute(topUp("6"))).error?.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("an expired command is answered TIMEOUT without running; a later retry with a new deadline runs", async () => {
    const expired = wire("bot.topUp", { botId: BOT, amount: "5" }, { issuedAt: Date.now() - 20_000 });
    expect((await execute(expired)).error?.code).toBe("TIMEOUT");
    expect(handler).not.toHaveBeenCalled();
    expect((await execute(topUp("6"))).ok).toBe(true);
  });

  it("a failing reply cache write still answers the caller, and a retry does not run again", async () => {
    redis.set.mockRejectedValueOnce(new Error("OOM command not allowed when used memory > 'maxmemory'"));
    const first = await execute(topUp("5"));
    expect(first.ok).toBe(true);
    expect(await execute(topUp("5"))).toEqual(first);
    expect((await execute(topUp("6"))).error?.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("an unreadable reply cache answers ENGINE_UNAVAILABLE without running; the retry runs", async () => {
    redis.get.mockRejectedValueOnce(new Error("Reached the max retries per request limit"));
    expect((await execute(topUp("5"))).error?.code).toBe("ENGINE_UNAVAILABLE");
    expect(handler).not.toHaveBeenCalled();
    expect((await execute(topUp("5"))).ok).toBe(true);
  });

  it("an invalid payload is rejected without touching the cache", async () => {
    expect((await execute(topUp("-1"))).error?.code).toBe("VALIDATION");
    expect((await execute(wire("nope", {}))).error?.code).toBe("VALIDATION");
    expect(redis.get).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it("secret payloads are decrypted and fingerprinted with the keyed mac", async () => {
    const input = {
      name: "Main",
      platform: "polymarket",
      walletAddress: `0x${"a".repeat(40)}`,
      privateKey: `0x${"1".repeat(64)}`,
      relayerApiKey: "k",
    };
    handler.mockImplementation(async () => ({ accountId: "a1" }));
    const enc = (payload: unknown) => ({
      payload: undefined,
      payloadEnc: cipher.encrypt(JSON.stringify(payload), `${CMD_ID}|account.create`),
    });
    const create = (vid: string) => wire("account.create", undefined, enc({ input, verificationId: vid }));
    expect((await execute(create("v1"))).ok).toBe(true);
    expect((await execute(create("v1"))).ok).toBe(true);
    expect((await execute(create("v2"))).error?.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(handler).toHaveBeenCalledTimes(1);
    // The cache entry carries only the mac, never the secret.
    const cached = redis.store.get(KEYS.replyCache(CMD_ID))!;
    expect(cached).not.toContain(input.privateKey);
  });
});

/** `command_log` rows as the persister would leave them (start merged with finish). */
class FakeJournal implements CommandJournal {
  rows = new Map<string, JournalEntry & { payload: unknown }>();
  down = false;
  lookup = vi.fn(async (id: string) => {
    if (this.down) throw new Error("connection refused");
    const r = this.rows.get(id);
    return r ? { type: r.type, fp: r.fp, outcome: r.outcome, reply: r.reply } : null;
  });
  begin = vi.fn((cmd: EngineCommand, fp: string) => {
    this.rows.set(cmd.id, { type: cmd.type, fp, outcome: null, reply: null, payload: cmd.payload });
  });
  finish = vi.fn((id: string, reply: EngineReply, outcome: CommandOutcome) => {
    const r = this.rows.get(id)!;
    r.outcome = outcome;
    r.reply = reply;
  });
}

describe("CommandConsumer durable idempotency (command_log)", () => {
  let journal: FakeJournal;
  beforeEach(() => {
    journal = new FakeJournal();
    consumer = new CommandConsumer(
      redis as unknown as Redis,
      redis as unknown as Redis,
      cipher,
      "e1",
      handler,
      pino({ level: "silent" }),
      journal,
    );
  });
  const loseCache = () => redis.store.clear();

  it("a repeat after the reply cache is lost returns the stored reply without running again", async () => {
    const first = await execute(topUp("5"));
    expect(journal.begin).toHaveBeenCalledTimes(1);
    expect(journal.rows.get(CMD_ID)?.outcome).toBe("ok");
    loseCache();
    expect(await execute(topUp("5"))).toEqual(first);
    expect((await execute(topUp("6"))).error?.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("the start row is recorded before the handler runs (it commits with the effect)", async () => {
    handler.mockImplementation(async (cmd) => {
      expect(journal.rows.get(cmd.id)?.outcome).toBeNull();
      return { ok: 1 };
    });
    expect((await execute(topUp("5"))).ok).toBe(true);
  });

  it("a crash is final in the journal too", async () => {
    handler.mockRejectedValueOnce(new Error("boom"));
    await execute(topUp("5"));
    loseCache();
    expect((await execute(topUp("5"))).error?.code).toBe("INTERNAL");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("a rejection is re-evaluated on retry", async () => {
    handler.mockRejectedValueOnce(new ApiError("INSUFFICIENT_UNALLOCATED", "Not enough unallocated cash"));
    await execute(topUp("500"));
    expect(journal.rows.get(CMD_ID)?.outcome).toBe("rejected");
    expect((await execute(topUp("5"))).ok).toBe(true);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("a command the engine never finished (restart mid-command) is INTERNAL and never re-run", async () => {
    const cmd = { id: CMD_ID, type: "bot.topUp", payload: { botId: BOT, amount: "5" } } as EngineCommand;
    await execute(topUp("5"));
    const fp = journal.rows.get(CMD_ID)!.fp;
    journal.rows.clear();
    journal.begin(cmd, fp);
    loseCache();
    const reply = await execute(topUp("5"));
    expect(reply.error?.code).toBe("INTERNAL");
    expect(journal.rows.get(CMD_ID)?.outcome).toBe("failed");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("an unreachable journal answers ENGINE_UNAVAILABLE without running or caching", async () => {
    journal.down = true;
    expect((await execute(topUp("5"))).error?.code).toBe("ENGINE_UNAVAILABLE");
    expect(handler).not.toHaveBeenCalled();
    journal.down = false;
    expect((await execute(topUp("5"))).ok).toBe(true);
  });

  describe("while the journal does not answer", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      journal.lookup.mockImplementation(() => new Promise(() => {}));
    });
    afterEach(() => void vi.useRealTimers());

    it.each([
      ["system.activateKillSwitch", { closePositions: false }],
      ["bot.pause", { botId: BOT }],
      ["bot.stop", { botId: BOT, mode: "close" }],
      ["bot.cancelOrder", { botId: BOT, orderId: "o1" }],
    ])("%s runs after a short wait and is journaled as usual", async (type, payload) => {
      const reply = execute(wire(type, payload));
      await vi.waitFor(() => expect(journal.lookup).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(RISK_REDUCING_LOOKUP_MS);
      expect((await reply).ok).toBe(true);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(journal.rows.get(CMD_ID)?.outcome).toBe("ok");
    });

    it("any other command waits for it, and is not started once its deadline has passed", async () => {
      let answer: (row: null) => void = () => {};
      journal.lookup.mockImplementation(() => new Promise((r) => (answer = r)));
      const reply = execute(wire("bot.start", { botId: BOT }));
      await vi.waitFor(() => expect(journal.lookup).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(10_001);
      expect(handler).not.toHaveBeenCalled();
      answer(null);
      expect((await reply).error?.code).toBe("TIMEOUT");
      expect(handler).not.toHaveBeenCalled();
      expect(journal.begin).not.toHaveBeenCalled();
    });
  });

  it("a risk-reducing command runs when the journal fails", async () => {
    journal.down = true;
    expect((await execute(wire("bot.pause", { botId: BOT }))).ok).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("an expired command with a stored reply returns the stored reply", async () => {
    const first = await execute(topUp("5"));
    loseCache();
    expect(await execute(wire("bot.topUp", { botId: BOT, amount: "5" }, { issuedAt: Date.now() - 20_000 }))).toEqual(
      first,
    );
  });

  it("internal and effect-free commands stay out of the journal", async () => {
    await execute(wire("evt.relay", { channel: "bots", event: { type: "x" } }));
    expect(journal.lookup).not.toHaveBeenCalled();
    expect(journal.begin).not.toHaveBeenCalled();
  });
});

describe("CommandConsumer deadlines of concurrent deliveries", () => {
  it("a fresh retry does not join an expired delivery of the same key", async () => {
    const expired = topUp("5");
    expired.issuedAt = Date.now() - 20_000;
    const [a, b] = await Promise.all([execute(expired), execute(topUp("5"))]);
    expect(a.error?.code).toBe("TIMEOUT");
    expect(b.ok).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("an expired duplicate joins a fresh run in flight", async () => {
    const expired = topUp("5");
    expired.issuedAt = Date.now() - 20_000;
    const [a, b] = await Promise.all([execute(topUp("5")), execute(expired)]);
    expect(a.ok).toBe(true);
    expect(b).toEqual(a);
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("CommandConsumer shutdown", () => {
  it("does not dispatch a batch read after stop(); the message stays pending", async () => {
    let deliver!: (v: unknown) => void;
    const xack = vi.fn();
    const r = Object.assign(new FakeRedis(), {
      xgroup: vi.fn(async () => "OK"),
      xautoclaim: vi.fn(async () => ["0-0", [], []]),
      xack,
      xreadgroup: vi.fn(() => new Promise((res) => (deliver = res))),
      multi: () => ({ xack: () => ({ xdel: () => ({ exec: async () => xack() }) }) }),
    });
    const c = new CommandConsumer(
      r as unknown as Redis,
      r as unknown as Redis,
      cipher,
      "e1",
      handler,
      pino({ level: "silent" }),
    );
    await c.start();
    await new Promise((res) => setImmediate(res));
    const stopped = c.stop(1_000);
    deliver([[KEYS.cmdStream, [["1-0", ["cmd", JSON.stringify(topUp("5"))]]]]]);
    await stopped;
    await new Promise((res) => setTimeout(res, 20));
    expect(handler).not.toHaveBeenCalled();
    expect(xack).not.toHaveBeenCalled();
    expect(r.xreadgroup).toHaveBeenCalledTimes(1);
  });

  it("waits for handlers that were dispatched before stop()", async () => {
    let finish!: () => void;
    handler.mockImplementation(() => new Promise((res) => (finish = () => res({ ok: 1 }))));
    let reads = 0;
    const xack = vi.fn();
    const r = Object.assign(new FakeRedis(), {
      xgroup: vi.fn(async () => "OK"),
      xautoclaim: vi.fn(async () => ["0-0", [], []]),
      xack,
      xreadgroup: vi.fn(async () => {
        reads++;
        if (reads === 1) return [[KEYS.cmdStream, [["1-0", ["cmd", JSON.stringify(topUp("5"))]]]]];
        await new Promise((res) => setTimeout(res, 5));
        return null;
      }),
      multi: () => ({ xack: () => ({ xdel: () => ({ exec: async () => xack() }) }) }),
    });
    const c = new CommandConsumer(
      r as unknown as Redis,
      r as unknown as Redis,
      cipher,
      "e1",
      handler,
      pino({ level: "silent" }),
    );
    await c.start();
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    let done = false;
    const stopped = c.stop(2_000).then(() => (done = true));
    await new Promise((res) => setTimeout(res, 30));
    expect(done).toBe(false);
    finish();
    await stopped;
    expect(xack).toHaveBeenCalledTimes(1);
  });
});
