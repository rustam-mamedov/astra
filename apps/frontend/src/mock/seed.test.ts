import { AccountSchema, BotSchema, fromDec } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { attentionItems } from "@/features/overview/derive";
import { generateSeed } from "./seed";
import type { DemoScenario } from "./seed/scenario";
import { DAY } from "./util";

const NOW = Date.parse("2026-10-20T14:41:00Z");
const world = (scenario?: DemoScenario) => generateSeed(undefined, NOW, scenario).db;

const attention = (scenario?: DemoScenario) => {
  const db = world(scenario);
  return attentionItems(
    db.bots.filter((b) => !b.archived),
    db.accounts,
    false,
  ).map((i) => `${i.name}: ${i.what}`);
};

describe("demo scenarios", () => {
  it("starts healthy: only the bot stopped by its stop-loss asks for attention", () => {
    expect(attention()).toEqual(["xrp-momo-v1: stop-loss"]);
    expect(world().accounts.map((a) => a.status)).toEqual(Array(5).fill("connected"));
    expect(world().notifications.filter((n) => n.severity === "error")).toEqual([]);
  });

  it("shows every kind of account problem with incidents", () => {
    expect(attention("incidents")).toEqual([
      "legacy-favorites: error",
      "xrp-momo-v1: stop-loss",
      "Research: balance mismatch",
      "Old wallet: error",
      "Sandbox: approvals required",
      "legacy-favorites: 1 awaiting resolution",
    ]);
    expect(world("incidents").notifications.filter((n) => n.severity === "error")).toHaveLength(2);
  });

  it.each<DemoScenario>(["healthy", "incidents"])("satisfies the API contract (%s)", (scenario) => {
    const db = world(scenario);
    for (const a of db.accounts) expect(AccountSchema.safeParse(a).error).toBeUndefined();
    for (const b of db.bots) expect(BotSchema.safeParse(b).error).toBeUndefined();
  });

  it("has losing bots and losing trades, and no live capital change in the last week", () => {
    const db = world();
    expect(db.bots.filter((b) => fromDec(b.metrics.totalPnl) < 0n).length).toBeGreaterThanOrEqual(3);
    const live = db.bots.filter((b) => b.mode === "live");
    for (const b of live) {
      const recent = db.botData[b.id]!.ledger.filter((e) => Date.parse(e.ts) > NOW - 7 * DAY);
      expect(recent, b.name).toEqual([]);
    }
  });
});
