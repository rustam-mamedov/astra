import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { GeoblockResult } from "../venues/polymarket/geoblock.js";
import { LocationCheck } from "./location-check.js";

const answer = (over: Partial<GeoblockResult> = {}): GeoblockResult => ({
  blocked: false,
  country: "ZZ",
  region: "",
  ip: null,
  ...over,
});

const setup = () => {
  const check = vi.fn<() => Promise<GeoblockResult>>();
  const onChange = vi.fn();
  return { check, onChange, location: new LocationCheck({ check, onChange, log: pino({ level: "silent" }) }) };
};

describe("LocationCheck", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("is unknown until the first answer, and asks again after 5, 10, 20 … s", async () => {
    const { check, onChange, location } = setup();
    expect(location.state).toBe("unknown");
    check.mockRejectedValue(new Error("down"));
    await location.start();
    expect(location).toMatchObject({ state: "unknown", message: null });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(check).toHaveBeenCalledTimes(2);
    check.mockResolvedValue(answer());
    await vi.advanceTimersByTimeAsync(1);
    expect(location).toMatchObject({ state: "allowed", message: null });
    // The accounts had nothing to show, so nothing changed for them.
    expect(onChange).not.toHaveBeenCalled();
    location.stop();
  });

  it("a failed check keeps the last answer; a new answer replaces it", async () => {
    const { check, onChange, location } = setup();
    check.mockResolvedValueOnce(answer());
    await location.start();

    check.mockRejectedValueOnce(new Error("down"));
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(location.state).toBe("allowed");

    check.mockResolvedValue(answer({ blocked: true }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(location).toMatchObject({ state: "blocked", message: "Server location is geoblocked (ZZ)" });
    expect(onChange).toHaveBeenCalledTimes(1);

    check.mockRejectedValueOnce(new Error("down"));
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(location.state).toBe("blocked");
    location.stop();
  });

  it("a close-only country counts as blocked", async () => {
    const { check, location } = setup();
    check.mockResolvedValue(answer({ country: "US" }));
    await location.start();
    expect(location.state).toBe("blocked");
    location.stop();
  });

  it("stops asking after stop(), also when it comes while a check runs", async () => {
    const { check, onChange, location } = setup();
    let finish = (_: GeoblockResult) => {};
    check.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const started = location.start();
    location.stop();
    finish(answer({ blocked: true }));
    await started;
    await vi.advanceTimersByTimeAsync(7_200_000);
    expect(check).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });
});
