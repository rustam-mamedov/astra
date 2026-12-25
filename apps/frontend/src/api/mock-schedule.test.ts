import { SCHEDULE_PRESETS, type Bot } from "@astra/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { stopEngine } from "@/mock/engine";
import { mockApi } from "./mock";

/* Mock API: settings round-trip the schedule — null turns it off, absent keeps it — and log the change. */

const usOpen = SCHEDULE_PRESETS.find((p) => p.id === "skip-us-open")!.build("UTC");

describe("mock bots.updateSettings — trading schedule", () => {
  let bot: Bot;

  beforeAll(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bots = await mockApi.bots.list();
    bot = bots.find((b) => b.status !== "running" && b.status !== "stopping" && !b.archived)!;
  }, 30_000);
  afterAll(() => {
    stopEngine();
    vi.restoreAllMocks();
  });

  const save = (risk: Bot["risk"]) =>
    mockApi.bots.updateSettings(bot.id, { params: bot.params, marketIds: bot.marketIds, risk });

  it("seeds the demo schedule on btc-momo-paper", async () => {
    const demo = (await mockApi.bots.list()).find((b) => b.name === "btc-momo-paper");
    expect(demo?.risk.schedule).toEqual(usOpen);
  });

  it("stores a schedule normalised, keeps it when absent and drops it on null", async () => {
    const shuffled = { ...usOpen, windows: [{ days: [5, 1, 3, 2, 4], start: "20:00", end: "00:00" }] };
    const saved = await save({ ...bot.risk, schedule: shuffled });
    expect(saved.risk.schedule).toEqual({
      ...usOpen,
      windows: [{ days: [1, 2, 3, 4, 5], start: "20:00", end: "24:00" }],
    });

    const { schedule: _, ...rest } = saved.risk;
    expect((await save(rest)).risk.schedule).toEqual(saved.risk.schedule);

    const off = await save({ ...rest, schedule: null });
    expect("schedule" in off.risk).toBe(false);

    const logs = await mockApi.bots.logs(bot.id, { categories: ["CONFIG"] });
    expect(logs.items.map((l) => l.message)).toContain(
      "Risk limits changed: trading schedule Block entries Mon–Fri 20:00–24:00 · New York → off",
    );
  }, 30_000);

  it("rejects an invalid schedule", async () => {
    await expect(save({ ...bot.risk, schedule: { ...usOpen, timezone: "Mars/Olympus" } })).rejects.toThrow(
      "Unknown timezone",
    );
  }, 30_000);

  it("never stores a schedule in the default risk limits", async () => {
    const st = await mockApi.system.state();
    const next = await mockApi.system.updateSettings({
      defaultRisk: { ...st.defaultRisk, schedule: usOpen } as typeof st.defaultRisk,
    });
    expect("schedule" in next.defaultRisk).toBe(false);
  }, 30_000);
});
