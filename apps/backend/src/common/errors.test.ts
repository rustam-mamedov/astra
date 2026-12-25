import { describe, expect, it } from "vitest";
import { ApiError, fromFrameworkError, notFound, toErrorResponse } from "./errors.js";

describe("toErrorResponse", () => {
  it("maps ApiError codes to statuses and keeps details", () => {
    expect(toErrorResponse(notFound("Bot"))).toEqual({
      status: 404,
      body: { error: { code: "NOT_FOUND", message: "Bot not found" } },
    });
    const r = toErrorResponse(new ApiError("VALIDATION", "Bad", { field: "name" }));
    expect(r).toEqual({
      status: 400,
      body: { error: { code: "VALIDATION", message: "Bad", details: { field: "name" } } },
    });
    expect(toErrorResponse(new ApiError("UNAUTHORIZED", "x")).status).toBe(401);
    expect(toErrorResponse(new ApiError("ENGINE_UNAVAILABLE", "x")).status).toBe(503);
    expect(toErrorResponse(new ApiError("ACTION_NOT_ALLOWED", "x")).status).toBe(409);
    expect(toErrorResponse(new ApiError("RATE_LIMITED", "x")).status).toBe(429);
  });

  it("hides unknown errors behind a generic INTERNAL", () => {
    const r = toErrorResponse(new Error("connection string postgres://secret"));
    expect(r).toEqual({ status: 500, body: { error: { code: "INTERNAL", message: "Internal server error" } } });
  });
});

describe("fromFrameworkError", () => {
  it.each([
    [{ statusCode: 404 }, "NOT_FOUND"],
    [{ statusCode: 413 }, "VALIDATION"],
    [{ statusCode: 415 }, "VALIDATION"],
    [{ statusCode: 429 }, "RATE_LIMITED"],
    [{ status: 401 }, "UNAUTHORIZED"],
    [{ statusCode: 400, code: "FST_ERR_CTP_INVALID_JSON_BODY" }, "VALIDATION"],
  ])("%o → %s", (err, code) => {
    expect(fromFrameworkError(err)?.code).toBe(code);
  });

  it("describes malformed JSON and ignores non-framework values", () => {
    expect(fromFrameworkError({ statusCode: 400, code: "FST_ERR_CTP_INVALID_JSON_BODY" })?.message).toBe(
      "Malformed JSON body",
    );
    expect(fromFrameworkError({ statusCode: 500 })).toBeUndefined();
    expect(fromFrameworkError("boom")).toBeUndefined();
    expect(fromFrameworkError(new Error("x"))).toBeUndefined();
  });
});
