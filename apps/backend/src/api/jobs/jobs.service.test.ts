import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiContext } from "../context.js";
import { ENGINE_DOWN_ALERT_MS, JobsService } from "./jobs.service.js";

/** No heartbeat in Redis; `insert` stores the notification or fails. */
function setup(insert: () => Promise<unknown[]>) {
  const db = {
    select: () => ({ from: () => ({ where: async () => [{ timezone: "UTC" }] }) }),
    insert: () => ({ values: () => ({ onConflictDoNothing: () => ({ returning: insert }) }) }),
  };
  const redis = { get: async () => null };
  return new JobsService({ db, redis, log: pino({ level: "silent" }) } as unknown as ApiContext);
}

describe("engine watch", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("raises the alert once per outage, after the grace period", async () => {
    const insert = vi.fn(async () => []);
    const jobs = setup(insert);
    await jobs.watchEngine();
    expect(insert).not.toHaveBeenCalled();
    vi.advanceTimersByTime(ENGINE_DOWN_ALERT_MS);
    await jobs.watchEngine();
    await jobs.watchEngine();
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it("tries again when the alert could not be stored", async () => {
    const insert = vi.fn(async (): Promise<unknown[]> => []).mockRejectedValueOnce(new Error("postgres is restarting"));
    const jobs = setup(insert);
    await jobs.watchEngine();
    vi.advanceTimersByTime(ENGINE_DOWN_ALERT_MS);
    await jobs.watchEngine();
    await jobs.watchEngine();
    await jobs.watchEngine();
    expect(insert).toHaveBeenCalledTimes(2);
  });
});
