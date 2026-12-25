import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VenueError } from "../../venues/errors.js";
import type { HeartbeatReply } from "../../venues/types.js";
import { HeartbeatChain } from "./heartbeat-chain.js";

type Step = HeartbeatReply | Error;

function chain(steps: Step[]) {
  const ids: string[] = [];
  const at: number[] = [];
  const warn = vi.fn();
  const auth = vi.fn();
  const c = new HeartbeatChain({
    send: async (id) => {
      ids.push(id);
      at.push(Date.now());
      const s = steps.shift() ?? { accepted: true, heartbeatId: `hb-${ids.length}` };
      if (s instanceof Error) throw s;
      return s;
    },
    onWarn: warn,
    onAuthError: auth,
  });
  return { c, ids, at, warn, auth };
}

describe("HeartbeatChain", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts with an empty id, then chains the returned ids every 4 s", async () => {
    const { c, ids, at } = chain([
      { accepted: true, heartbeatId: "a" },
      { accepted: true, heartbeatId: "b" },
    ]);
    c.start();
    await vi.advanceTimersByTimeAsync(8_001);
    expect(ids.slice(0, 3)).toEqual(["", "a", "b"]);
    expect(at.slice(0, 3)).toEqual([0, 4_000, 8_000]);
    expect(c.lastAcceptedAt).toBe(8_000);
    await c.stop();
  });

  it("retries a rejected id after 300 ms with the id the venue returned", async () => {
    const { c, ids, at } = chain([
      { accepted: false, heartbeatId: "expected" },
      { accepted: true, heartbeatId: "ok" },
    ]);
    c.start();
    await vi.advanceTimersByTimeAsync(301);
    expect(ids).toEqual(["", "expected"]);
    expect(at).toEqual([0, 300]);
    expect(c.consecutiveFailures).toBe(0);
    await c.stop();
  });

  it("retries network errors after 1 s and warns after 3 failures, at most once a minute", async () => {
    const net = () => new VenueError("network", "socket hang up");
    const { c, at, warn } = chain([net(), net(), net(), net()]);
    c.start();
    await vi.advanceTimersByTimeAsync(3_001);
    expect(at).toEqual([0, 1_000, 2_000, 3_000]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe(3);
    expect(c.consecutiveFailures).toBe(4);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(c.consecutiveFailures).toBe(0);
    expect(c.lastAcceptedAt).toBe(4_000);
    await c.stop();
  });

  it("backs off on 401 up to 60 s and reports it", async () => {
    const e = () => new VenueError("auth", "Unauthorized", 401);
    const { c, at, auth } = chain(Array.from({ length: 8 }, e));
    c.start();
    await vi.advanceTimersByTimeAsync(300_000);
    const gaps = at.slice(1, 8).map((t, i) => t - (at[i] ?? 0));
    expect(gaps).toEqual([8_000, 16_000, 32_000, 60_000, 60_000, 60_000, 60_000]);
    expect(auth).toHaveBeenCalledTimes(8);
    await c.stop();
  });

  it("stops scheduling after stop()", async () => {
    const { c, ids } = chain([]);
    c.start();
    await vi.advanceTimersByTimeAsync(1);
    await c.stop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ids).toHaveLength(1);
  });
});
