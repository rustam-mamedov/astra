import { describe, expect, it } from "vitest";
import { sleep } from "./sleep.js";

describe("sleep", () => {
  it("resolves at once when the signal is already aborted", async () => {
    const c = new AbortController();
    c.abort();
    const t0 = performance.now();
    await sleep(10_000, c.signal);
    expect(performance.now() - t0).toBeLessThan(1_000);
  });

  it("resolves early on abort", async () => {
    const c = new AbortController();
    setTimeout(() => c.abort(), 10);
    const t0 = performance.now();
    await sleep(10_000, c.signal);
    expect(performance.now() - t0).toBeLessThan(1_000);
  });
});
