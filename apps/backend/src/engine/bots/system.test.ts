import { describe, expect, it } from "vitest";
import { NOW, order } from "../risk/__fixtures__/state.js";
import { setup } from "./__fixtures__/core.js";
import { SystemCommands } from "./system.js";

function init() {
  const t = setup();
  const system = new SystemCommands({
    core: t.core,
    sink: { publish: async () => {} },
    settings: async () => ({ defaultRisk: {} as never, timezone: "UTC" }),
    warn: () => {},
  });
  return { ...t, system };
}

describe("kill switch", () => {
  it("pause mode: halts running bots and cancels their orders before anything is awaited", () => {
    const t = init();
    const rt = t.addBot();
    t.core.router.adopt(rt, order({ exchangeOrderId: "0xabc", status: "open", ackedAt: NOW }));
    const idle = t.addBot({ id: "b2", status: "idle", halted: true });
    void t.system.activate(false, "g1");
    expect(rt.state).toMatchObject({ status: "paused", statusReason: "kill_switch", halted: true });
    expect(t.pool.cancels.flat()).toEqual(["0xabc"]);
    expect(idle.state.status).toBe("idle");
    expect(t.core.killSwitchActive).toBe(true);
  });

  it("close mode: running, paused and error bots stop and close; the result counts them", async () => {
    const t = init();
    const bots = (["running", "paused", "error", "stopped"] as const).map((status, i) =>
      t.addBot({ id: `b${i}`, status, halted: status !== "running" }),
    );
    expect(await t.system.activate(true, "g1")).toEqual({ paused: 0, stopped: 3, skipped: 0 });
    await t.advance(1_000);
    expect(bots.map((rt) => [rt.state.status, rt.state.statusReason])).toEqual([
      ["stopped", "kill_switch"],
      ["stopped", "kill_switch"],
      ["stopped", "kill_switch"],
      ["stopped", null],
    ]);
  });

  it("an account that cannot trade: bots are halted and their orders cancelled all the same", async () => {
    for (const closePositions of [false, true]) {
      const t = init();
      const rt = t.addBot();
      t.core.router.adopt(rt, order({ exchangeOrderId: "0xabc", status: "open", ackedAt: NOW }));
      // The bot keeps running in this state: it would trade again as soon as the approvals are back.
      t.core.state("a1", { status: "approvals_required", message: "Approvals required", closedOnly: false });
      expect(rt.state.status).toBe("running");
      const res = await t.system.activate(closePositions, "g1");
      expect(rt.state).toMatchObject({ status: "paused", statusReason: "kill_switch", halted: true });
      expect(t.pool.cancels.flat()).toEqual(["0xabc"]);
      // Only the positions are left for the operator.
      expect(res).toEqual({ paused: 1, stopped: 0, skipped: closePositions ? 1 : 0 });
    }
  });

  it("an account without a connection: the bot is halted and reported, its orders may still be open", async () => {
    const t = init();
    const rt = t.addBot();
    t.core.router.adopt(rt, order({ exchangeOrderId: "0xabc", status: "open", ackedAt: NOW }));
    t.core.closed("a1");
    expect(await t.system.activate(false, "g1")).toEqual({ paused: 1, stopped: 0, skipped: 1 });
    expect(rt.state).toMatchObject({ status: "paused", halted: true });
    expect(t.pool.cancels.flat()).toEqual([]);
  });

  it("dismissal clears the switch only after the write is committed", async () => {
    const t = init();
    t.system.restore({ activatedAt: NOW, closePositions: false });
    t.persistState.outcome = "deadletter";
    await expect(t.system.dismiss("g1")).rejects.toMatchObject({ code: "INTERNAL" });
    expect(t.core.killSwitchActive).toBe(true);
    t.persistState.outcome = "committed";
    await t.system.dismiss("g2");
    expect(t.core.killSwitchActive).toBe(false);
    expect(t.system.state()).toBeNull();
  });

  it("an activation during a dismissal stays active", async () => {
    const t = init();
    t.system.restore({ activatedAt: NOW, closePositions: false });
    let commit!: () => void;
    t.persistState.hold = new Promise<void>((r) => (commit = r));
    const dismissing = t.system.dismiss("g1");
    const activating = t.system.activate(true, "g2");
    commit();
    await Promise.all([dismissing, activating]);
    // The activation's row was written after the dismissal's: memory must agree with the database.
    expect(t.core.killSwitchActive).toBe(true);
    expect(t.system.state()).toMatchObject({ closePositions: true });
  });
});
