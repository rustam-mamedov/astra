import type { ActivityItem, BotGroup, Page, SystemState } from "@astra/shared";
import { QueryClient, type InfiniteData } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { qk } from "@/lib/query";
import { applyActivityItem, applySystemEvent, invalidateChannel } from "./realtime-sync";

/* The payload-less `groups` event refetches groups and the group views; live activity lands only in the
   feeds of its bot's group. */

type Pages<T> = InfiniteData<Page<T>, string | null>;
const emptyPages = <T>(): Pages<T> => ({ pageParams: [null], pages: [{ items: [], nextCursor: null } as Page<T>] });

const g = (id: string, name: string, botIds: string[] = []): BotGroup => ({
  id,
  name,
  botIds,
  createdAt: "2026-10-09T00:00:00.000Z",
});
const CORE = "core";
const groups = [g(CORE, "Core", ["b1"]), g("exp", "Experiments", ["b2"])];

const item = (id: string, botId: string): ActivityItem => ({
  id,
  ts: "2026-10-09T00:00:00.000Z",
  botId,
  kind: "trade",
  message: "Bought 2 Yes",
});

const FEEDS = [qk.activity("live"), qk.activity("live", CORE), qk.activity("live", "none")];

function client(withGroups: boolean): QueryClient {
  const c = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  for (const key of FEEDS) c.setQueryData(key, emptyPages<ActivityItem>());
  if (withGroups) c.setQueryData(qk.groups, groups);
  return c;
}

const ids = (c: QueryClient, key: readonly unknown[]) =>
  c.getQueryData<Pages<ActivityItem>>(key)!.pages[0]!.items.map((i) => i.id);
const invalidated = (c: QueryClient, key: readonly unknown[]) => c.getQueryState(key)?.isInvalidated === true;

describe("groups event", () => {
  it("refetches the groups and every overview view", () => {
    const c = client(true);
    c.setQueryData(qk.overviewEquity("7d", "live", CORE), []);
    c.setQueryData(qk.system, { killSwitch: null } as SystemState);
    applySystemEvent(c, { type: "groups" });
    expect(invalidated(c, qk.groups)).toBe(true);
    expect(invalidated(c, qk.overviewEquity("7d", "live", CORE))).toBe(true);
    expect(invalidated(c, qk.activity("live", CORE))).toBe(true);
    expect(invalidated(c, qk.system)).toBe(false);
  });

  it("a system event still replaces the state", () => {
    const c = client(true);
    const state = { killSwitch: null, timezone: "UTC" } as SystemState;
    applySystemEvent(c, { type: "system", state });
    expect(c.getQueryData(qk.system)).toBe(state);
    expect(invalidated(c, qk.groups)).toBe(false);
  });

  it("a resync of the system channel refetches the groups too", () => {
    const c = client(true);
    c.setQueryData(qk.overviewEquity("7d", "live", CORE), []);
    c.setQueryData(qk.system, { killSwitch: null } as SystemState);
    invalidateChannel(c, "system");
    expect(invalidated(c, qk.system)).toBe(true);
    expect(invalidated(c, qk.groups)).toBe(true);
    expect(invalidated(c, qk.overviewEquity("7d", "live", CORE))).toBe(true);
    expect(invalidated(c, qk.activity("live", CORE))).toBe(true);
  });
});

describe("live activity across group feeds", () => {
  it("adds an item to all bots and to its bot's group only", () => {
    const c = client(true);
    applyActivityItem(c, item("a1", "b1"));
    applyActivityItem(c, item("a2", "b3"));
    expect(ids(c, qk.activity("live"))).toEqual(["a2", "a1"]);
    expect(ids(c, qk.activity("live", CORE))).toEqual(["a1"]);
    expect(ids(c, qk.activity("live", "none"))).toEqual(["a2"]);
  });

  it("without the groups cached, refetches the group feeds instead of guessing", () => {
    const c = client(false);
    applyActivityItem(c, item("a1", "b1"));
    expect(ids(c, qk.activity("live"))).toEqual(["a1"]);
    expect(ids(c, qk.activity("live", CORE))).toEqual([]);
    expect(invalidated(c, qk.activity("live", CORE))).toBe(true);
    expect(invalidated(c, qk.activity("live", "none"))).toBe(true);
    expect(invalidated(c, qk.activity("live"))).toBe(false);
  });
});
