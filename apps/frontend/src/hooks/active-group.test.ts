import type { BotGroup } from "@astra/shared";
import { afterEach, describe, expect, it } from "vitest";
import { qk } from "@/lib/query";
import { useUiStore } from "@/stores/ui";
import { resolveActiveGroup, samePeriodView } from "./queries";

/* Shared group view: the stored choice is kept, the effective one falls back to all bots. */

const g = (id: string, name: string, botIds: string[] = []): BotGroup => ({
  id,
  name,
  botIds,
  createdAt: "2026-10-09T00:00:00.000Z",
});
const groups = [g("core", "Core", ["a"]), g("exp", "Experiments", ["b"])];

describe("active group", () => {
  afterEach(() => useUiStore.getState().setGroup("all"));

  it("defaults to all bots", () => {
    expect(useUiStore.getState().group).toBe("all");
    expect(resolveActiveGroup("all", groups)).toMatchObject({ group: "all", loaded: true });
  });

  it("resolves a group, its members and the current group", () => {
    const v = resolveActiveGroup("core", groups);
    expect(v.group).toBe("core");
    expect(v.current?.name).toBe("Core");
    expect(v.byBot.get("a")?.id).toBe("core");
    expect(v.byBot.has("c")).toBe(false);
    expect(resolveActiveGroup("none", groups)).toMatchObject({ group: "none", current: undefined });
  });

  it("falls back to all bots for a deleted group", () => {
    expect(resolveActiveGroup("gone", groups)).toMatchObject({
      group: "all",
      current: undefined,
      loaded: true,
      pending: false,
    });
  });

  it("a remembered group is pending while groups load — not all bots", () => {
    const loading = resolveActiveGroup("core", undefined);
    expect(loading).toMatchObject({ group: "core", groups: [], loaded: false, pending: true });
    expect(loading.byBot.size).toBe(0);
    expect(resolveActiveGroup("none", undefined)).toMatchObject({ group: "none", pending: true });
    // All bots needs no groups: never pending.
    expect(resolveActiveGroup("all", undefined)).toMatchObject({ group: "all", pending: false });
    // Loaded: resolved, deleted or not.
    expect(resolveActiveGroup("core", groups).pending).toBe(false);
    expect(resolveActiveGroup("gone", groups).pending).toBe(false);
  });

  it("a failed load falls back to all bots", () => {
    expect(resolveActiveGroup("core", undefined, true)).toMatchObject({ group: "all", loaded: false, pending: false });
    expect(resolveActiveGroup("none", undefined, true)).toMatchObject({ group: "all", pending: false });
  });

  it("never rewrites the stored choice", () => {
    useUiStore.getState().setGroup("gone");
    resolveActiveGroup(useUiStore.getState().group, groups);
    expect(useUiStore.getState().group).toBe("gone");
  });
});

describe("overview equity placeholder", () => {
  it("keeps the previous points only across a period change", () => {
    const prev = qk.overviewEquity("7d", "live", "core");
    expect(samePeriodView(prev, "live", "core")).toBe(true);
    expect(samePeriodView(prev, "live", "all")).toBe(false);
    expect(samePeriodView(prev, "paper", "core")).toBe(false);
    expect(samePeriodView(qk.overviewEquity("7d", "live"), "live", "all")).toBe(true);
  });
});
