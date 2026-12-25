import { SCHEDULE_PRESETS, type BotRisk, type BotSettingsInput } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { riskRows } from "../lib";
import { settingsDiff } from "./diff";

/* A schedule-only edit shows in the review dialog; equal schedules written differently don't. */

const risk: BotRisk = {
  stopLoss: { type: "percent", value: "20", action: "pause" },
  maxOrderUsd: "50",
  maxOpenPositions: 3,
  maxExposurePerMarket: { type: "usd", value: "200" },
};
const usOpen = SCHEDULE_PRESETS.find((p) => p.id === "skip-us-open")!.build("UTC");
const input = (r: BotRisk): BotSettingsInput => ({ params: {}, marketIds: [], risk: r });
const diff = (a: BotRisk, b: BotRisk) => settingsDiff(input(a), input(b), [], (id) => id);

describe("settings diff — trading schedule", () => {
  it("adds a wrapping row when a schedule is turned on", () => {
    expect(diff(risk, { ...risk, schedule: usOpen })).toEqual([
      {
        group: "Risk limits",
        key: "risk:schedule",
        label: "Trading schedule",
        from: "Off",
        to: "Block entries Mon–Fri 08:00–12:00 · New York",
        wrap: true,
      },
    ]);
  });

  it("shows turning it off", () => {
    expect(diff({ ...risk, schedule: usOpen }, { ...risk, schedule: null })).toMatchObject([
      { key: "risk:schedule", from: "Block entries Mon–Fri 08:00–12:00 · New York", to: "Off" },
    ]);
  });

  it("ignores day order, a 00:00 end and null vs absent", () => {
    const shuffled = { ...usOpen, windows: [{ ...usOpen.windows[0]!, days: [5, 4, 3, 2, 1] }] };
    expect(diff({ ...risk, schedule: usOpen }, { ...risk, schedule: shuffled })).toEqual([]);
    const midnight = { ...usOpen, windows: [{ days: [1], start: "20:00", end: "24:00" }] };
    const zero = { ...usOpen, windows: [{ days: [1], start: "20:00", end: "00:00" }] };
    expect(diff({ ...risk, schedule: midnight }, { ...risk, schedule: zero })).toEqual([]);
    expect(diff(risk, { ...risk, schedule: null })).toEqual([]);
  });

  it("treats a zone alias as a change (zones are stored as picked)", () => {
    const alias = { ...usOpen, timezone: "US/Eastern" };
    expect(diff({ ...risk, schedule: usOpen }, { ...risk, schedule: alias })).toHaveLength(1);
  });

  it("lists the schedule last among the risk rows", () => {
    expect(riskRows({ ...risk, schedule: usOpen }).at(-1)).toEqual({
      key: "schedule",
      label: "Trading schedule",
      value: "Block entries Mon–Fri 08:00–12:00 · New York",
      wrap: true,
    });
    expect(riskRows(risk).at(-1)).toMatchObject({ value: "Off", wrap: false });
  });
});

describe("settings diff — stop-loss off", () => {
  it("shows turning it off and back on", () => {
    expect(diff(risk, { ...risk, stopLoss: null })).toMatchObject([
      { key: "risk:stopLoss", from: "20% of peak capital → Pause", to: "Off" },
    ]);
    expect(diff({ ...risk, stopLoss: null }, risk)).toMatchObject([{ key: "risk:stopLoss", from: "Off" }]);
  });
});
