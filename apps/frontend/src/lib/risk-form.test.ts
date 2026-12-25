import { SCHEDULE_PRESETS, type BotRisk } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { riskFormSchema, validStopLoss } from "./risk-form";

/* The risk form keeps the trading schedule — present, absent (keep) and null (turn off). */

const schema = riskFormSchema({
  stopLoss: "Required",
  maxOrder: "Required",
  count: "Required",
  exposure: "Required",
  positive: "Must be positive",
  positiveUsd: "Must be positive",
  wholeNumber: "Whole number",
});
const withMax100 = riskFormSchema({
  stopLoss: "Required",
  maxOrder: "Required",
  count: "Required",
  exposure: "Required",
  positive: "Must be positive",
  positiveUsd: "Must be positive",
  wholeNumber: "Whole number",
  max100: "At most 100%",
});

const risk: BotRisk = {
  stopLoss: { type: "percent", value: "20", action: "pause" },
  maxOrderUsd: "50",
  maxOpenPositions: 3,
  maxExposurePerMarket: { type: "usd", value: "200" },
};
const schedule = SCHEDULE_PRESETS.find((p) => p.id === "skip-us-open")!.build("UTC");

describe.each([
  ["plain", schema],
  ["with max100", withMax100],
])("risk form schema (%s)", (_, s) => {
  it("keeps a schedule", () => {
    expect(s.parse({ ...risk, schedule }).schedule).toEqual(schedule);
  });

  it("leaves an absent schedule absent", () => {
    expect("schedule" in s.parse(risk)).toBe(false);
  });

  it("keeps null (turned off)", () => {
    expect(s.parse({ ...risk, schedule: null }).schedule).toBeNull();
  });

  it("reports schedule errors at their path", () => {
    const r = s.safeParse({ ...risk, schedule: { ...schedule, windows: [{ days: [], start: "8", end: "12:00" }] } });
    expect(r.success).toBe(false);
    const paths = r.error!.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    expect(paths).toContain("schedule.windows.0.days: Pick at least one day");
    expect(paths).toContain("schedule.windows.0.start: Use HH:MM");
  });
});

/* The stop-loss is optional — `null` passes both variants, and the friendly checks skip it. */
describe.each([
  ["plain", schema],
  ["with max100", withMax100],
])("risk form schema, stop-loss off (%s)", (_, s) => {
  it("accepts null", () => {
    expect(s.parse({ ...risk, stopLoss: null }).stopLoss).toBeNull();
  });

  it("still checks a stop-loss that is on", () => {
    expect(s.safeParse({ ...risk, stopLoss: { ...risk.stopLoss!, value: "" } }).success).toBe(false);
  });
});

describe("validStopLoss", () => {
  it("off evaluates; an unparsable value doesn't", () => {
    expect(validStopLoss(null)).toBe(true);
    expect(validStopLoss({ type: "percent", value: "abc", action: "pause" })).toBe(false);
  });
});
