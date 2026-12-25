import { describe, expect, it } from "vitest";
import { withTimeout } from "./timeout.js";

describe("withTimeout", () => {
  it("passes a result and an error through", async () => {
    await expect(withTimeout(Promise.resolve(1), 1_000)).resolves.toBe(1);
    await expect(withTimeout(Promise.reject(new Error("no")), 1_000)).rejects.toThrow("no");
  });

  it("rejects when the time is up", async () => {
    await expect(withTimeout(new Promise(() => {}), 5)).rejects.toThrow("timed out after 0.005 s");
    await expect(withTimeout(new Promise(() => {}), 5, "too slow")).rejects.toThrow("too slow");
  });
});
