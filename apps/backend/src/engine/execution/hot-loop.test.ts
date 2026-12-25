import { setImmediate as tick } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { HotLoop } from "./hot-loop.js";

describe("HotLoop", () => {
  it("spins for spinMs after the last touch, then goes cold", async () => {
    let t = 0;
    const h = new HotLoop(10, () => t);
    expect(h.hot).toBe(false);
    h.touch();
    expect(h.hot).toBe(true);
    t = 8;
    await tick();
    expect(h.hot).toBe(true);
    h.touch(); // extends to 18
    t = 15;
    await tick();
    expect(h.hot).toBe(true);
    t = 18;
    await tick();
    await tick();
    expect(h.hot).toBe(false);
    h.touch();
    expect(h.hot).toBe(true);
    h.stop();
    await tick();
    await tick();
    expect(h.hot).toBe(false);
    h.touch();
    expect(h.hot).toBe(false);
  });

  it("is off with spinMs = 0", () => {
    const h = new HotLoop(0);
    h.touch();
    expect(h.hot).toBe(false);
  });
});
