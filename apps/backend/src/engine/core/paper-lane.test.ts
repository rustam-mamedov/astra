import { describe, expect, it } from "vitest";
import { PAPER_SLICE_NS, PaperLane } from "./paper-lane.js";

const tick = () => new Promise<void>((r) => setImmediate(r));

function lane(step = 0n) {
  const clock = { ns: 0n };
  const errors: unknown[] = [];
  const waits: bigint[] = [];
  const l = new PaperLane({
    // Every read of the clock advances it by `step` (a task "takes" one step).
    mono: () => (clock.ns += step),
    onError: (err) => void errors.push(err),
    onSlice: (ns) => void waits.push(ns),
  });
  return { l, clock, errors, waits };
}

describe("PaperLane", () => {
  it("runs deferred tasks later, in order; `run` inside a slice runs at once", async () => {
    const { l } = lane();
    const seen: string[] = [];
    l.defer(() => {
      seen.push("a");
      l.run(() => seen.push("a.inner"));
      l.defer(() => seen.push("a.deferred"));
    });
    l.run(() => seen.push("b"));
    expect(seen).toEqual([]);
    expect(l.size).toBe(2);
    await tick();
    await tick();
    expect(seen).toEqual(["a", "a.inner", "b", "a.deferred"]);
    expect(l.size).toBe(0);
    expect(l.running).toBe(false);
  });

  it("yields to the event loop after a slice: work queued meanwhile runs between two slices", async () => {
    const { l } = lane(PAPER_SLICE_NS);
    const seen: string[] = [];
    l.defer(() => {
      seen.push("p1");
      // Stands for a live event that arrives while the slice runs.
      setImmediate(() => seen.push("live"));
    });
    l.defer(() => seen.push("p2"));
    l.defer(() => seen.push("p3"));
    for (let i = 0; i < 5; i++) await tick();
    expect(seen).toEqual(["p1", "live", "p2", "p3"]);
  });

  it("a throwing task is reported and the next one runs", async () => {
    const { l, errors } = lane();
    const seen: string[] = [];
    l.defer(() => {
      throw new Error("boom");
    });
    l.defer(() => seen.push("next"));
    await tick();
    expect(errors.map((e) => (e as Error).message)).toEqual(["boom"]);
    expect(seen).toEqual(["next"]);
  });

  it("reports the wait of the first task of every slice", async () => {
    const { l, clock, waits } = lane();
    clock.ns = 1_000n;
    l.defer(() => {});
    clock.ns = 5_000n;
    await tick();
    expect(waits).toEqual([4_000n]);
  });

  it("flush runs everything now (shutdown)", () => {
    const { l } = lane(PAPER_SLICE_NS);
    const seen: number[] = [];
    for (let i = 0; i < 3; i++) l.defer(() => seen.push(i));
    l.flush();
    expect(seen).toEqual([0, 1, 2]);
    expect(l.size).toBe(0);
  });
});
