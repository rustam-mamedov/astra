import { Registry } from "prom-client";
import { describe, expect, it } from "vitest";
import type { RttCalibration, RttHistogram } from "../venues/paper/types.js";
import {
  histMedian,
  ItodeCalibration,
  RTT_MIN_COUNT,
  RTT_SLOT_MS,
  RTT_WINDOW_MS,
  VENUE_RTT_BUCKETS,
  VenueRtt,
} from "./venue-rtt.js";

const T0 = 1_790_000_000_000;

function fill(
  r: VenueRtt,
  op: Parameters<VenueRtt["observe"]>[1],
  seconds: number,
  n: number,
  venue: "live" | "paper" = "live",
): void {
  for (let i = 0; i < n; i++) r.observe(venue, op, seconds);
}

describe("VenueRtt", () => {
  it("exports astra_venue_rtt_seconds by venue and op with the fine buckets", async () => {
    const reg = new Registry();
    const r = new VenueRtt(reg, () => T0);
    r.observe("paper", "cancel", 0.052);
    r.observeNs("live", "read", 61_000_000n);
    const text = await reg.metrics();
    expect(text).toContain('astra_venue_rtt_seconds_bucket{le="0.055",venue="paper",op="cancel"} 1');
    expect(text).toContain('astra_venue_rtt_seconds_count{venue="live",op="read"} 1');
    expect(VENUE_RTT_BUCKETS.slice(0, 3)).toEqual([0.04, 0.045, 0.05]);
  });

  it("snapshots live observations only, cumulative, and omits ops under the minimum count", () => {
    let now = T0;
    const r = new VenueRtt(null, () => now);
    fill(r, "post_resting", 0.06, RTT_MIN_COUNT);
    fill(r, "cancel", 0.05, RTT_MIN_COUNT - 1);
    fill(r, "read", 0.05, 500, "paper");
    now += 60_000;
    const snap = r.snapshot();
    expect(Object.keys(snap.ops)).toEqual(["post_resting"]);
    expect(snap.windowMs).toBe(60_000);
    const h = snap.ops.post_resting!;
    expect(h.count).toBe(RTT_MIN_COUNT);
    expect(h.sum).toBeCloseTo(0.06 * RTT_MIN_COUNT);
    expect(h.le).toEqual([...VENUE_RTT_BUCKETS]);
    const at = VENUE_RTT_BUCKETS.indexOf(0.06);
    expect(h.counts[at - 1]).toBe(0);
    expect(h.counts[at]).toBe(RTT_MIN_COUNT);
    expect(h.counts.at(-1)).toBe(RTT_MIN_COUNT);
  });

  it("forgets slots older than the 24 h window", () => {
    let now = T0;
    const r = new VenueRtt(null, () => now);
    fill(r, "cancel", 0.05, RTT_MIN_COUNT);
    now += RTT_WINDOW_MS + RTT_SLOT_MS;
    expect(r.snapshot().ops.cancel).toBeUndefined();
    expect(r.snapshot().windowMs).toBe(RTT_WINDOW_MS);
  });

  it("takes the median of a cumulative histogram linearly within its bucket", () => {
    const h: RttHistogram = { le: [0.05, 0.1, 0.2], counts: [0, 100, 100], count: 100, sum: 7 };
    expect(histMedian(h)).toBeCloseTo(0.075);
    expect(histMedian({ ...h, count: 0, counts: [0, 0, 0] })).toBeNull();
  });
});

function snap(itodeS: number, plainS: number, n = RTT_MIN_COUNT): RttCalibration {
  const r = new VenueRtt(null, () => T0);
  fill(r, "post_marketable_itode", itodeS, n);
  fill(r, "post_marketable", plainS, n);
  return r.snapshot();
}

describe("ItodeCalibration", () => {
  it("keeps the config value without enough data", () => {
    const c = new ItodeCalibration(150);
    expect(c.update(snap(0.2, 0.05, RTT_MIN_COUNT - 1))).toBe(false);
    expect([c.ms, c.source]).toEqual([150, "config"]);
  });

  it("estimates median(itode) − median(marketable), rounded to 5 ms, clipped to [0, 500]", () => {
    const logs: string[] = [];
    const c = new ItodeCalibration(150, {
      info: (_o: unknown, m: string) => void logs.push(m),
      warn: () => {},
    } as never);
    // Medians at the middle of (0.2, 0.225] and (0.06, 0.065]: 212.5 − 62.5 = 150 → no change of value.
    expect(c.update(snap(0.21, 0.062))).toBe(false);
    expect(c.source).toBe("calibrated");
    // 0.3 is in (0.275, 0.3]: 287.5 − 62.5 = 225.
    expect(c.update(snap(0.3, 0.062))).toBe(true);
    expect(c.ms).toBe(225);
    expect(logs).toEqual(["D_itode changed"]);
    expect(ItodeCalibration.estimate(snap(0.05, 0.3))).toBe(0);
  });

  it("an estimate more than ×2 away from the config value keeps the config value (a warning)", () => {
    const warned: string[] = [];
    const c = new ItodeCalibration(100, {
      info: () => {},
      warn: (_o: unknown, m: string) => void warned.push(m),
    } as never);
    expect(c.update(snap(0.45, 0.062))).toBe(false);
    expect([c.ms, c.source]).toEqual([100, "config"]);
    expect(warned).toHaveLength(1);
  });
});
