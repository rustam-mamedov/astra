import { ONE } from "@astra/shared";
import { afterEach, describe, expect, it } from "vitest";
import { COND, Kit, lv, UP } from "../sim/exchange/test-kit.js";
import { CommitQueue } from "./commit-queue.js";
import { RowSerializer, type Rows } from "./store.js";

function setup(o: { slow?: boolean; fail?: boolean; maxBatch?: number } = {}) {
  const kit = new Kit({ cash: 100n * ONE });
  const serializer = new RowSerializer({
    accountOf: () => null,
    marketOf: (id) => kit.core.marketById(id),
    now: () => kit.clock,
  });
  const writes: { rows: Rows; from: number; to: number }[] = [];
  const fatal: unknown[] = [];
  let gate: (() => void) | null = null;
  const queue = new CommitQueue({
    wallets: kit.wallets,
    serializer,
    maxBatch: o.maxBatch,
    write: async (rows, seqs) => {
      if (o.slow) await new Promise<void>((r) => (gate = r));
      if (o.fail) throw new Error("disk full");
      writes.push({ rows, ...seqs });
    },
    onFatal: (err) => fatal.push(err),
  });
  kit.wallets.observer = queue;
  const open = () => {
    const g = gate;
    gate = null;
    g?.();
  };
  /** Lets every queued write through. */
  const settle = async () => {
    for (let i = 0; i < 20 && queue.depth > 0; i++) {
      open();
      await tick();
      await tick();
    }
    writes.length = 0;
  };
  return { kit, queue, writes, fatal, open, settle };
}

const tick = () => new Promise((r) => setImmediate(r));
let kits: Kit[] = [];
afterEach(async () => {
  for (const k of kits) await k.close();
  kits = [];
});

describe("paper commit queue", () => {
  it("writes change-sets in order and merges what queued behind a write into one batch", async () => {
    const s = setup({ slow: true });
    kits.push(s.kit);
    const k = s.kit.key(); // seq 1: the wallet
    await s.settle();
    s.kit.wallets.deposit(k.wallet, 1n); // seq 2
    await tick();
    expect(s.queue.depth).toBe(1); // in flight
    s.kit.wallets.deposit(k.wallet, 2n); // seq 3
    s.kit.wallets.deposit(k.wallet, 3n); // seq 4
    const drained = s.queue.drain();
    s.open();
    await tick();
    await tick();
    s.open();
    await drained;
    expect(s.writes.map((w) => [w.from, w.to])).toEqual([
      [2, 2],
      [3, 4],
    ]);
    // The merged batch carries the latest wallet row and both ledger rows, in order.
    const second = s.writes[1]!.rows;
    expect(second.ledger.map((l) => l.amount)).toEqual(["2", "3"]);
    expect([...second.wallets.values()][0]!.cash).toBe(String(s.kit.wallets.peek(k.wallet)!.cash));
    expect(s.queue.writtenSeq).toBe(4);
  });

  it("respects maxBatch", async () => {
    const s = setup({ slow: true, maxBatch: 2 });
    kits.push(s.kit);
    const k = s.kit.key();
    await s.settle();
    s.kit.wallets.deposit(k.wallet, 1n);
    await tick();
    for (let i = 0; i < 5; i++) s.kit.wallets.deposit(k.wallet, 1n);
    const drained = s.queue.drain();
    for (let i = 0; i < 6 && s.queue.depth > 0; i++) {
      s.open();
      await tick();
      await tick();
    }
    await drained;
    expect(s.writes.map((w) => [w.from, w.to])).toEqual([
      [2, 2],
      [3, 4],
      [5, 6],
      [7, 7],
    ]);
  });

  it("holds user events until their change-set is written; CONFIRMED goes at once", async () => {
    const s = setup({ slow: true });
    kits.push(s.kit);
    const k = s.kit.key();
    const out: string[] = [];
    s.kit.wallets.op("x", () => {
      s.kit.wallets.deposit(k.wallet, 1n);
      s.queue.gate({ event_type: "order" }, () => out.push("order"));
      s.queue.gate({ event_type: "trade", status: "CONFIRMED" }, () => out.push("confirmed"));
      s.queue.gate({ event_type: "trade", status: "MATCHED" }, () => out.push("matched"));
    });
    expect(out).toEqual(["confirmed"]);
    // An event outside an operation waits for the last queued change-set.
    s.queue.gate({ event_type: "order" }, () => out.push("later"));
    await tick();
    expect(out).toEqual(["confirmed"]);
    s.open();
    await s.queue.drain();
    expect(out).toEqual(["confirmed", "order", "matched", "later"]);
    // Nothing queued: delivered at once.
    s.queue.gate({ event_type: "order" }, () => out.push("idle"));
    expect(out.at(-1)).toBe("idle");
  });

  it("an operation that changed nothing attaches its events to the previous change-set", async () => {
    const s = setup({ slow: true });
    kits.push(s.kit);
    const k = s.kit.key();
    const out: string[] = [];
    s.kit.wallets.deposit(k.wallet, 1n);
    s.kit.wallets.op("noop", () => s.queue.gate({ event_type: "order" }, () => out.push("e")));
    await tick();
    expect(out).toEqual([]);
    s.open();
    await s.queue.drain();
    expect(out).toEqual(["e"]);
  });

  it("a failed write is fatal: waiters reject, nothing more is written", async () => {
    const s = setup({ fail: true });
    kits.push(s.kit);
    const k = s.kit.key();
    s.kit.wallets.deposit(k.wallet, 1n);
    await expect(s.queue.drain()).rejects.toThrow("disk full");
    expect(s.fatal).toHaveLength(1);
    s.kit.wallets.deposit(k.wallet, 1n);
    await expect(s.queue.drain()).rejects.toThrow("disk full");
    expect(s.writes).toEqual([]);
  });

  it("serializes orders, positions and their market with the fill", async () => {
    const s = setup();
    kits.push(s.kit);
    const k = s.kit.key();
    s.kit.md.setBook(COND, UP, [], [lv("0.5", "100")]);
    await s.kit.buy(k, UP, "10", "0.6");
    await s.queue.drain();
    const all = s.writes.map((w) => w.rows);
    expect(all.some((r) => r.orders.size === 1)).toBe(true);
    expect(all.some((r) => r.trades.size === 1)).toBe(true);
    expect(all.some((r) => r.positions.size === 1)).toBe(true);
    // The market row goes with the first write that references it, once.
    expect(all.reduce((n, r) => n + r.markets.size, 0)).toBe(1);
  });
});
