import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LingeringInterest } from "./interest.js";
import { StalenessTracker } from "./staleness.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("StalenessTracker", () => {
  it("flags keys without updates for longer than staleMs and clears them on touch", () => {
    let now = 1_000;
    const events: [string[], boolean][] = [];
    const t = new StalenessTracker({ staleMs: 3_000, now: () => now, onChange: (k, s) => events.push([k, s]) });
    t.track("btc");
    expect(t.isStale("btc")).toBe(true);
    t.touch("btc");
    expect(t.isStale("btc")).toBe(false);
    now += 3_000;
    expect(t.check()).toEqual([]);
    now += 1;
    expect(t.check()).toEqual(["btc"]);
    expect(t.check()).toEqual([]);
    t.touch("btc");
    expect(events).toEqual([
      [["btc"], true],
      [["btc"], false],
    ]);
    expect(t.lastUpdateMs("btc")).toBe(4_001);
  });

  it("checks periodically once started", () => {
    const onChange = vi.fn();
    const t = new StalenessTracker({ staleMs: 300, onChange });
    t.touch("k");
    t.start();
    vi.advanceTimersByTime(500);
    expect(onChange).toHaveBeenCalledWith(["k"], true);
    t.stop();
  });
});

describe("LingeringInterest", () => {
  it("ref-counts keys and removes them only after the linger", () => {
    const onAdd = vi.fn();
    const onRemove = vi.fn();
    const i = new LingeringInterest<number>({ lingerMs: 60_000, onAdd, onRemove });
    expect(i.acquire("a", 1)).toBe(true);
    expect(i.acquire("a", 1)).toBe(false);
    i.release("a");
    i.release("a");
    vi.advanceTimersByTime(59_999);
    expect(onRemove).not.toHaveBeenCalled();
    // Re-acquired during the linger: nothing churns.
    i.acquire("a", 1);
    vi.advanceTimersByTime(10_000);
    expect(onRemove).not.toHaveBeenCalled();
    i.release("a");
    vi.advanceTimersByTime(60_000);
    expect(onRemove).toHaveBeenCalledWith("a", 1);
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(i.has("a")).toBe(false);
  });

  it("forget drops a key without onRemove", () => {
    const onRemove = vi.fn();
    const i = new LingeringInterest<null>({ onAdd: () => {}, onRemove });
    i.acquire("a", null);
    expect(i.forget("a")).toBe(true);
    expect(i.size).toBe(0);
    expect(onRemove).not.toHaveBeenCalled();
  });
});
