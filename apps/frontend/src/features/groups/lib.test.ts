import { ApiError, GROUP_MOVE_MAX, groupByBot, GROUPS_MAX, type Bot, type BotGroup } from "@astra/shared";
import { describe, expect, it, vi } from "vitest";
import { applyBotFilters, type BotFilters } from "@/features/bots/list/filters";
import { commonGroup, effectiveSelection, headerState } from "@/features/bots/list/selection";
import {
  botGroupLabel,
  checkGroupName,
  countOf,
  groupCounts,
  groupInOtherScope,
  groupLabel,
  inGroupView,
  movedMessage,
  moveInChunks,
  outsideGroup,
  PartialMoveError,
  titleGroup,
} from "./lib";

/* Group views: labels, counts, the Bots / Leaderboard filtering and the bulk selection helpers. */

const g = (id: string, name: string, botIds: string[] = []): BotGroup => ({
  id,
  name,
  botIds,
  createdAt: "2026-10-09T00:00:00.000Z",
});
const groups = [g("core", "Core", ["a", "b"]), g("exp", "Experiments", ["c"])];
const byBot = groupByBot(groups);
const bots = ["a", "b", "c", "d"].map((id) => ({ id }));

describe("group labels", () => {
  it("names a view: all bots, no group, a group; a deleted one reads as all", () => {
    expect(groupLabel("all", groups)).toBe("All bots");
    expect(groupLabel("none", groups)).toBe("No group");
    expect(groupLabel("core", groups)).toBe("Core");
    expect(groupLabel("gone", groups)).toBe("All bots");
  });

  it("names a bot's group", () => {
    expect(botGroupLabel("c", byBot)).toBe("Experiments");
    expect(botGroupLabel("d", byBot)).toBe("No group");
  });

  it("names the group in titles only inside a group view", () => {
    expect(titleGroup("all", groups)).toBeUndefined();
    expect(titleGroup("core", groups)).toBe("Core");
    expect(titleGroup("none", groups)).toBe("No group");
  });

  it("words the move toast: a real group quoted, No group not", () => {
    expect(movedMessage(1, groups[0]!)).toBe("Moved 1 bot to “Core”");
    expect(movedMessage(3, null)).toBe("Moved 3 bots to No group");
  });
});

describe("group counts", () => {
  it("counts bots per group, no group and all", () => {
    const counts = groupCounts(bots, [...groups, g("empty", "Empty")]);
    expect(countOf("all", counts)).toBe(4);
    expect(countOf("none", counts)).toBe(1);
    expect(countOf("core", counts)).toBe(2);
    expect(countOf("empty", counts)).toBe(0);
    expect(countOf("gone", counts)).toBe(0);
  });

  it("counts only the bots passed (the list leaves archived ones out)", () => {
    expect(groupCounts([{ id: "a" }, { id: "d" }], groups)).toMatchObject({ all: 2, none: 1 });
  });
});

describe("group views on Bots and the Leaderboard", () => {
  const bot = (id: string, status: "running" | "idle") => ({ id, status, name: id, archived: false }) as Bot;
  const list = [bot("a", "running"), bot("b", "idle"), bot("c", "running"), bot("d", "running")];
  const running: BotFilters = { status: "running", strategy: "", account: "", q: "", archived: false, mode: "" };

  it("keeps the bots of the view in order", () => {
    expect(inGroupView(bots, "all", byBot).map((b) => b.id)).toEqual(["a", "b", "c", "d"]);
    expect(inGroupView(bots, "core", byBot).map((b) => b.id)).toEqual(["a", "b"]);
    expect(inGroupView(bots, "none", byBot).map((b) => b.id)).toEqual(["d"]);
    expect(inGroupView(bots, "gone", byBot)).toEqual([]);
  });

  it("applies the group before the other filters, so facets count inside it", () => {
    const shown = applyBotFilters(inGroupView(list, "core", byBot), running);
    expect(shown.map((b) => b.id)).toEqual(["a"]);
  });

  it("counts the matching rows the group hides", () => {
    const matching = applyBotFilters(list, running);
    expect(outsideGroup(matching, "core", byBot)).toBe(2);
    expect(outsideGroup(matching, "none", byBot)).toBe(2);
    expect(outsideGroup(matching, "all", byBot)).toBe(0);
  });
});

describe("bulk selection", () => {
  const visible = bots.slice(0, 3);

  it("acts on the selected rows still shown, in row order", () => {
    expect(effectiveSelection(new Set(["c", "a", "d"]), visible)).toEqual(["a", "c"]);
  });

  it("finds the group shared by every selected bot", () => {
    expect(commonGroup(["a", "b"], byBot)).toBe("core");
    expect(commonGroup(["d"], byBot)).toBe("none");
    expect(commonGroup(["a", "c"], byBot)).toBeUndefined();
    expect(commonGroup([], byBot)).toBeUndefined();
  });

  it("sets the header checkbox", () => {
    expect(headerState(0, 3)).toBe(false);
    expect(headerState(2, 3)).toBe("indeterminate");
    expect(headerState(3, 3)).toBe(true);
    expect(headerState(0, 0)).toBe(false);
  });
});

describe("group name check", () => {
  it("trims and accepts a free name", () => {
    expect(checkGroupName("  Scalpers ", groups)).toEqual({ name: "Scalpers" });
  });

  it("rejects an empty or too long name", () => {
    expect(checkGroupName("   ", groups)).toHaveProperty("error");
    expect(checkGroupName("x".repeat(33), groups)).toHaveProperty("error");
  });

  it("rejects a taken name ignoring case, except the group's own", () => {
    expect(checkGroupName("core", groups)).toEqual({ error: "A group named “core” already exists" });
    expect(checkGroupName("CORE", groups, "core")).toEqual({ name: "CORE" });
    expect(checkGroupName("core", groups, "exp")).toHaveProperty("error");
  });

  it("stops new groups at the limit, renames still work", () => {
    const full = Array.from({ length: GROUPS_MAX }, (_, i) => g(`g${i}`, `G${i}`));
    expect(checkGroupName("One more", full)).toEqual({ error: `You can have up to ${GROUPS_MAX} groups` });
    expect(checkGroupName("Renamed", full, "g0")).toEqual({ name: "Renamed" });
  });
});

describe("move in chunks", () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `b${i}`);

  it("sends up to GROUP_MOVE_MAX in one call", async () => {
    const move = vi.fn((chunk: string[]) => Promise.resolve(chunk.length));
    await expect(moveInChunks(ids(GROUP_MOVE_MAX), move)).resolves.toBe(GROUP_MOVE_MAX);
    expect(move).toHaveBeenCalledTimes(1);
  });

  it("splits a larger move into sequential chunks and returns the last response", async () => {
    const calls: string[][] = [];
    let inFlight = 0;
    const move = async (chunk: string[]) => {
      inFlight += 1;
      expect(inFlight).toBe(1); // one at a time
      calls.push(chunk);
      await Promise.resolve();
      inFlight -= 1;
      return calls.length;
    };
    const all = ids(GROUP_MOVE_MAX * 2 + 5);
    await expect(moveInChunks(all, move)).resolves.toBe(3);
    expect(calls.map((c) => c.length)).toEqual([GROUP_MOVE_MAX, GROUP_MOVE_MAX, 5]);
    expect(calls.flat()).toEqual(all);
  });

  it("a failing first chunk throws the API error as is", async () => {
    const err = new ApiError("NOT_FOUND", "Group not found");
    await expect(moveInChunks(ids(450), () => Promise.reject(err))).rejects.toBe(err);
  });

  it("a failure mid-way says how many moved and keeps the cause", async () => {
    const err = new ApiError("NOT_FOUND", "Group not found");
    let n = 0;
    const move = () => (++n === 2 ? Promise.reject(err) : Promise.resolve(n));
    const failure = await moveInChunks(ids(450), move).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PartialMoveError);
    expect((failure as PartialMoveError).message).toBe("Moved 200 of 450 bots, then: Group not found");
    expect((failure as PartialMoveError).moved).toBe(GROUP_MOVE_MAX);
    expect((failure as PartialMoveError).cause).toBe(err);
    expect(n).toBe(2); // stops at the failure
  });
});

describe("groupInOtherScope", () => {
  const mixed = [
    { id: "a", mode: "live" as const, archived: false },
    { id: "b", mode: "live" as const, archived: true },
    { id: "c", mode: "paper" as const, archived: true },
    { id: "d", mode: "paper" as const, archived: false },
  ];

  it("names the other mode when the group's bots are all of it", () => {
    expect(groupInOtherScope(mixed, "paper", "core", byBot)).toBe("live");
    expect(groupInOtherScope(mixed, "live", "none", byBot)).toBe("paper");
  });

  it("is undefined for All bots, or when the other mode has only archived bots in the group", () => {
    expect(groupInOtherScope(mixed, "paper", "all", byBot)).toBeUndefined();
    expect(groupInOtherScope(mixed, "live", "exp", byBot)).toBeUndefined();
  });
});
