import type * as NodeFs from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  findEntry,
  JOURNAL_VERSION,
  journalLine,
  JournalJanitor,
  JournalWriter,
  paperJournalRoot,
  parseJournalLine,
  readJournal,
  readTail,
  workerDir,
  type JournalEntry,
} from "./journal.js";

/** Segment writer, rotation, tail / lookup readers, janitor. */

/** The kernel's side of `writeSync`: bytes accepted per call, then the error of a full disk. */
const disk = vi.hoisted(() => ({ maxBytes: Infinity, failAfterCalls: Infinity, calls: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFs>();
  const writeSync = (fd: number, data: string | Uint8Array, offset = 0): number => {
    if (++disk.calls > disk.failAfterCalls) throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
    const bytes = typeof data === "string" ? Buffer.from(data) : data;
    return fs.writeSync(fd, bytes, offset, Math.min(bytes.length - offset, disk.maxBytes));
  };
  return { ...fs, writeSync, default: { ...fs, writeSync } };
});

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "astra-journal-"));
});
afterEach(async () => {
  Object.assign(disk, { maxBytes: Infinity, failAfterCalls: Infinity, calls: 0 });
  await rm(root, { recursive: true, force: true });
});

let n = 0;
const entry = (over: Partial<JournalEntry> = {}): JournalEntry => {
  n++;
  return {
    v: JOURNAL_VERSION,
    clientOrderId: `co-${n}`,
    botId: "bot-1",
    accountId: "acc-1",
    orderHash: `0x${n.toString(16).padStart(64, "0")}`,
    intentTs: 1_700_000_000_000 + n,
    signedTs: 1_700_000_000_001 + n,
    body: { deferExec: false, order: { salt: n, makerAmount: "5000000", takerAmount: "10000000" }, orderType: "GTC" },
    ...over,
  };
};

const segments = async (dir: string) => (await readdir(dir)).filter((f) => f.endsWith(".ndjson")).sort();

describe("JournalWriter", () => {
  it("appends a batch with one write, lines parse back", async () => {
    const w = new JournalWriter({ dir: workerDir(root, 0) });
    const batch = [entry(), entry(), entry()];
    w.append(batch);
    const text = await readFile(w.activePath!, "utf8");
    expect(text.split("\n")).toHaveLength(4);
    expect(text.split("\n").slice(0, 3).map(parseJournalLine)).toEqual(batch);
    expect(w.find(batch[1]!.clientOrderId)).toEqual(batch[1]);
    w.close();
  });

  it("a short write is completed: no torn line for an order that is about to be sent", async () => {
    const w = new JournalWriter({ dir: workerDir(root, 0) });
    disk.maxBytes = 100;
    const batch = [entry(), entry()];
    w.append(batch);
    expect(await readTail(workerDir(root, 0))).toEqual(batch);
    w.close();
  });

  it("a write that fails half-way throws, and the torn line never swallows the next entry", async () => {
    const closed: [string, Set<string>][] = [];
    const w = new JournalWriter({ dir: workerDir(root, 0), onRotate: (p, h) => closed.push([p, h]) });
    const [first, torn, next] = [entry(), entry(), entry()];
    w.append([first]);
    Object.assign(disk, { maxBytes: 100, failAfterCalls: disk.calls + 1 });
    expect(() => w.append([torn])).toThrow("ENOSPC");
    expect(w.find(torn.clientOrderId)).toBeUndefined();
    Object.assign(disk, { maxBytes: Infinity, failAfterCalls: Infinity });
    w.append([next]);
    expect(await readTail(workerDir(root, 0))).toEqual([first, next]);
    // The janitor waits only for the orders that were really journaled in the abandoned segment.
    expect(closed.map(([, h]) => [...h])).toEqual([[first.orderHash]]);
    w.close();
  });

  it("is bigint-safe", () => {
    const e = entry({ body: { amount: 123n } as unknown as Record<string, unknown> });
    expect(parseJournalLine(journalLine(e))!.body).toEqual({ amount: "123" });
  });

  it("rotates at the line limit without splitting a batch and reports closed segments with their hashes", async () => {
    const closed: [string, Set<string>][] = [];
    const w = new JournalWriter({ dir: workerDir(root, 0), rotateLines: 4, onRotate: (p, h) => closed.push([p, h]) });
    const a = [entry(), entry(), entry()];
    const b = [entry(), entry()];
    w.append(a);
    w.append(b); // 3 + 2 > 4 → new segment first
    expect(await segments(workerDir(root, 0))).toHaveLength(2);
    expect(closed).toHaveLength(1);
    expect([...closed[0]![1]]).toEqual(a.map((e) => e.orderHash));
    w.close();
    expect(closed).toHaveLength(2);
  });

  it("rotates by age (on append and on the idle tick)", async () => {
    let now = 1_000;
    const w = new JournalWriter({ dir: workerDir(root, 0), rotateAgeMs: 600_000, now: () => now });
    w.append([entry()]);
    now += 600_000;
    w.append([entry()]);
    expect(await segments(workerDir(root, 0))).toHaveLength(2);
    now += 600_000;
    w.tick();
    expect(w.activePath).toBeNull();
    w.tick(); // idle: nothing to close, no empty segment is created
    expect(await segments(workerDir(root, 0))).toHaveLength(2);
  });

  it("continues the segment sequence of a previous run", async () => {
    const w1 = new JournalWriter({ dir: workerDir(root, 0) });
    w1.append([entry()]);
    const first = w1.activePath!;
    w1.close();
    const w2 = new JournalWriter({ dir: workerDir(root, 0) });
    w2.append([entry()]);
    expect(w2.activePath! > first).toBe(true);
    w2.close();
  });
});

describe("readers", () => {
  it("readTail skips a torn last line and returns the last segments only", async () => {
    const w = new JournalWriter({ dir: workerDir(root, 1), rotateLines: 1 });
    const es = [entry(), entry(), entry()];
    for (const e of es) w.append([e]);
    await appendFile(w.activePath!, '{"v":1,"clientOrderId":"torn');
    expect((await readTail(workerDir(root, 1), 2)).map((e) => e.clientOrderId)).toEqual([
      es[1]!.clientOrderId,
      es[2]!.clientOrderId,
    ]);
    expect(await readTail(workerDir(root, 7))).toEqual([]);
  });

  it("findEntry searches every worker dir; readJournal yields everything", async () => {
    const w0 = new JournalWriter({ dir: workerDir(root, 0) });
    const w1 = new JournalWriter({ dir: workerDir(root, 1) });
    const a = entry();
    const b = entry();
    w0.append([a]);
    w1.append([b]);
    expect(await findEntry(root, b.clientOrderId)).toEqual(b);
    expect(await findEntry(root, "nope")).toBeNull();
    const all: string[] = [];
    for await (const e of readJournal(root)) all.push(e.clientOrderId);
    expect(all.sort()).toEqual([a.clientOrderId, b.clientOrderId].sort());
  });

  it("readJournal also yields the paper workers' entries (<root>/paper/worker-<n>)", async () => {
    const live = new JournalWriter({ dir: workerDir(root, 0) });
    const paper = new JournalWriter({ dir: workerDir(paperJournalRoot(root), 0) });
    const a = entry();
    const b = entry();
    live.append([a]);
    paper.append([b]);
    const all: string[] = [];
    for await (const e of readJournal(root)) all.push(e.clientOrderId);
    expect(all).toEqual([a.clientOrderId, b.clientOrderId]);
    const onlyPaper: string[] = [];
    for await (const e of readJournal(paperJournalRoot(root))) onlyPaper.push(e.clientOrderId);
    expect(onlyPaper).toEqual([b.clientOrderId]);
  });
});

describe("JournalJanitor", () => {
  it("deletes a closed segment only when every hash is acknowledged, never the active one", async () => {
    const acked = new Set<string>();
    const asked: string[][] = [];
    const w = new JournalWriter({ dir: workerDir(root, 0), rotateLines: 2 });
    const j = new JournalJanitor({
      root,
      index: 0,
      workers: 1,
      writer: w,
      check: async (hashes) => {
        asked.push(hashes);
        return new Set(hashes.filter((h) => acked.has(h)));
      },
    });
    const a = [entry(), entry()];
    const b = [entry()];
    w.append(a);
    w.append(b); // rotation: segment A closed, B active
    acked.add(a[0]!.orderHash);
    expect(await j.run()).toBe(0);
    expect(await segments(workerDir(root, 0))).toHaveLength(2);
    acked.add(a[1]!.orderHash);
    acked.add(b[0]!.orderHash);
    expect(await j.run()).toBe(1);
    // Only the hashes still pending were asked again.
    expect(asked.at(-1)).toEqual([a[1]!.orderHash]);
    expect(await segments(workerDir(root, 0))).toEqual([w.activePath!.split("/").at(-1)]);
    w.close();
    expect(await j.run()).toBe(1);
    expect(await segments(workerDir(root, 0))).toEqual([]);
  });

  it("sweeps segments of a previous run and orphan dirs of a larger pool", async () => {
    for (const i of [0, 2, 3]) {
      const w = new JournalWriter({ dir: workerDir(root, i) });
      w.append([entry()]);
      w.close();
    }
    // A segment with a torn line only (crash in the middle of the first write).
    await mkdir(workerDir(root, 4), { recursive: true });
    await writeFile(join(workerDir(root, 4), "0000000001-1.ndjson"), '{"v":1,"cli');
    const mk = (index: number) => new JournalJanitor({ root, index, workers: 2, check: async (h) => new Set(h) });
    expect(await mk(0).run()).toBe(3); // worker-0, orphans worker-2 and worker-4
    expect(await segments(workerDir(root, 3))).toHaveLength(1);
    expect(await mk(1).run()).toBe(1); // orphan worker-3
  });

  it("reports ack-check failures and keeps the segment", async () => {
    const w = new JournalWriter({ dir: workerDir(root, 0) });
    w.append([entry()]);
    w.close();
    const errors: unknown[] = [];
    const j = new JournalJanitor({
      root,
      index: 0,
      workers: 1,
      check: () => Promise.reject(new Error("db down")),
      onError: (e) => errors.push(e),
    });
    expect(await j.run()).toBe(0);
    expect(errors).toHaveLength(1);
    expect(await segments(workerDir(root, 0))).toHaveLength(1);
  });
});
