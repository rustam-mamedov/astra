import { describe, expect, it } from "vitest";
import { classifyVenueError, errorMessageOf, VenueError } from "./errors.js";

/** Venue messages → kind / reason. */
const CASES: [number | null, string, string, string | null][] = [
  [400, "order couldn't be fully filled. FOK orders are fully filled or killed.", "fok_killed", null],
  [
    400,
    "no orders found to match with FAK order. FAK orders are partially filled or killed if no match is found.",
    "fok_killed",
    null,
  ],
  [400, "invalid post-only order: order crosses book", "validation", "post_only_crosses"],
  [
    400,
    "order 0x5f1c3a0e9d7b2c4a6e8f0b1d3c5a7e9f1b3d5c7a9e1f3b5d7c9a1e3f5b7d9c1a crosses the book",
    "validation",
    "self_trade",
  ],
  [400, "Price (0.523) breaks minimum tick size rule: 0.01", "validation", "tick_size"],
  [400, "Size (1) lower than the minimum: 5", "validation", "min_size"],
  [400, "Duplicated", "validation", "duplicated"],
  [400, "invalid expiration", "validation", "invalid_expiration"],
  [400, "Too many orders in payload, max allowed: 1000", "validation", "too_many_orders"],
  [400, "not enough balance / allowance", "balance", null],
  [400, "'0xabc' address in closed only mode", "close_only", null],
  [503, "Trading is currently cancel-only. New orders are not accepted, but cancels are allowed.", "cancel_only", null],
  [503, "trading is disabled", "trading_disabled", null],
  [400, "the market is not yet ready to process new orders", "market_closed", "not_ready"],
  [500, "order timed out", "network", "order_timed_out"],
  [500, "there are no matching orders", "validation", "no_matching_orders"],
  [400, "Invalid Heartbeat ID", "validation", "invalid_heartbeat"],
  [401, "Unauthorized/Invalid api key", "auth", null],
  [429, "Too Many Requests", "rate_limit", null],
  [403, "", "auth", null],
  [502, "Bad Gateway", "network", null],
  [408, "Request Timeout", "network", null],
  [408, "", "network", null],
  [404, "not found", "validation", null],
  [null, "", "unknown", null],
];

describe("classifyVenueError", () => {
  it.each(CASES)("%s %s → %s", (status, message, kind, reason) => {
    const e = classifyVenueError({ status, message });
    expect(e).toBeInstanceOf(VenueError);
    expect(e.kind).toBe(kind);
    expect(e.reason).toBe(reason);
    expect(e.httpStatus).toBe(status);
  });

  it("recognises the matching-engine restart", () => {
    expect(classifyVenueError({ status: 425, message: "", retryAfterMs: 5000 })).toMatchObject({
      kind: "restart",
      retryAfterMs: 5000,
    });
    expect(classifyVenueError({ status: 503, message: "x", code: "post_only_mode" }).kind).toBe("post_only_mode");
  });
});

describe("errorMessageOf", () => {
  it("prefers structured fields", () => {
    expect(errorMessageOf({ error: "a" }, "")).toBe("a");
    expect(errorMessageOf({ errorMsg: "b" }, "")).toBe("b");
    expect(errorMessageOf({ foo: 1 }, "raw")).toBe("raw");
    expect(errorMessageOf("x".repeat(600), "")).toHaveLength(500);
  });
});
