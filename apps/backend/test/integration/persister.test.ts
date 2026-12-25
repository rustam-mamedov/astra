import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { and, eq, inArray } from "drizzle-orm";
import { Registry } from "prom-client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { inject } from "vitest";
import type { EngineCommand } from "../../src/bus/envelope.js";
import { newId } from "../../src/common/ids.js";
import { createDb, type DbHandle } from "../../src/db/client.js";
import * as s from "../../src/db/schema.js";
import { activity, botLogs, equityPoints } from "../../src/db/schema-partitioned.js";
import { PersistCommandJournal } from "../../src/engine/command-journal.js";
import type { PersistRecord } from "../../src/engine/ports.js";
import { loadPendingHalts } from "../../src/engine/persist/deadletter.js";
import { decodeJson } from "../../src/engine/persist/json.js";
import { Persister, type DeadletterEvent, type PersisterOptions } from "../../src/engine/persist/writer.js";
import { silentLog } from "./helpers.js";

/**
 * Persister against a real Postgres 18 with the real migrations: coalescing, one transaction
 * per batch with bisection to the dead-letter file, command groups, conflict semantics, partitions, droppable
 * overflow, io worker crash / respawn and throughput.
 */

let h: DbHandle;
let dir: string;
const ACCOUNT = newId();
const bots: string[] = [];
const commands: string[] = [];
const open: Persister[] = [];
const hex = (n: number) => `0x${randomBytes(n).toString("hex")}`;

function persister(over: Partial<PersisterOptions> = {}): { p: Persister; reg: Registry } {
  const reg = new Registry();
  const p = new Persister({
    databaseUrl: inject("databaseUrl"),
    journalDir: dir,
    log: silentLog,
    registry: reg,
    ...over,
  });
  open.push(p);
  return { p, reg };
}

async function metric(reg: Registry, name: string, labels: Record<string, string> = {}): Promise<number> {
  const m = await reg.getSingleMetric(name)?.get();
  let sum = 0;
  for (const v of m?.values ?? []) {
    const series = (v as { metricName?: string }).metricName;
    if (series !== undefined && series !== name && series !== `${name}_count`) continue;
    if (Object.entries(labels).every(([k, x]) => v.labels[k] === x)) sum += v.value;
  }
  return sum;
}

function botRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  const id = newId();
  bots.push(id);
  return {
    id,
    name: `persist-${id}`,
    accountId: ACCOUNT,
    strategyId: "demo",
    strategyVersion: "1.0.0",
    params: {},
    risk: {},
    ...over,
  };
}

async function seedBot(over: Record<string, unknown> = {}): Promise<string> {
  const row = botRow(over);
  await h.db.insert(s.bots).values(row as typeof s.bots.$inferInsert);
  return row.id as string;
}

let seq = 0;
function orderRow(botId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: newId(),
    clientSeq: BigInt(++seq),
    botId,
    accountId: ACCOUNT,
    marketId: "m1",
    tokenId: "t1",
    outcome: "Yes",
    side: "BUY",
    type: "LIMIT",
    timeInForce: "GTC",
    priceMicros: 500_000n,
    sizeMicros: 10_000_000n,
    status: "open",
    ...over,
  };
}

function fillRow(botId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: newId(),
    botId,
    accountId: ACCOUNT,
    marketId: "m1",
    tokenId: "t1",
    outcome: "Yes",
    exchangeTradeId: hex(8),
    exchangeOrderId: hex(8),
    kind: "fill",
    side: "BUY",
    liquidityRole: "taker",
    priceMicros: 500_000n,
    sharesMicros: 2_000_000n,
    amountMicros: 1_000_000n,
    feeMicros: 10_000n,
    settlementStatus: "matched",
    ts: new Date(),
    ...over,
  };
}

const logRow = (botId: string, over: Record<string, unknown> = {}) => ({
  id: newId(),
  botId,
  ts: new Date(),
  level: "INFO",
  category: "SYSTEM",
  message: "hello",
  ...over,
});

beforeAll(async () => {
  h = createDb({ DATABASE_URL: inject("databaseUrl"), DATABASE_POOL_MAX: 2 });
  dir = mkdtempSync(join(tmpdir(), "astra-persist-"));
  await h.db.insert(s.accounts).values({
    id: ACCOUNT,
    name: `persist-${ACCOUNT}`,
    walletAddress: hex(20),
    walletType: "EOA",
    signerAddress: hex(20),
    secretsMask: { privateKey: "••••0000", relayerApiKey: "••••0000" },
  });
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((p) => p.close(2_000)));
});

afterAll(async () => {
  // Leave the shared database as found: other suites delete `accounts` wholesale.
  if (bots.length > 0) {
    await h.db.delete(s.trades).where(eq(s.trades.accountId, ACCOUNT));
    await h.db.delete(s.orders).where(eq(s.orders.accountId, ACCOUNT));
    await h.db.delete(s.positions).where(eq(s.positions.accountId, ACCOUNT));
    await h.db.delete(s.budgetLedger).where(inArray(s.budgetLedger.botId, bots));
    await h.db.delete(s.botConfigVersions).where(inArray(s.botConfigVersions.botId, bots));
    await h.db.delete(equityPoints).where(inArray(equityPoints.botId, bots));
    await h.db.delete(botLogs).where(inArray(botLogs.botId, bots));
    await h.db.delete(activity).where(inArray(activity.botId, bots));
    await h.db.delete(s.bots).where(inArray(s.bots.id, bots));
  }
  if (commands.length > 0) await h.db.delete(s.commandLog).where(inArray(s.commandLog.id, commands));
  await h.db.delete(s.accounts).where(eq(s.accounts.id, ACCOUNT));
  await h.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("Persister", () => {
  it("coalesces bot updates and order snapshots into one batch", async () => {
    const { p, reg } = persister();
    const bot = botRow({ status: "idle" });
    p.enqueue({ kind: "bot.insert", row: bot });
    for (let i = 1; i <= 100; i++)
      p.enqueue({
        kind: "bot.update",
        id: bot.id as string,
        set: { cashMicros: BigInt(i), tradesCount: BigInt(i) },
      });
    p.enqueue({
      kind: "bot.update",
      id: bot.id as string,
      set: { status: "running", startedAt: 1_700_000_000_000 },
    });
    const order = orderRow(bot.id as string, { status: "pending_submit" });
    p.enqueue({ kind: "order", row: order });
    p.enqueue({
      kind: "order",
      row: { ...order, status: "open", exchangeOrderId: hex(16), filledMicros: 1_000_000n },
    });
    await p.flush();

    const [b] = await h.db
      .select()
      .from(s.bots)
      .where(eq(s.bots.id, bot.id as string));
    expect(b).toMatchObject({
      status: "running",
      cashMicros: 100n,
      tradesCount: 100n,
      startedAt: new Date(1_700_000_000_000),
    });
    const [o] = await h.db
      .select()
      .from(s.orders)
      .where(eq(s.orders.id, order.id as string));
    expect(o).toMatchObject({
      status: "open",
      filledMicros: 1_000_000n,
      clientSeq: order.clientSeq,
    });
    expect(await metric(reg, "astra_persister_batch_records")).toBe(1);
    const batch = await reg.getSingleMetric("astra_persister_batch_records")?.get();
    expect(
      batch?.values.find((v) => (v as { metricName?: string }).metricName === "astra_persister_batch_records_sum")
        ?.value,
    ).toBe(2);
    expect(await metric(reg, "astra_persister_flush_seconds")).toBe(1);
  });

  it("bisects a batch with bad records: the rest commits, the bad ones go to deadletter.ndjson and pending_halts.json", async () => {
    const events: DeadletterEvent[] = [];
    const { p, reg } = persister({ onDeadletter: (ev) => events.push(ev) });
    const [okBot, haltBot] = [await seedBot(), await seedBot({ status: "running" })];
    const good = orderRow(okBot);
    const bad = orderRow(okBot, { status: "bogus" });
    const log = logRow(okBot);
    p.enqueue({ kind: "bot.update", id: okBot, set: { cashMicros: 5n } }, "g-ok");
    p.enqueue({ kind: "order", row: good }, "g-ok");
    p.enqueue({ kind: "order", row: bad }, "g-bad");
    p.enqueue({ kind: "bot.update", id: haltBot, set: { status: "stopped", statusReason: "nope" } }, "g-halt");
    p.enqueue({ kind: "log", row: log });
    p.enqueue({ kind: "bot.update", id: newId(), set: { cashMicros: 1n } });
    const outcomes = await Promise.all(["g-ok", "g-bad", "g-halt"].map((g) => p.waitGroup(g, 5_000)));
    expect(outcomes).toEqual(["committed", "deadletter", "deadletter"]);
    await p.flush();

    expect(await h.db.select({ c: s.bots.cashMicros }).from(s.bots).where(eq(s.bots.id, okBot))).toEqual([{ c: 5n }]);
    expect(await h.db.select({ s: s.bots.status }).from(s.bots).where(eq(s.bots.id, haltBot))).toEqual([
      { s: "running" },
    ]);
    expect(await h.db.$count(s.orders, inArray(s.orders.id, [good.id as string, bad.id as string]))).toBe(1);
    expect(await h.db.$count(botLogs, eq(botLogs.id, log.id))).toBe(1);

    const mine = readFileSync(join(dir, "deadletter.ndjson"), "utf8")
      .trim()
      .split("\n")
      .filter((l) => l.includes(bad.id as string) || l.includes(haltBot))
      .map((l) => decodeJson(l) as Record<string, unknown>);
    expect(mine).toHaveLength(2);
    const badLine = mine.find((l) => l.kind === "order");
    expect(badLine).toMatchObject({
      groups: ["g-bad"],
      error: { code: "23514", constraint: "orders_status_ck" },
    });
    // bigint-safe round trip of the record itself.
    expect((badLine?.record as { row: { priceMicros: unknown } }).row.priceMicros).toBe(500_000n);
    expect(events.map((e) => [e.kind, e.haltedBotId, e.error.code])).toEqual(
      expect.arrayContaining([
        ["order", null, "23514"],
        ["bot.update", haltBot, "23514"],
        ["bot.update", null, "RECORD"],
      ]),
    );
    expect(await metric(reg, "astra_persister_deadletter_total", { kind: "order" })).toBe(1);
    expect(await metric(reg, "astra_persister_deadletter_total", { kind: "bot.update" })).toBe(2);

    const halts = await loadPendingHalts(dir);
    expect(halts.get(haltBot)).toMatchObject({
      botId: haltBot,
      status: "stopped",
      statusReason: "nope",
    });
    await p.clearPendingHalts(halts.values());
    expect((await loadPendingHalts(dir)).has(haltBot)).toBe(false);
  });

  it("a halt Postgres refuses again after a restart stays pending", async () => {
    const { p } = persister();
    const bot = await seedBot({ status: "running" });
    const halt = () => p.enqueue({ kind: "bot.update", id: bot, set: { status: "stopped", statusReason: "nope" } });
    halt();
    await p.flush();
    const loaded = await loadPendingHalts(dir);
    expect(loaded.has(bot)).toBe(true);
    // The start of the next engine: it writes the halted status, flushes and clears the halts it has loaded.
    await new Promise((r) => setTimeout(r, 5));
    halt();
    await p.flush();
    await p.clearPendingHalts(loaded.values());
    expect((await loadPendingHalts(dir)).get(bot)).toMatchObject({ status: "stopped" });
  });

  it("waitGroup times out while the database is unreachable; the records stay critical backlog", async () => {
    const { p } = persister({
      databaseUrl: "postgres://astra:astra@127.0.0.1:1/astra",
      retryBaseMs: 10,
      retryMaxMs: 50,
    });
    const bot = newId();
    p.enqueue({ kind: "bot.update", id: bot, set: { cashMicros: 1n } }, "g");
    p.enqueue({ kind: "log", row: logRow(bot, { level: "DEBUG" }) });
    expect(await p.waitGroup("g", 300)).toBe("timeout");
    expect(p.criticalBacklog()).toBe(1);
    expect(p.backlog()).toEqual({ critical: 1, droppable: 0 });
    const t0 = performance.now();
    await p.close(200);
    expect(performance.now() - t0).toBeLessThan(3_000);
  });

  it("a pause the unreachable database never took survives the shutdown", async () => {
    const { p } = persister({
      databaseUrl: "postgres://astra:astra@127.0.0.1:1/astra",
      retryBaseMs: 10,
      retryMaxMs: 50,
    });
    const [paused, resumed, untouched] = [newId(), newId(), newId()];
    const update = (id: string, set: Record<string, unknown>) => p.enqueue({ kind: "bot.update", id, set });
    update(paused, { status: "paused", statusReason: "manual" });
    update(resumed, { status: "paused", statusReason: "manual" });
    // Longer than the flush interval: this batch is in flight, what follows waits in the buffer.
    await new Promise((r) => setTimeout(r, 250));
    update(paused, { cashMicros: 1n });
    update(resumed, { status: "running", statusReason: null });
    update(untouched, { cashMicros: 1n });
    await p.close(200);

    const halts = await loadPendingHalts(dir);
    expect(halts.get(paused)).toMatchObject({ status: "paused", statusReason: "manual" });
    // Its last status is `running`; Postgres still has the older one, whatever that is.
    expect(halts.has(resumed)).toBe(false);
    expect(halts.has(untouched)).toBe(false);
  });

  it("a duplicate fill only updates settlement status / tx hash; resolution trades conflict per position", async () => {
    const { p } = persister();
    const bot = await seedBot();
    const fill = fillRow(bot);
    p.enqueue({ kind: "trade", row: fill });
    await p.flush();
    const tx = hex(32);
    p.enqueue({
      kind: "trade",
      row: {
        ...fill,
        id: newId(),
        priceMicros: 1n,
        feeMicros: 0n,
        settlementStatus: "confirmed",
        txHash: tx,
      },
    });
    await p.flush();
    p.enqueue({
      kind: "trade",
      row: { ...fill, id: newId(), settlementStatus: null, txHash: null },
    });
    const positionId = newId();
    const resolution: Record<string, unknown> = {
      ...fillRow(bot),
      kind: "resolution",
      exchangeTradeId: null,
      exchangeOrderId: null,
      side: null,
      liquidityRole: null,
      positionId,
    };
    p.enqueue({ kind: "trade", row: { ...resolution, settlementStatus: null } });
    await p.flush();
    p.enqueue({
      kind: "trade",
      row: {
        ...resolution,
        id: newId(),
        amountMicros: 0n,
        settlementStatus: "confirmed",
        txHash: tx,
      },
    });
    await p.flush();

    const rows = await h.db.select().from(s.trades).where(eq(s.trades.botId, bot));
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.kind === "fill")).toMatchObject({
      id: fill.id,
      priceMicros: 500_000n,
      feeMicros: 10_000n,
      settlementStatus: "confirmed",
      txHash: tx,
    });
    expect(rows.find((r) => r.kind === "resolution")).toMatchObject({
      id: resolution.id,
      amountMicros: 1_000_000n,
      settlementStatus: "confirmed",
      txHash: tx,
    });
  });

  it("ledger entries are no-ops on a repeated command id; equity points upsert by (bot, ts); config versions insert once", async () => {
    const { p } = persister();
    const bot = await seedBot();
    const cmd = newId();
    const ledger = {
      botId: bot,
      type: "top_up",
      amountMicros: 5_000_000n,
      capitalAfterMicros: 15_000_000n,
      commandId: cmd,
    };
    const ledgerId = newId();
    p.enqueue({ kind: "ledger", row: { id: ledgerId, ...ledger } });
    const ts = new Date();
    p.enqueue({
      kind: "equity",
      row: { botId: bot, ts, equityMicros: 1n, capitalMicros: 1n, resolution: "5s" },
    });
    const cfg = {
      id: newId(),
      botId: bot,
      params: { a: 1 },
      marketSelection: ["m1"],
      risk: {},
      changedBy: "user",
    };
    p.enqueue({ kind: "configVersion", row: cfg });
    await p.flush();
    p.enqueue({ kind: "ledger", row: { id: newId(), ...ledger, amountMicros: 7n } });
    p.enqueue({
      kind: "equity",
      row: { botId: bot, ts: ts.getTime(), equityMicros: 2n, capitalMicros: 3n, resolution: "1m" },
    });
    p.enqueue({ kind: "configVersion", row: { ...cfg, params: { a: 2 } } });
    await p.flush();

    expect(
      await h.db
        .select({ a: s.budgetLedger.amountMicros })
        .from(s.budgetLedger)
        .where(eq(s.budgetLedger.commandId, cmd)),
    ).toEqual([{ a: 5_000_000n }]);
    expect(await h.db.select().from(equityPoints).where(eq(equityPoints.botId, bot))).toEqual([
      // Values are replaced, the stored resolution is kept (downsampling owns it).
      { botId: bot, ts, equityMicros: 2n, capitalMicros: 3n, resolution: "5s" },
    ]);
    expect(
      await h.db
        .select({ p: s.botConfigVersions.params })
        .from(s.botConfigVersions)
        .where(eq(s.botConfigVersions.botId, bot)),
    ).toEqual([{ p: { a: 1 } }]);

    // A reverted money command removes its (committed) row; a missing id is a no-op; a retry inserts it anew.
    p.enqueue({ kind: "ledger.delete", id: ledgerId });
    p.enqueue({ kind: "ledger.delete", id: newId() });
    await p.flush();
    const ledgerOf = () =>
      h.db.select({ a: s.budgetLedger.amountMicros }).from(s.budgetLedger).where(eq(s.budgetLedger.commandId, cmd));
    expect(await ledgerOf()).toEqual([]);
    p.enqueue({ kind: "ledger", row: { id: newId(), ...ledger } });
    await p.flush();
    expect(await ledgerOf()).toEqual([{ a: 5_000_000n }]);
  });

  it("writes partitioned tables, creates a missing partition near now and dead-letters rows far outside", async () => {
    const { p } = persister();
    const bot = await seedBot();
    const past = new Date(Date.now() - 45 * 86_400_000);
    // The migrations create monthly partitions from the current month on: this one is missing.
    const probe = await h.db
      .insert(equityPoints)
      .values({ botId: bot, ts: past, equityMicros: 0n, capitalMicros: 0n, resolution: "15m" })
      .then(
        () => null,
        (err: { cause?: { message?: string } }) => err.cause?.message ?? "",
      );
    expect(probe).toMatch(/no partition of relation/);
    const now = new Date();
    const act = { id: newId(), ts: now, botId: bot, kind: "system", message: "started" };
    p.enqueue({ kind: "log", row: logRow(bot, { ts: now, context: { n: 1n } }) }, "g");
    p.enqueue({ kind: "activity", row: act }, "g");
    p.enqueue(
      {
        kind: "equity",
        row: { botId: bot, ts: past, equityMicros: 9n, capitalMicros: 9n, resolution: "15m" },
      },
      "g",
    );
    p.enqueue({ kind: "log", row: logRow(bot, { ts: new Date("2020-01-01T00:00:00Z") }) }, "old");
    expect(await p.waitGroup("g", 10_000)).toBe("committed");
    expect(await p.waitGroup("old", 10_000)).toBe("deadletter");

    expect(await h.db.$count(botLogs, eq(botLogs.botId, bot))).toBe(1);
    expect(await h.db.select().from(activity).where(eq(activity.botId, bot))).toEqual([act]);
    expect(await h.db.$count(equityPoints, and(eq(equityPoints.botId, bot), eq(equityPoints.ts, past)))).toBe(1);
  });

  it("drops the oldest droppable records above the cap and counts them; critical records are kept", async () => {
    const { p, reg } = persister({ droppableCap: 10 });
    const bot = await seedBot();
    for (let i = 0; i < 50; i++) p.enqueue({ kind: "log", row: logRow(bot, { level: "DEBUG", message: `d${i}` }) });
    for (let i = 0; i < 5; i++) p.enqueue({ kind: "log", row: logRow(bot, { level: "INFO", message: `i${i}` }) });
    expect(p.backlog()).toEqual({ critical: 5, droppable: 10 });
    await p.flush();
    const rows = await h.db.select({ m: botLogs.message }).from(botLogs).where(eq(botLogs.botId, bot));
    expect(rows.map((r) => r.m).sort()).toEqual(
      [...Array.from({ length: 10 }, (_, i) => `d${40 + i}`), "i0", "i1", "i2", "i3", "i4"].sort(),
    );
    expect(await metric(reg, "astra_persister_dropped_total", { kind: "log" })).toBe(40);
  });

  it("re-sends the unacknowledged batch to a respawned worker without duplicates", async () => {
    const { p, reg } = persister({ exitAfterCommit: 1 });
    const bot = botRow();
    const cmd = newId();
    commands.push(cmd);
    const botId = bot.id as string;
    const records: PersistRecord[] = [
      { kind: "bot.insert", row: bot },
      { kind: "bot.update", id: botId, set: { cashMicros: 10n, tradesCount: 1n } },
      { kind: "order", row: orderRow(botId, { status: "filled" }) },
      { kind: "trade", row: fillRow(botId) },
      {
        kind: "position",
        row: {
          id: newId(),
          botId,
          accountId: ACCOUNT,
          marketId: "m1",
          tokenId: "t1",
          outcome: "Yes",
          sharesMicros: 2_000_000n,
        },
      },
      {
        kind: "ledger",
        row: {
          id: newId(),
          botId,
          type: "initial",
          amountMicros: 10n,
          capitalAfterMicros: 10n,
          commandId: cmd,
        },
      },
      {
        kind: "equity",
        row: { botId, ts: new Date(), equityMicros: 10n, capitalMicros: 10n, resolution: "5s" },
      },
      { kind: "log", row: logRow(botId) },
      {
        kind: "activity",
        row: { id: newId(), ts: new Date(), botId, kind: "system", message: "x" },
      },
      {
        kind: "commandLog",
        row: { id: cmd, type: "bot.create", payload: { name: bot.name }, fingerprint: "fp", issuedAt: new Date() },
      },
      {
        kind: "configVersion",
        row: { id: newId(), botId, params: {}, marketSelection: [], risk: {}, changedBy: "create" },
      },
    ];
    for (const r of records) p.enqueue(r, cmd);
    expect(await p.waitGroup(cmd, 15_000)).toBe("committed");
    expect(await metric(reg, "astra_persister_worker_restarts_total")).toBe(1);

    // The respawned worker keeps working.
    p.enqueue({
      kind: "commandLog",
      row: { id: cmd, result: { ok: true }, finishedAt: new Date() },
    });
    await p.flush();

    expect(
      await Promise.all([
        h.db.$count(s.bots, eq(s.bots.id, botId)),
        h.db.$count(s.orders, eq(s.orders.botId, botId)),
        h.db.$count(s.trades, eq(s.trades.botId, botId)),
        h.db.$count(s.positions, eq(s.positions.botId, botId)),
        h.db.$count(s.budgetLedger, eq(s.budgetLedger.botId, botId)),
        h.db.$count(equityPoints, eq(equityPoints.botId, botId)),
        h.db.$count(botLogs, eq(botLogs.botId, botId)),
        h.db.$count(activity, eq(activity.botId, botId)),
        h.db.$count(s.botConfigVersions, eq(s.botConfigVersions.botId, botId)),
      ]),
    ).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1]);
    const [c] = await h.db.select().from(s.commandLog).where(eq(s.commandLog.id, cmd));
    expect(c).toMatchObject({ type: "bot.create", result: { ok: true } });
    expect(await h.db.select({ c: s.bots.cashMicros }).from(s.bots).where(eq(s.bots.id, botId))).toEqual([{ c: 10n }]);
  });

  it("command journal: the start row commits with the command's group, the finish row completes it", async () => {
    const { p } = persister();
    const journal = new PersistCommandJournal(h.db, p);
    const botId = await seedBot();
    const cmd = newId();
    commands.push(cmd);
    const command = {
      id: cmd,
      type: "bot.topUp",
      payload: { botId, amount: "5" },
      replyTo: "r",
      issuedAt: Date.now(),
      deadlineMs: 5_000,
    } as EngineCommand;
    expect(await journal.lookup(cmd)).toBeNull();
    journal.begin(command, "fp-1");
    p.enqueue(
      {
        kind: "ledger",
        row: {
          id: newId(),
          botId,
          type: "top_up",
          amountMicros: 5_000_000n,
          capitalAfterMicros: 5_000_000n,
          commandId: cmd,
        },
      },
      cmd,
    );
    expect(await p.waitGroup(cmd, 15_000)).toBe("committed");
    expect(await journal.lookup(cmd)).toEqual({ type: "bot.topUp", fp: "fp-1", outcome: null, reply: null });

    journal.finish(cmd, { id: cmd, ok: true, result: { ok: true, persisted: true } }, "ok");
    await p.flush();
    expect(await journal.lookup(cmd)).toEqual({
      type: "bot.topUp",
      fp: "fp-1",
      outcome: "ok",
      reply: { id: cmd, ok: true, result: { ok: true, persisted: true } },
    });

    // A rejection, then a re-run of the same id: the start row resets the outcome.
    const rejected = newId();
    commands.push(rejected);
    const cmd2 = {
      ...command,
      id: rejected,
      type: "account.create",
      payload: { privateKey: "0xsecret" },
    } as unknown as EngineCommand;
    journal.begin(cmd2, "fp-2");
    journal.finish(rejected, { id: rejected, ok: false, error: { code: "VALIDATION", message: "no" } }, "rejected");
    await p.flush();
    const [row] = await h.db.select().from(s.commandLog).where(eq(s.commandLog.id, rejected));
    expect(row).toMatchObject({
      payload: {},
      outcome: "rejected",
      error: { code: "VALIDATION", message: "no" },
      result: null,
    });
    journal.begin(cmd2, "fp-3");
    await p.flush();
    expect(await journal.lookup(rejected)).toEqual({ type: "account.create", fp: "fp-3", outcome: null, reply: null });
  });

  it("writes 10k records in seconds", async () => {
    const { p } = persister();
    const bot = await seedBot();
    const now = Date.now();
    const t0 = performance.now();
    for (let i = 0; i < 2_500; i++) {
      p.enqueue({ kind: "order", row: orderRow(bot) });
      p.enqueue({ kind: "trade", row: fillRow(bot) });
      p.enqueue({ kind: "log", row: logRow(bot, { context: { i } }) });
      p.enqueue({
        kind: "equity",
        row: {
          botId: bot,
          ts: now - i * 1_000,
          equityMicros: BigInt(i),
          capitalMicros: 1n,
          resolution: "5s",
        },
      });
    }
    await p.flush();
    const totalMs = performance.now() - t0;

    const counts = await Promise.all([
      h.db.$count(s.orders, eq(s.orders.botId, bot)),
      h.db.$count(s.trades, eq(s.trades.botId, bot)),
      h.db.$count(botLogs, eq(botLogs.botId, bot)),
      h.db.$count(equityPoints, eq(equityPoints.botId, bot)),
    ]);
    expect(counts).toEqual([2_500, 2_500, 2_500, 2_500]);
    expect(totalMs).toBeLessThan(20_000);
  });

  it("close() flushes everything pending; later records are dropped without throwing", async () => {
    const { p } = persister({ flushIntervalMs: 60_000, batchRecords: 100_000 });
    const bot = await seedBot();
    for (let i = 0; i < 1_000; i++) p.enqueue({ kind: "log", row: logRow(bot) });
    p.enqueue({ kind: "bot.update", id: bot, set: { status: "stopped", statusReason: "manual" } });
    await p.close();
    expect(() => p.enqueue({ kind: "log", row: logRow(bot) })).not.toThrow();
    await p.flush();
    expect(await h.db.$count(botLogs, eq(botLogs.botId, bot))).toBe(1_000);
    expect(await h.db.select({ s: s.bots.status }).from(s.bots).where(eq(s.bots.id, bot))).toEqual([{ s: "stopped" }]);
    // A command that ends after the shutdown grace is not acknowledged as saved.
    p.enqueue({ kind: "bot.update", id: bot, set: { cashMicros: 1n } }, "late");
    expect(await p.waitGroup("late", 1_000)).toBe("deadletter");
  });

  it("abandon() writes nothing more and settles the waiting commands as not saved", async () => {
    const { p } = persister({ flushIntervalMs: 60_000, batchRecords: 100_000 });
    const bot = await seedBot({ status: "stopped" });
    p.enqueue({ kind: "bot.update", id: bot, set: { status: "running" } }, "g");
    const flushed = p.flush();
    p.abandon();
    await flushed;
    expect(await p.waitGroup("g", 1_000)).toBe("deadletter");
    const t0 = performance.now();
    await p.close();
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(await h.db.select({ s: s.bots.status }).from(s.bots).where(eq(s.bots.id, bot))).toEqual([{ s: "stopped" }]);
  });
});
