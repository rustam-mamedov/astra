import { ApiError } from "@astra/shared";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { zod } from "../http/zod.pipe.js";
import { ActivityQuery, MarkersQuery, OverviewEquityQuery, PeriodQuery, RoiQuery } from "./analytics.controller.js";
import { ScopeQuery } from "./catalog.controller.js";

/** Analytics, overview, leaderboard and strategies take `scope=live` (the default) or `scope=paper`, nothing else. */

const cases: [string, z.ZodType, Record<string, string>][] = [
  ["leaderboard/period-metrics", PeriodQuery, { period: "24h" }],
  ["overview/equity", OverviewEquityQuery, { period: "24h" }],
  ["overview/activity", ActivityQuery, {}],
  ["overview/markers", MarkersQuery, { period: "7d" }],
  ["leaderboard/roi-series", RoiQuery, { period: "7d", ids: "a,b" }],
  ["strategies", ScopeQuery, {}],
];

function parse(schema: z.ZodType, q: Record<string, string>): unknown {
  return zod(schema).transform(q);
}

function status(schema: z.ZodType, q: Record<string, string>): number {
  try {
    parse(schema, q);
    return 200;
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe("VALIDATION");
    return 400;
  }
}

describe("scope query param", () => {
  it.each(cases)("%s: live, paper or absent pass, other values and unknown params are a 400", (_, schema, base) => {
    expect(status(schema, base)).toBe(200);
    expect(status(schema, { ...base, scope: "live" })).toBe(200);
    expect(status(schema, { ...base, scope: "paper" })).toBe(200);
    expect(status(schema, { ...base, scope: "all" })).toBe(400);
    expect(status(schema, { ...base, scope: "PAPER" })).toBe(400);
    expect(status(schema, { ...base, scope: "" })).toBe(400);
    expect(status(schema, { ...base, mode: "paper" })).toBe(400);
  });

  it.each(cases)("%s: an absent scope reads as live", (_, schema, base) => {
    expect(parse(schema, base)).toMatchObject({ scope: "live" });
    expect(parse(schema, { ...base, scope: "paper" })).toMatchObject({ scope: "paper" });
  });
});

/** Overview equity and activity take `group` (`none` or a group id); the other aggregates don't. */
describe("group query param", () => {
  const GROUP = "0190a0a0-0000-7000-8000-000000000001";
  it.each([
    ["overview/equity", OverviewEquityQuery, { period: "24h" }],
    ["overview/activity", ActivityQuery, {}],
  ] as const)("%s: none or a uuid pass, absent is every group, other values are a 400", (_, schema, base) => {
    expect(parse(schema, base)).not.toHaveProperty("group");
    expect(parse(schema, { ...base, group: "none" })).toMatchObject({ group: "none" });
    expect(parse(schema, { ...base, group: GROUP })).toMatchObject({ group: GROUP });
    expect(status(schema, { ...base, group: "all" })).toBe(400);
    expect(status(schema, { ...base, group: "Core" })).toBe(400);
    expect(status(schema, { ...base, group: "" })).toBe(400);
  });

  it.each([
    ["leaderboard/period-metrics", PeriodQuery, { period: "24h" }],
    ["overview/markers", MarkersQuery, { period: "7d" }],
    ["leaderboard/roi-series", RoiQuery, { period: "7d", ids: "a,b" }],
  ] as const)("%s: group is an unknown param (400)", (_, schema, base) => {
    expect(status(schema, { ...base, group: "none" })).toBe(400);
  });
});
