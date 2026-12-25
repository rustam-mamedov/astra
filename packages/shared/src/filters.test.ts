import { describe, expect, it } from "vitest";
import { logMatchesSearch, tradeMatchesKind } from "./api.js";

describe("tradeMatchesKind", () => {
  it("splits fills from resolutions and redeems", () => {
    expect(tradeMatchesKind({ kind: "fill" }, "fill")).toBe(true);
    expect(tradeMatchesKind({ kind: "resolution" }, "fill")).toBe(false);
    expect(tradeMatchesKind({ kind: "resolution" }, "settlement")).toBe(true);
    expect(tradeMatchesKind({ kind: "redeem" }, "settlement")).toBe(true);
    expect(tradeMatchesKind({ kind: "fill" }, "settlement")).toBe(false);
    expect(tradeMatchesKind({ kind: "redeem" }, undefined)).toBe(true);
  });
});

describe("logMatchesSearch", () => {
  const log = { message: "Order filled 0x12ab…", context: { orderId: "0x12abcdef9876", price: "0.42" } };
  it("matches the message case-insensitively", () => {
    expect(logMatchesSearch(log, "ORDER FILLED")).toBe(true);
  });
  it("matches values that live only in context", () => {
    expect(logMatchesSearch(log, "0x12abcdef9876")).toBe(true);
    expect(logMatchesSearch(log, "0.42")).toBe(true);
  });
  it("treats a blank search as match-all and misses unknown text", () => {
    expect(logMatchesSearch(log, "  ")).toBe(true);
    expect(logMatchesSearch(log, undefined)).toBe(true);
    expect(logMatchesSearch(log, "cancelled")).toBe(false);
    expect(logMatchesSearch({ message: "x" }, "y")).toBe(false);
  });
});
