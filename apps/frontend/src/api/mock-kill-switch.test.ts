import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/mock/db";
import { stopEngine } from "@/mock/engine";
import { findAccount, openOrdersOf } from "@/mock/ops";
import { mockApi } from "./mock";

/* Mock API: the kill switch halts every bot, like the engine, whatever the state of its account. */

describe("mock system.activateKillSwitch", () => {
  beforeAll(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await mockApi.bots.list();
  }, 30_000);
  afterAll(() => {
    stopEngine();
    vi.restoreAllMocks();
  });

  it("pauses a running bot whose account cannot trade and reports its open orders", async () => {
    const bot = db().bots.find((b) => b.status === "running" && b.mode === "live" && openOrdersOf(b.id).length > 0)!;
    findAccount(bot.accountId)!.status = "approvals_required";
    const running = db().bots.filter((b) => b.status === "running").length;

    const result = await mockApi.system.activateKillSwitch({ closePositions: false });

    expect(result.paused).toBe(running);
    expect(db().bots.some((b) => b.status === "running")).toBe(false);
    expect(result.skipped).toBeGreaterThan(0);
    expect(openOrdersOf(bot.id).length).toBeGreaterThan(0);
    const { items } = await mockApi.bots.logs(bot.id, { categories: ["RISK"] });
    expect(items[0]!.message).toMatch(/^Kill switch: could not cancel \d+ open orders? — account approvals required$/);
  }, 30_000);
});
