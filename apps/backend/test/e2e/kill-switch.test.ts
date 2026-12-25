/**
 * The kill switch in both modes. Pause mode pauses every running bot (`kill_switch`), cancels their orders, shows the
 * banner state (`GET /system/state`) and makes Start / Resume ask for a confirmation; the close mode stops paused and
 * running bots with stop & close. Dismissal clears the banner. Each activation notifies with the number of bots.
 */
import type { Bot, Notification, SystemState } from "@astra/shared";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Client, mmInput, startStack, waitFor, type Stack } from "./harness.js";

let st: Stack;
let c: Client;
beforeAll(async () => {
  st = await startStack();
  c = new Client(st);
});
afterAll(() => st?.close());

const error = (b: unknown) => (b as { error: { code: string } }).error;

it("kill switch: pause mode, confirmation to start, close mode, dismissal", async () => {
  const [ra, rb] = await Promise.all([
    c.createBot(mmInput(st.accountId, "KS A"), true),
    c.createBot(mmInput(st.accountId, "KS B"), true),
  ]);
  const a = (ra.body as Bot).id;
  const b = (rb.body as Bot).id;
  await waitFor(async () => {
    expect((await c.bot(a)).metrics.openOrders).toBeGreaterThan(0);
    expect((await c.bot(b)).metrics.openOrders).toBeGreaterThan(0);
  }, 30_000);

  // Pause mode.
  const res = await c.ok<{ paused: number; stopped: number; skipped: number }>("POST", "/system/kill-switch", {
    closePositions: false,
  });
  expect(res).toEqual({ paused: 2, stopped: 0, skipped: 0 });
  const state = await c.ok<SystemState>("GET", "/system/state");
  expect(state.killSwitch).toMatchObject({ closePositions: false });
  for (const id of [a, b]) {
    const x = await c.bot(id);
    expect(x.status).toBe("paused");
    expect(x.statusReason).toBe("kill_switch");
  }
  await waitFor(async () => {
    expect((await c.bot(a)).metrics.openOrders).toBe(0);
    expect((await c.bot(b)).metrics.openOrders).toBe(0);
  });
  await waitFor(async () => {
    const logs = await c.logs(a);
    expect(logs.find((l) => l.event === "paused")?.message).toBe("Bot paused (kill_switch)");
  }, 5_000);

  // Resume needs the confirmation while the switch is active.
  const refused = await c.req("POST", `/bots/${a}/resume`, {});
  expect(refused.status).toBe(409);
  expect(error(refused.body).code).toBe("KILL_SWITCH_CONFIRM_REQUIRED");
  expect((await c.ok<Bot>("POST", `/bots/${a}/resume`, { confirmKillSwitch: true })).status).toBe("running");

  // Close mode: running A and paused B both go to stop & close.
  const res2 = await c.ok<{ paused: number; stopped: number; skipped: number }>("POST", "/system/kill-switch", {
    closePositions: true,
  });
  expect(res2).toEqual({ paused: 0, stopped: 2, skipped: 0 });
  expect((await c.ok<SystemState>("GET", "/system/state")).killSwitch).toMatchObject({ closePositions: true });
  await waitFor(async () => {
    for (const id of [a, b]) {
      const x = await c.bot(id);
      expect(x.status).toBe("stopped");
      expect(x.statusReason).toBe("kill_switch");
      // Stop & close: the positions were sold.
      expect(x.metrics.openPositions).toBe(0);
      expect(x.metrics.openOrders).toBe(0);
    }
  }, 30_000);

  await waitFor(async () => {
    const n = await c.ok<Notification[]>("GET", "/notifications");
    const titles = n.map((x) => [x.title, x.message]);
    expect(titles).toContainEqual(["Kill switch activated", "2 bots paused, positions kept."]);
    expect(titles).toContainEqual(["Kill switch activated", "2 bots stopping, positions being closed."]);
  }, 10_000);

  // Dismissal clears the banner; starts need no confirmation any more.
  await c.ok("DELETE", "/system/kill-switch");
  expect((await c.ok<SystemState>("GET", "/system/state")).killSwitch).toBeNull();
  expect((await c.ok<Bot>("POST", `/bots/${b}/start`, {})).status).toBe("running");
  await c.ok("POST", `/bots/${b}/pause`, {});
}, 120_000);
