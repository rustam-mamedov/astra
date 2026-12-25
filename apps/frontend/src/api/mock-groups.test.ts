import { GROUPS_MAX, type Bot, type CreateBotInput } from "@astra/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { stopEngine } from "@/mock/engine";
import { mockApi } from "./mock";

/* Mock groups API: names unique ignoring case, a limit, all-or-nothing moves, delete → no group. */

const { groups } = mockApi;
const memberOf = async (botId: string) => (await groups.list()).find((g) => g.botIds.includes(botId))?.id ?? null;

describe("mock groups", () => {
  let bots: Bot[];

  beforeAll(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    bots = (await mockApi.bots.list()).filter((b) => !b.archived);
  }, 30_000);
  afterAll(() => {
    stopEngine();
    vi.restoreAllMocks();
  });

  it("seeds Core and Experiments, sorted by name", async () => {
    const list = await groups.list();
    expect(list.map((g) => g.name)).toEqual(["Core", "Experiments"]);
    const core = list[0]!;
    expect(core.botIds.length).toBeGreaterThan(0);
    const byName = new Map(bots.map((b) => [b.id, b.name]));
    expect(core.botIds.map((id) => byName.get(id))).toContain("btc-momo-fast");
  });

  it("creates, renames and refuses a taken name ignoring case", async () => {
    const g = await groups.create("  Scalpers ");
    expect(g).toMatchObject({ name: "Scalpers", botIds: [] });
    await expect(groups.create("core")).rejects.toMatchObject({ code: "NAME_TAKEN" });
    await expect(groups.rename(g.id, "EXPERIMENTS")).rejects.toMatchObject({ code: "NAME_TAKEN" });
    expect((await groups.rename(g.id, "scalpers")).name).toBe("scalpers");
    await expect(groups.create(" ")).rejects.toThrow();
    await groups.remove(g.id);
    expect((await groups.list()).some((x) => x.id === g.id)).toBe(false);
  }, 30_000);

  it("stops at the group limit", async () => {
    const before = (await groups.list()).length;
    // In parallel: each call waits out the simulated latency.
    const made = await Promise.all(Array.from({ length: GROUPS_MAX - before }, (_, i) => groups.create(`Limit ${i}`)));
    await expect(groups.create("One too many")).rejects.toThrow(`You can have up to ${GROUPS_MAX} groups`);
    await Promise.all(made.map((g) => groups.remove(g.id)));
  }, 30_000);

  it("moves all or nothing, and out of any group", async () => {
    const [a, b] = bots;
    const g = await groups.create("Movers");
    await expect(groups.move([a!.id, "bot_unknown"], g.id)).rejects.toThrow();
    expect(await memberOf(a!.id)).not.toBe(g.id);
    await expect(groups.move([a!.id], "grp_unknown")).rejects.toThrow();

    const after = await groups.move([a!.id, b!.id, a!.id], g.id);
    expect(after.find((x) => x.id === g.id)?.botIds.sort()).toEqual([a!.id, b!.id].sort());

    await groups.move([a!.id], null);
    expect(await memberOf(a!.id)).toBeNull();
    expect(await memberOf(b!.id)).toBe(g.id);
    await groups.remove(g.id);
  }, 30_000);

  it("deleting a group leaves its bots in no group", async () => {
    const bot = bots[2]!;
    const g = await groups.create("Doomed");
    await groups.move([bot.id], g.id);
    await groups.remove(g.id);
    expect(await memberOf(bot.id)).toBeNull();
    expect((await mockApi.bots.list()).some((b) => b.id === bot.id)).toBe(true);
    await expect(groups.remove(g.id)).rejects.toThrow();
  }, 30_000);

  it("creates a bot straight into a group, refusing a deleted one", async () => {
    const src = bots.find((b) => b.status !== "running")!;
    const input = (name: string): CreateBotInput => ({
      name,
      accountId: src.accountId,
      initialBudget: "10",
      strategyId: src.strategyId,
      marketIds: src.marketIds,
      params: src.params,
      risk: src.risk,
    });
    const g = await groups.create("Fresh");
    const bot = await mockApi.bots.create(input("grouped-bot"), {
      start: false,
      groupId: g.id,
      idempotencyKey: "grp-test-1",
    });
    expect(await memberOf(bot.id)).toBe(g.id);

    await groups.remove(g.id);
    await expect(
      mockApi.bots.create(input("orphan-bot"), { start: false, groupId: g.id, idempotencyKey: "grp-test-2" }),
    ).rejects.toThrow("That group no longer exists");
    expect((await mockApi.bots.list()).some((b) => b.name === "orphan-bot")).toBe(false);
  }, 30_000);

  it("filters overview activity and equity by group", async () => {
    const core = (await groups.list()).find((g) => g.name === "Core")!;
    const members = new Set(core.botIds);
    const feed = await mockApi.overview.activity({ scope: "live", group: core.id, limit: 50 });
    expect(feed.items.length).toBeGreaterThan(0);
    expect(feed.items.every((i) => members.has(i.botId))).toBe(true);
    const none = await mockApi.overview.activity({ scope: "live", group: "none", limit: 50 });
    expect(none.items.some((i) => members.has(i.botId))).toBe(false);
    expect((await mockApi.overview.equity("24h", "live", core.id)).length).toBeGreaterThan(0);
  }, 30_000);
});
