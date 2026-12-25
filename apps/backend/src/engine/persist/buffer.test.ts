import { describe, expect, it, vi } from "vitest";
import type { PersistRecord } from "../ports.js";
import { GroupTracker, isDroppable, PersistBuffer, type Entry } from "./buffer.js";

const log = (id: string, level = "INFO"): PersistRecord => ({
  kind: "log",
  row: { id, botId: "b", ts: 1, level, category: "SYSTEM", message: id },
});

function buf(cap = 100) {
  const evicted: Entry[] = [];
  return { b: new PersistBuffer(cap, (e) => evicted.push(e)), evicted };
}

describe("PersistBuffer coalescing", () => {
  it("merges bot.update `set` per id without touching the caller's objects", () => {
    const { b } = buf();
    const first = { cashMicros: 1n, status: "running" };
    b.add({ kind: "bot.update", id: "b1", set: first });
    b.add({ kind: "bot.update", id: "b1", set: { cashMicros: 2n, tradesCount: 3n } });
    b.add({ kind: "bot.update", id: "b2", set: { status: "paused" } });
    expect(b.size).toBe(2);
    const [e1, e2] = b.take(10);
    expect(e1?.rec).toEqual({
      kind: "bot.update",
      id: "b1",
      set: { cashMicros: 2n, status: "running", tradesCount: 3n },
    });
    expect(e2?.rec).toEqual({ kind: "bot.update", id: "b2", set: { status: "paused" } });
    expect(first).toEqual({ cashMicros: 1n, status: "running" });
  });

  it("folds a bot.update into a pending bot.insert of the same id", () => {
    const { b } = buf();
    b.add({ kind: "bot.insert", row: { id: "b1", name: "A", status: "idle" } });
    b.add({ kind: "bot.update", id: "b1", set: { status: "running" } });
    expect(b.take(10).map((e) => e.rec)).toEqual([
      { kind: "bot.insert", row: { id: "b1", name: "A", status: "running" } },
    ]);
  });

  it("replaces older order / position / trade snapshots of the same id and keeps their position", () => {
    const { b } = buf();
    b.add({ kind: "order", row: { id: "o1", status: "pending_submit" } });
    b.add(log("l1"));
    b.add({ kind: "order", row: { id: "o1", status: "open", filledMicros: 0n } });
    b.add({ kind: "position", row: { id: "p1", sharesMicros: 1n } });
    b.add({ kind: "position", row: { id: "p1", sharesMicros: 2n } });
    b.add({ kind: "trade", row: { id: "t1", settlementStatus: "matched" } });
    b.add({ kind: "trade", row: { id: "t1", settlementStatus: "confirmed" } });
    const recs = b.take(10).map((e) => e.rec);
    expect(recs).toEqual([
      { kind: "order", row: { id: "o1", status: "open", filledMicros: 0n } },
      log("l1"),
      { kind: "position", row: { id: "p1", sharesMicros: 2n } },
      { kind: "trade", row: { id: "t1", settlementStatus: "confirmed" } },
    ]);
  });

  it("appends inserts (ledger, logs, config versions) and merges command_log per id", () => {
    const { b } = buf();
    b.add({ kind: "ledger", row: { id: "l1", commandId: "c" } });
    b.add({ kind: "ledger", row: { id: "l1", commandId: "c" } });
    b.add({ kind: "commandLog", row: { id: "c", type: "bot.topUp", issuedAt: 1 } });
    b.add({ kind: "commandLog", row: { id: "c", result: { ok: true } } });
    const recs = b.take(10).map((e) => e.rec);
    expect(recs).toHaveLength(3);
    expect(recs[2]).toEqual({
      kind: "commandLog",
      row: { id: "c", type: "bot.topUp", issuedAt: 1, result: { ok: true } },
    });
  });

  it("coalesces equity points by (botId, ts) whatever the ts representation; a critical one promotes a droppable one", () => {
    const { b } = buf();
    b.add({ kind: "equity", row: { botId: "b", ts: 1000, equityMicros: 1n }, droppable: true });
    expect([b.criticalSize, b.droppableSize]).toEqual([0, 1]);
    b.add({ kind: "equity", row: { botId: "b", ts: new Date(1000), equityMicros: 2n } });
    expect([b.criticalSize, b.droppableSize]).toEqual([1, 0]);
    // A later droppable snapshot of the same point stays critical.
    b.add({ kind: "equity", row: { botId: "b", ts: 1000, equityMicros: 3n }, droppable: true });
    const [e] = b.take(10);
    expect(e).toMatchObject({ droppable: false, rec: { row: { equityMicros: 3n } } });
  });

  it("classifies droppable records (DEBUG logs, 5 s equity points, activity)", () => {
    expect(isDroppable(log("a", "DEBUG"))).toBe(true);
    expect(isDroppable(log("a", "INFO"))).toBe(false);
    expect(isDroppable({ kind: "log", row: { level: "INFO" }, droppable: true })).toBe(true);
    expect(isDroppable({ kind: "equity", row: {} })).toBe(false);
    expect(isDroppable({ kind: "equity", row: {}, droppable: true })).toBe(true);
    expect(isDroppable({ kind: "activity", row: {} })).toBe(true);
    expect(isDroppable({ kind: "order", row: {} })).toBe(false);
  });

  it("never drops a record of a group", () => {
    const { b } = buf(1);
    expect(b.add({ kind: "activity", row: { id: "a" } }, "cmd")).toBe(true);
    expect([b.criticalSize, b.droppableSize]).toEqual([1, 0]);
  });

  it("evicts the oldest droppable record above the cap, never a critical one", () => {
    const { b, evicted } = buf(2);
    b.add(log("d1", "DEBUG"));
    b.add(log("i1"));
    b.add(log("d2", "DEBUG"));
    b.add(log("d3", "DEBUG"));
    expect(evicted.map((e) => (e.rec as { row: Record<string, unknown> }).row.id)).toEqual(["d1"]);
    expect([b.criticalSize, b.droppableSize]).toEqual([1, 2]);
  });

  it("takes every bot and critical record plus up to `max` droppable ones", () => {
    const { b } = buf();
    for (let i = 0; i < 3; i++) b.add(log(`d${i}`, "DEBUG"));
    for (let i = 0; i < 5; i++) b.add({ kind: "order", row: { id: `o${i}` } });
    b.add({ kind: "bot.update", id: "b1", set: { cashMicros: 1n } });
    b.add({ kind: "bot.update", id: "b2", set: { cashMicros: 1n } });
    expect(b.take(2).map((e) => e.key)).toEqual([
      "bot:b1",
      "bot:b2",
      "order:o0",
      "order:o1",
      "order:o2",
      "order:o3",
      "order:o4",
      expect.stringMatching(/^#/),
      expect.stringMatching(/^#/),
    ]);
    expect(b.take(2)).toHaveLength(1);
    expect(b.size).toBe(0);
  });

  it("a command's bot row never commits ahead of its ledger / command_log rows behind a backlog", () => {
    const { b } = buf();
    for (let i = 0; i < 10; i++) b.add(log(`i${i}`));
    b.add({ kind: "commandLog", row: { id: "cmd1" } }, "cmd1");
    b.add({ kind: "ledger", row: { id: "l1" } }, "cmd1");
    b.add({ kind: "bot.update", id: "b1", set: { cashMicros: 100n } }, "cmd1");
    const batch = b.take(2).map((e) => e.key);
    expect(batch).toEqual(expect.arrayContaining(["bot:b1", "commandLog:cmd1"]));
    expect(batch).toHaveLength(13);
    expect(b.size).toBe(0);
  });

  it("reports a group joining an entry once", () => {
    const { b } = buf();
    expect(b.add({ kind: "bot.update", id: "b1", set: {} }, "g")).toBe(true);
    expect(b.add({ kind: "bot.update", id: "b1", set: {} }, "g")).toBe(false);
    expect(b.add({ kind: "bot.update", id: "b1", set: {} }, "h")).toBe(true);
    expect(b.add({ kind: "bot.update", id: "b1", set: {} })).toBe(false);
    expect(b.take(1)[0]?.groups).toEqual(["g", "h"]);
  });
});

describe("GroupTracker", () => {
  it("settles a group when all its entries left: committed / deadletter; remembers the outcome", async () => {
    const t = new GroupTracker();
    t.join("a");
    t.join("a");
    const p = t.wait("a", 1_000);
    t.leave("a", false);
    t.leave("a", false);
    await expect(p).resolves.toBe("committed");
    t.join("b");
    t.join("b");
    t.leave("b", true);
    t.leave("b", false);
    await expect(t.wait("b", 10)).resolves.toBe("deadletter");
    await expect(t.wait("unknown", 10)).resolves.toBe("committed");
    expect(t.activeCount).toBe(0);
  });

  it("times out without settling the group", async () => {
    vi.useFakeTimers();
    try {
      const t = new GroupTracker();
      t.join("a");
      const p = t.wait("a", 2_000);
      vi.advanceTimersByTime(2_000);
      await expect(p).resolves.toBe("timeout");
      const again = t.wait("a", 2_000);
      t.leave("a", false);
      await expect(again).resolves.toBe("committed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets the oldest settled outcome beyond its cap", async () => {
    const t = new GroupTracker(1);
    for (const g of ["x", "y"]) {
      t.join(g);
      t.leave(g, true);
    }
    await expect(t.wait("x", 10)).resolves.toBe("committed");
    await expect(t.wait("y", 10)).resolves.toBe("deadletter");
  });
});
