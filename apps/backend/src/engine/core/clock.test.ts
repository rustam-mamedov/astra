import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Scheduler, systemClock } from "./clock.js";

const T0 = 1_790_000_000_000;

describe("Scheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs timers by due time, equal ones in the order they were set, from one `setTimeout`", () => {
    const s = new Scheduler(systemClock);
    const ran: string[] = [];
    s.at(T0 + 30, () => ran.push("c"));
    s.at(T0 + 10, () => ran.push("a1"));
    s.at(T0 + 10, () => ran.push("a2"));
    s.after(20, () => ran.push("b"));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(10);
    expect(ran).toEqual(["a1", "a2"]);
    vi.advanceTimersByTime(20);
    expect(ran).toEqual(["a1", "a2", "b", "c"]);
    expect(s.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the order with many timers set and cancelled at random", () => {
    const s = new Scheduler(systemClock);
    let seed = 5;
    const rnd = (n: number) => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) % n;
    const ran: number[] = [];
    const expected: number[] = [];
    for (let i = 0; i < 2_000; i++) {
      const due = T0 + rnd(500);
      const h = s.at(due, () => ran.push(due));
      if (rnd(3) === 0) s.cancel(h);
      else expected.push(due);
    }
    expect(s.size).toBe(expected.length);
    vi.advanceTimersByTime(500);
    expect(ran).toEqual(expected.sort((a, b) => a - b));
  });

  it("a cancelled timer never runs; cancelling twice or after the run changes nothing", () => {
    const s = new Scheduler(systemClock);
    const fn = vi.fn();
    const h = s.after(5, fn);
    const done = s.after(6, () => {});
    s.cancel(h);
    s.cancel(h);
    expect(s.size).toBe(1);
    expect(s.nextDue()).toBe(T0 + 6);
    vi.advanceTimersByTime(10);
    s.cancel(done);
    expect(fn).not.toHaveBeenCalled();
    expect(s.size).toBe(0);
    expect(s.nextDue()).toBeNull();
  });

  it("a throwing timer is reported and does not stop the others; a timer may set the next one", () => {
    const errors: unknown[] = [];
    const s = new Scheduler(systemClock, (e) => errors.push(e));
    let ticks = 0;
    const tick = () => {
      ticks++;
      s.after(10, tick);
    };
    s.after(10, () => {
      throw new Error("boom");
    });
    s.after(10, tick);
    vi.advanceTimersByTime(50);
    expect(errors).toHaveLength(1);
    expect(ticks).toBe(5);
    s.stop();
    vi.advanceTimersByTime(50);
    expect(ticks).toBe(5);
  });

  it("a timer further away than `setTimeout` can count (2^31 − 1 ms) waits for its time", () => {
    const s = new Scheduler(systemClock);
    const day = 24 * 3_600_000;
    const fn = vi.fn();
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    s.after(60 * day, fn);
    for (const [, ms] of timeouts.mock.calls) expect(ms).toBeLessThanOrEqual(2 ** 31 - 1);
    vi.advanceTimersByTime(59 * day);
    expect(fn).not.toHaveBeenCalled();
    expect(timeouts.mock.calls.length).toBeLessThan(5);
    vi.advanceTimersByTime(day);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
