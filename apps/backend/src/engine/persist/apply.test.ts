import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyError, errorInfo, KIND_ORDER, prepare } from "./apply.js";
import { appendDeadletter, haltOf, loadPendingHalts, updatePendingHalts } from "./deadletter.js";
import { appendLines } from "./files.js";
import { decodeJson, encodeJson } from "./json.js";

const BOT = "01a0da6e-619a-7537-abe2-54e081f95c02";

describe("prepare (record validation, table order)", () => {
  it("sorts records into the FK-safe order and normalizes timestamps / int8", () => {
    const { ok, bad } = prepare([
      {
        kind: "log",
        row: {
          id: "l",
          botId: BOT,
          ts: 1_700_000_000_000,
          level: "INFO",
          category: "SYSTEM",
          message: "m",
          context: { p: 5n, a: [1n, "x"] },
        },
      },
      {
        kind: "order",
        row: { id: "o", clientSeq: 7, priceMicros: 500_000n, createdAt: "2026-01-01T00:00:00Z" },
      },
      {
        kind: "bot.update",
        id: BOT,
        set: { cashMicros: 1n, runtimeMs: 5, updatedAt: new Date(0), statusReason: undefined },
      },
      { kind: "market", row: { id: "m" } },
    ]);
    expect(bad).toEqual([]);
    expect(ok.map((p) => p.kind)).toEqual(["market", "bot.update", "order", "log"]);
    expect(ok[1]?.row).toEqual({ cashMicros: 1n, runtimeMs: 5n, updatedAt: new Date(0) });
    expect(ok[2]?.row).toEqual({
      id: "o",
      clientSeq: 7n,
      priceMicros: 500_000n,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    expect(ok[3]?.row.ts).toEqual(new Date(1_700_000_000_000));
    // jsonb cannot hold bigint: micros become decimal strings.
    expect(ok[3]?.row.context).toEqual({ p: "5", a: ["1", "x"] });
    expect(KIND_ORDER.indexOf("bot.insert")).toBeLessThan(KIND_ORDER.indexOf("order"));
  });

  it("refuses unknown columns, money as number, bad timestamps and missing keys", () => {
    const { ok, bad } = prepare([
      { kind: "order", row: { id: "o", nope: 1 } },
      { kind: "order", row: { id: "o", priceMicros: 500_000 } },
      { kind: "trade", row: { id: "t", ts: "not a date" } },
      { kind: "equity", row: { equityMicros: 1n } },
      { kind: "bot.update", id: "", set: {} },
      { kind: "series", row: { id: "s" } },
    ]);
    expect(ok.map((p) => p.index)).toEqual([5]);
    expect(bad.map((b) => [b.index, b.error.code, b.error.message])).toEqual([
      [0, "RECORD", 'order: unknown column "nope"'],
      [1, "RECORD", "order.priceMicros: expected bigint"],
      [2, "RECORD", "trade.ts: invalid timestamp"],
      [3, "RECORD", "equity: botId is required"],
      [4, "RECORD", "bot.update: id is required"],
    ]);
  });
});

describe("classifyError", () => {
  const pg = (code: string, message = "x") => Object.assign(new Error(message), { code });
  const wrapped = (cause: unknown) => Object.assign(new Error("Failed query: insert …"), { cause });

  it("retries connection loss, serialization failures, deadlocks and timeouts", () => {
    for (const code of ["40001", "40P01", "57014", "57P01", "08006", "53300", "ECONNREFUSED", "CONNECTION_CLOSED"]) {
      expect(classifyError(wrapped(pg(code))), code).toBe("transient");
    }
  });

  it("treats constraint / type errors and refused records as deterministic", () => {
    for (const code of ["23505", "23503", "23514", "22P02", "42703", "RECORD"])
      expect(classifyError(wrapped(pg(code))), code).toBe("deterministic");
    expect(classifyError(new TypeError("boom"))).toBe("deterministic");
  });

  it("recognizes a row outside every partition", () => {
    expect(classifyError(wrapped(pg("23514", 'no partition of relation "bot_logs" found for row')))).toBe("partition");
  });

  it("extracts the driver error for the dead-letter file", () => {
    const e = Object.assign(new Error("violates check"), {
      code: "23514",
      constraint_name: "orders_status_ck",
      detail: "Failing row",
    });
    expect(errorInfo(wrapped(e))).toEqual({
      code: "23514",
      message: "violates check",
      constraint: "orders_status_ck",
      detail: "Failing row",
    });
  });
});

describe("dead-letter and pending halts files", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("round-trips bigint and Date through the lossless JSON", () => {
    const v = {
      a: 1n << 70n,
      d: new Date(1_700_000_000_000),
      s: "x",
      n: [1, { b: -5n }],
      nil: null,
    };
    expect(decodeJson(encodeJson(v))).toEqual(v);
  });

  it("appends dead-letter lines", () => {
    dir = mkdtempSync(join(tmpdir(), "astra-dl-"));
    const line = {
      ts: "t",
      batch: 1,
      kind: "order" as const,
      groups: null,
      error: { code: "23514", message: "m" },
      record: { kind: "order" as const, row: { id: "o", priceMicros: 1n } },
    };
    appendDeadletter(dir, [line]);
    appendDeadletter(dir, [line]);
    const lines = readFileSync(join(dir, "deadletter.ndjson"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(decodeJson(lines[0] as string)).toEqual(line);
  });

  it("a line torn by a failed write does not swallow the next one", () => {
    dir = mkdtempSync(join(tmpdir(), "astra-dl-"));
    const path = join(dir, "x.ndjson");
    writeFileSync(path, '{"whole":1}\n{"tor');
    appendLines(path, ['{"next":1}', '{"last":1}']);
    expect(readFileSync(path, "utf8")).toBe('{"whole":1}\n{"tor\n{"next":1}\n{"last":1}\n');
  });

  it("marks only risk-reducing bot statuses as pending halts; loads, merges and clears them", async () => {
    dir = mkdtempSync(join(tmpdir(), "astra-halts-"));
    expect(haltOf({ kind: "bot.update", id: BOT, set: { status: "running" } }, "e")).toBeNull();
    expect(haltOf({ kind: "order", row: { status: "cancelled" } }, "e")).toBeNull();
    const h = haltOf(
      { kind: "bot.update", id: BOT, set: { status: "stopped", statusReason: "stop_loss" } },
      "23514: x",
      5,
    );
    expect(h).toEqual({
      botId: BOT,
      status: "stopped",
      statusReason: "stop_loss",
      errorMessage: null,
      ts: 5,
      error: "23514: x",
    });

    expect(await loadPendingHalts(dir)).toEqual(new Map());
    await updatePendingHalts(dir, [h!, { ...h!, botId: "other", status: "error" }]);
    expect([...(await loadPendingHalts(dir)).keys()]).toEqual([BOT, "other"]);
    await updatePendingHalts(dir, [], [{ botId: "other", ts: 5 }]);
    expect(await loadPendingHalts(dir)).toEqual(new Map([[BOT, h]]));
    expect(JSON.parse(readFileSync(join(dir, "pending_halts.json"), "utf8"))).toMatchObject({
      v: 1,
    });
  });
});
