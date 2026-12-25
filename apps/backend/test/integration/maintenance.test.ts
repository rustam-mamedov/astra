import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, inArray } from "drizzle-orm";
import type { Redis } from "ioredis";
import { Registry } from "prom-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inject } from "vitest";
import { KEYS } from "../../src/bus/keys.js";
import { createRedis, quitAll } from "../../src/bus/redis.js";
import { newId } from "../../src/common/ids.js";
import { createDb, type DbHandle } from "../../src/db/client.js";
import * as s from "../../src/db/schema.js";
import { resetFailedRedeems, withEngineStopped } from "../../src/engine/maintenance.js";
import { appendDeadletter } from "../../src/engine/persist/deadletter.js";
import { REPLAYED_FILE, replayDeadletter, type ReplayResult } from "../../src/engine/persist/replay.js";
import { Persister } from "../../src/engine/persist/writer.js";
import { silentLog } from "./helpers.js";

/**
 * Maintenance scripts against a real Postgres 18 + Redis 8: dead-letter replay of records
 * the real persister refused, after the cause is fixed, and the failed-redeem retry, both under the engine lock.
 */

let h: DbHandle;
let redis: Redis;
let dir: string;
const ACCOUNT = newId();
const bots: string[] = [];
const hex = (n: number) => `0x${randomBytes(n).toString("hex")}`;

async function seedBot(over: Record<string, unknown> = {}): Promise<string> {
  const id = newId();
  bots.push(id);
  await h.db.insert(s.bots).values({
    id,
    name: `maint-${id}`,
    accountId: ACCOUNT,
    strategyId: "demo",
    strategyVersion: "1.0.0",
    params: {},
    risk: {},
    ...over,
  } as typeof s.bots.$inferInsert);
  return id;
}

/** Outcome per kind (`unreadable` lines have none); the persister's line order is not part of the contract. */
const outcomes = (r: ReplayResult[]) => Object.fromEntries(r.map((x) => [x.kind ?? "-", x.outcome]));

const lines = (file: string) =>
  existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean) : [];

beforeAll(async () => {
  h = createDb({ DATABASE_URL: inject("databaseUrl"), DATABASE_POOL_MAX: 2 });
  redis = createRedis({ REDIS_URL: inject("redisUrl") }, "maintenance-test");
  dir = mkdtempSync(join(tmpdir(), "astra-maint-"));
  await h.db.insert(s.accounts).values({
    id: ACCOUNT,
    name: `maint-${ACCOUNT}`,
    walletAddress: hex(20),
    walletType: "EOA",
    signerAddress: hex(20),
    secretsMask: { privateKey: "••••0000", relayerApiKey: "••••0000" },
  });
});

afterAll(async () => {
  await h.db.delete(s.orders).where(eq(s.orders.accountId, ACCOUNT));
  await h.db.delete(s.positions).where(eq(s.positions.accountId, ACCOUNT));
  if (bots.length > 0) {
    await h.db.delete(s.budgetLedger).where(inArray(s.budgetLedger.botId, bots));
    await h.db.delete(s.botConfigVersions).where(inArray(s.botConfigVersions.botId, bots));
    await h.db.delete(s.bots).where(inArray(s.bots.id, bots));
  }
  await h.db.delete(s.accounts).where(eq(s.accounts.id, ACCOUNT));
  await h.close();
  await quitAll(redis);
  rmSync(dir, { recursive: true, force: true });
});

describe("replay-deadletter", () => {
  let orderId: string;
  let haltBot: string;

  beforeAll(async () => {
    // The real persister dead-letters an order with a status the schema refuses and a halting bot.update.
    const p = new Persister({
      databaseUrl: inject("databaseUrl"),
      journalDir: dir,
      log: silentLog,
      registry: new Registry(),
    });
    try {
      const bot = await seedBot();
      haltBot = await seedBot({ status: "running" });
      orderId = newId();
      p.enqueue(
        {
          kind: "order",
          row: {
            id: orderId,
            clientSeq: 1n,
            botId: bot,
            accountId: ACCOUNT,
            marketId: "m1",
            tokenId: "t1",
            outcome: "Yes",
            side: "BUY",
            type: "LIMIT",
            timeInForce: "GTC",
            priceMicros: 500_000n,
            sizeMicros: 10_000_000n,
            status: "bogus",
          },
        },
        "g-order",
      );
      p.enqueue({ kind: "bot.update", id: haltBot, set: { status: "stopped", statusReason: "nope" } }, "g-halt");
      expect(await Promise.all([p.waitGroup("g-order", 5_000), p.waitGroup("g-halt", 5_000)])).toEqual([
        "deadletter",
        "deadletter",
      ]);
    } finally {
      await p.close(2_000);
    }
    expect(lines("deadletter.ndjson")).toHaveLength(2);
  });

  it("records of a command the engine reverted are skipped unless asked", async () => {
    const before = lines("deadletter.ndjson");
    for (const apply of [false, true]) {
      const r = await replayDeadletter(h.db, dir, { apply, botUpdates: true });
      expect(r.find((x) => x.kind === "order")).toMatchObject({
        outcome: "skipped",
        reason: expect.stringContaining("--command-records"),
      });
    }
    expect(lines("deadletter.ndjson")).toEqual(before);
    expect(await h.db.$count(s.orders, eq(s.orders.id, orderId))).toBe(0);
  });

  it("a dry run reports what Postgres refuses now and changes nothing", async () => {
    const before = lines("deadletter.ndjson");
    const r = await replayDeadletter(h.db, dir, { apply: false, commandRecords: true });
    expect(outcomes(r)).toEqual({ order: "failed", "bot.update": "skipped" });
    expect(r.find((x) => x.kind === "order")).toMatchObject({
      id: orderId,
      reason: expect.stringContaining("23514 orders_status_ck"),
    });
    expect(r.find((x) => x.kind === "bot.update")?.id).toBe(haltBot);
    expect(r.map((x) => x.line).sort()).toEqual([1, 2]);
    expect(lines("deadletter.ndjson")).toEqual(before);
    expect(await h.db.$count(s.orders, eq(s.orders.id, orderId))).toBe(0);
  });

  it("after the cause is fixed, --apply applies the record once and moves its line to the replayed file", async () => {
    // "Fix the cause": the operator corrects the refused value in the line itself.
    const path = join(dir, "deadletter.ndjson");
    writeFileSync(path, readFileSync(path, "utf8").replace('"status":"bogus"', '"status":"open"'));
    appendFileSync(path, "{not json\n");

    const dry = await replayDeadletter(h.db, dir, { apply: false, commandRecords: true });
    expect(outcomes(dry)).toEqual({ order: "would-apply", "bot.update": "skipped", "-": "unreadable" });
    expect(await h.db.$count(s.orders, eq(s.orders.id, orderId))).toBe(0);

    const r = await replayDeadletter(h.db, dir, { apply: true, commandRecords: true });
    expect(outcomes(r)).toEqual({ order: "applied", "bot.update": "skipped", "-": "unreadable" });
    expect(r.find((x) => x.outcome === "unreadable")?.line).toBe(3);
    expect(
      await h.db
        .select({ st: s.orders.status, p: s.orders.priceMicros })
        .from(s.orders)
        .where(eq(s.orders.id, orderId)),
    ).toEqual([{ st: "open", p: 500_000n }]);
    const left = lines("deadletter.ndjson");
    expect(left).toHaveLength(2);
    expect(left.some((l) => l.includes(orderId))).toBe(false);
    expect(lines(REPLAYED_FILE)).toHaveLength(1);
    expect(lines(REPLAYED_FILE)[0]).toContain(orderId);

    // Nothing left to apply twice.
    const again = await replayDeadletter(h.db, dir, { apply: true, commandRecords: true });
    expect(outcomes(again)).toEqual({ "bot.update": "skipped", "-": "unreadable" });
    expect(await h.db.$count(s.orders, eq(s.orders.id, orderId))).toBe(1);
  });

  it("bot.update snapshots are applied only when asked; a record still refused stays", async () => {
    const r = await replayDeadletter(h.db, dir, { apply: true, botUpdates: true, commandRecords: true });
    expect(outcomes(r)).toEqual({ "bot.update": "failed", "-": "unreadable" });
    expect(await h.db.select({ st: s.bots.status }).from(s.bots).where(eq(s.bots.id, haltBot))).toEqual([
      { st: "running" },
    ]);
    expect(lines("deadletter.ndjson")).toHaveLength(2);
  });

  it("a row snapshot older than the stored row is superseded; a newer one applies", async () => {
    const d = mkdtempSync(join(tmpdir(), "astra-maint-stale-"));
    const [stored] = await h.db.select().from(s.orders).where(eq(s.orders.id, orderId));
    const at = stored!.updatedAt.getTime();
    // As the engine writes it (`orderRow`): timestamps as epoch ms, not `Date`.
    const snapshot = (status: string, updatedAt: number) => ({
      ts: new Date().toISOString(),
      batch: 1,
      kind: "order" as const,
      groups: null,
      error: { code: "23514", constraint: "orders_status_ck", message: "refused" },
      record: {
        kind: "order" as const,
        row: { ...stored!, createdAt: stored!.createdAt.getTime(), status, updatedAt },
      },
    });
    appendDeadletter(d, [snapshot("bogus", at - 60_000), snapshot("bogus", at)] as never);
    const old = await replayDeadletter(h.db, d, { apply: true });
    expect(old).toMatchObject([
      { kind: "order", outcome: "skipped", reason: expect.stringContaining("superseded") },
      { kind: "order", outcome: "skipped", reason: expect.stringContaining("superseded") },
    ]);
    expect(readFileSync(join(d, "deadletter.ndjson"), "utf8").split("\n").filter(Boolean)).toHaveLength(2);
    rmSync(join(d, "deadletter.ndjson"));

    appendDeadletter(d, [snapshot("cancelled", at + 60_000)] as never);
    expect(outcomes(await replayDeadletter(h.db, d, { apply: true }))).toEqual({ order: "applied" });
    expect(await h.db.select({ st: s.orders.status }).from(s.orders).where(eq(s.orders.id, orderId))).toEqual([
      { st: "cancelled" },
    ]);
    rmSync(d, { recursive: true, force: true });
  });

  it("a kill switch activation is applied although it belongs to a command; its dismissal is not", async () => {
    const d = mkdtempSync(join(tmpdir(), "astra-maint-ks-"));
    const now = Date.now() + 3_600_000;
    const ks = (on: boolean) => ({
      ts: new Date().toISOString(),
      batch: 1,
      kind: "systemState" as const,
      groups: [newId()],
      error: { code: "57014", message: "refused" },
      record: {
        kind: "systemState" as const,
        row: {
          id: 1,
          killSwitchActivatedAt: on ? now : null,
          killSwitchClosePositions: on ? false : null,
          updatedAt: now,
        },
      },
    });
    appendDeadletter(d, [ks(true), ks(false)] as never);
    // A dry run: the shared system_state row stays as it is for the other tests.
    const r = await replayDeadletter(h.db, d, { apply: false });
    expect(r.map((x) => x.outcome)).toEqual(["would-apply", "skipped"]);
    rmSync(d, { recursive: true, force: true });
  });

  it("an unreadable line is reported without its content", async () => {
    const d = mkdtempSync(join(tmpdir(), "astra-maint-bad-"));
    writeFileSync(join(d, "deadletter.ndjson"), '{"secretish":tru}\n{"record":{}}\n');
    expect(await replayDeadletter(h.db, d, { apply: false })).toMatchObject([
      { outcome: "unreadable", reason: "not valid JSON" },
      { outcome: "unreadable", reason: "not a dead-letter record" },
    ]);
    rmSync(d, { recursive: true, force: true });
  });

  it("stops before the next record once the guard throws (engine lock lost)", async () => {
    const before = lines("deadletter.ndjson");
    await expect(
      replayDeadletter(h.db, dir, {
        apply: true,
        botUpdates: true,
        commandRecords: true,
        guard: () => {
          throw new Error("lock lost");
        },
      }),
    ).rejects.toThrow("lock lost");
    expect(lines("deadletter.ndjson")).toEqual(before);
  });

  it("a missing dead-letter file is nothing to replay", async () => {
    expect(await replayDeadletter(h.db, mkdtempSync(join(tmpdir(), "astra-maint-empty-")), { apply: true })).toEqual(
      [],
    );
  });
});

describe("retry-redeem", () => {
  it("sets failed redemptions of resolved positions back to pending, per account if given", async () => {
    const bot = await seedBot({ status: "stopped" });
    const pos = (redeemStatus: string) => ({
      id: newId(),
      botId: bot,
      accountId: ACCOUNT,
      marketId: `m-${redeemStatus}`,
      tokenId: `t-${redeemStatus}`,
      outcome: "Yes",
      sharesMicros: 5_000_000n,
      status: "resolved",
      payoutMicros: 5_000_000n,
      redeemStatus,
    });
    const [failed, redeemed] = [pos("failed"), pos("redeemed")];
    await h.db.insert(s.positions).values([failed, redeemed]);
    const status = async () =>
      Object.fromEntries(
        (
          await h.db
            .select({ id: s.positions.id, r: s.positions.redeemStatus })
            .from(s.positions)
            .where(eq(s.positions.accountId, ACCOUNT))
        ).map((x) => [x.id, x.r]),
      );

    expect(await resetFailedRedeems(h.db, { apply: false })).toMatchObject({ reset: 0 });
    expect((await resetFailedRedeems(h.db, { apply: false, accountId: ACCOUNT })).ids).toEqual([failed.id]);
    expect(await status()).toEqual({ [failed.id]: "failed", [redeemed.id]: "redeemed" });

    expect(await resetFailedRedeems(h.db, { apply: true, accountId: newId() })).toEqual({ ids: [], reset: 0 });
    expect(await resetFailedRedeems(h.db, { apply: true, accountId: ACCOUNT })).toEqual({ ids: [failed.id], reset: 1 });
    expect(await status()).toEqual({ [failed.id]: "pending", [redeemed.id]: "redeemed" });
  });
});

describe("engine lock guard", () => {
  it("refuses while the engine holds the lock and holds it for the run otherwise", async () => {
    await redis.set(KEYS.engineLock, "engine-instance", "PX", 10_000);
    await expect(withEngineStopped(redis, async () => "ran", 300)).rejects.toThrow(/engine is running/);
    expect(await redis.get(KEYS.engineLock)).toBe("engine-instance");
    await redis.del(KEYS.engineLock);

    const held = await withEngineStopped(redis, async () => redis.get(KEYS.engineLock));
    expect(held).toMatch(/^maintenance-/);
    expect(await redis.get(KEYS.engineLock)).toBeNull();
  });
});
