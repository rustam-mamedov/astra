import { describe, expect, it } from "vitest";
import {
  effectiveGroup,
  GroupNameSchema,
  GroupParamSchema,
  groupByBot,
  groupParam,
  inGroup,
  sortGroups,
  type BotGroup,
} from "./groups.js";

const g = (id: string, name: string, botIds: string[] = []): BotGroup => ({
  id,
  name,
  botIds,
  createdAt: "2026-10-09T00:00:00.000Z",
});
const CORE = "0190a0a0-0000-7000-8000-000000000001";
const EXP = "0190a0a0-0000-7000-8000-000000000002";
const groups = [g(CORE, "Core", ["a", "b"]), g(EXP, "Experiments", ["c"])];

describe("bot groups", () => {
  it("names are trimmed, 1–32 characters", () => {
    expect(GroupNameSchema.parse("  Core ")).toBe("Core");
    expect(GroupNameSchema.safeParse("   ").success).toBe(false);
    expect(GroupNameSchema.safeParse("x".repeat(32)).success).toBe(true);
    expect(GroupNameSchema.safeParse("x".repeat(33)).success).toBe(false);
  });

  it("the server param is `none` or a uuid; `all` is no param", () => {
    expect(GroupParamSchema.safeParse("none").success).toBe(true);
    expect(GroupParamSchema.safeParse(CORE).success).toBe(true);
    expect(GroupParamSchema.safeParse("all").success).toBe(false);
    expect(GroupParamSchema.safeParse("Core").success).toBe(false);
    expect(groupParam("all")).toBeUndefined();
    expect(groupParam("none")).toBe("none");
    expect(groupParam(CORE)).toBe(CORE);
  });

  it("filters bots by group, no group or all", () => {
    const byBot = groupByBot(groups);
    const shown = (filter: string) => ["a", "b", "c", "d"].filter((id) => inGroup(id, filter, byBot));
    expect(shown("all")).toEqual(["a", "b", "c", "d"]);
    expect(shown(CORE)).toEqual(["a", "b"]);
    expect(shown("none")).toEqual(["d"]);
    expect(shown("0190a0a0-0000-7000-8000-00000000dead")).toEqual([]);
  });

  it("a deleted group or unloaded groups fall back to all", () => {
    expect(effectiveGroup(CORE, groups)).toBe(CORE);
    expect(effectiveGroup("none", groups)).toBe("none");
    expect(effectiveGroup("0190a0a0-0000-7000-8000-00000000dead", groups)).toBe("all");
    expect(effectiveGroup(CORE, undefined)).toBe("all");
    expect(effectiveGroup("none", undefined)).toBe("all");
    expect(effectiveGroup("none", [])).toBe("none");
  });

  it("sorts names naturally, ignoring case", () => {
    const names = sortGroups([g("1", "exp 10"), g("2", "Exp 2"), g("3", "alpha"), g("4", "Beta")]).map((x) => x.name);
    expect(names).toEqual(["alpha", "Beta", "Exp 2", "exp 10"]);
  });
});
