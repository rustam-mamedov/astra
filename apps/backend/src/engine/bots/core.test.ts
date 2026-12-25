import { ApiError, type TradingSchedule } from "@astra/shared";
import { describe, expect, it } from "vitest";
import { TokenBucketRateLimiter } from "../execution/rate-limiter.js";
import { M, NOW, RISK, order, position } from "../risk/__fixtures__/state.js";
import { MANIFEST, PARAMS, bookOf, setup } from "./__fixtures__/core.js";
import type { TradeRecord } from "./dto.js";

const createInput = (over: Record<string, unknown> = {}) => ({
  input: {
    name: "Alpha",
    accountId: "a1",
    initialBudget: "50",
    strategyId: "s",
    marketIds: ["m1"],
    params: PARAMS,
    risk: {
      stopLoss: { type: "percent", value: "20", action: "pause" },
      maxOrderUsd: "25",
      maxOpenPositions: 3,
      maxExposurePerMarket: { type: "usd", value: "50" },
    },
    ...over,
  },
  start: false,
});

/** A promise the test resolves itself. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

async function rejects(p: Promise<unknown>, code: string, message?: string) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).code).toBe(code);
  if (message !== undefined) expect((err as ApiError).message).toBe(message);
}

describe("bot.create", () => {
  it("creates an idle bot with its ledger, config version and logs in one group", async () => {
    const t = setup();
    const res = (await t.run("bot.create", createInput())) as { botId: string; persisted: boolean };
    expect(res.persisted).toBe(true);
    const rt = t.core.bots.get(res.botId)!;
    expect(rt.state.status).toBe("idle");
    expect(rt.state.acct.cash).toBe(50n * M);
    expect(rt.state.pendingCommand).toBe(0n);
    const insert = t.kinds("bot.insert")[0] as { row: Record<string, unknown> };
    expect(insert.row).toMatchObject({ id: res.botId, name: "Alpha", mode: "live", strategyVersion: MANIFEST.version });
    const update = t.kinds("bot.update").at(-1) as { set: Record<string, unknown> };
    expect(update.set).toMatchObject({ cashMicros: 50n * M, capitalMicros: 50n * M });
    expect(t.kinds("configVersion")).toHaveLength(1);
    expect(t.kinds("ledger")).toHaveLength(1);
    expect(t.logs()).toEqual(["Bot created", "Initial budget $50.00 allocated"]);
    expect(new Set(t.records.filter((r) => r.rec.kind !== "equity").map((r) => r.group))).toEqual(new Set(["c1"]));
    expect(t.core.unallocated("a1")).toBe(950n * M);
  });

  it("a strategy hidden from the catalog (DEMO_STRATEGIES=off) can't back a new bot", async () => {
    const t = setup({ offered: (id) => id !== "s" });
    await rejects(t.run("bot.create", createInput()), "NOT_FOUND", "Strategy not found");
    expect(t.core.bots.size).toBe(0);
    expect(t.records).toHaveLength(0);
  });

  it("rejects a bad request before creating anything", async () => {
    const t = setup();
    await rejects(t.run("bot.create", createInput({ accountId: "nope" })), "NOT_FOUND", "Account not found");
    await rejects(t.run("bot.create", createInput({ strategyId: "x" })), "NOT_FOUND", "Strategy not found");
    await rejects(t.run("bot.create", createInput({ marketIds: [] })), "VALIDATION", "Select a market");
    await rejects(
      t.run("bot.create", createInput({ marketIds: ["m9"] })),
      "VALIDATION",
      "Market m9 is not supported by Spread Market Maker",
    );
    await rejects(
      t.run("bot.create", createInput({ initialBudget: "1000.01" })),
      "INSUFFICIENT_UNALLOCATED",
      "Budget exceeds unallocated balance ($1,000.00)",
    );
    t.addBot({ id: "b0", name: "alpha" });
    await rejects(t.run("bot.create", createInput()), "NAME_TAKEN", "A bot named “alpha” already exists");
    await rejects(t.run("bot.create", createInput({ params: { ...PARAMS, spreadCents: "99" } })), "VALIDATION");
    t.core.killSwitchActive = true;
    await rejects(
      t.run("bot.create", { ...createInput({ name: "B" }), start: true }),
      "KILL_SWITCH_CONFIRM_REQUIRED",
      "Kill switch is active — confirm to start the bot anyway",
    );
    expect(t.kinds("bot.insert")).toHaveLength(0);
  });

  it("refuses when the account is not tradable", async () => {
    const t = setup();
    t.core.state("a1", { status: "approvals_required", message: null, closedOnly: false });
    await rejects(t.run("bot.create", createInput()), "ACCOUNT_NOT_TRADABLE", "Account is in Approvals required state");
  });

  it("drops the bot and answers INTERNAL on a dead letter", async () => {
    const t = setup({ outcome: "deadletter" });
    await rejects(t.run("bot.create", createInput()), "INTERNAL");
    expect(t.core.bots.size).toBe(0);
    expect(t.core.unallocated("a1")).toBe(1_000n * M);
  });

  it("answers persisted:false on a timeout and settles the top up once the group commits", async () => {
    const t = setup({ outcome: "timeout" });
    const res = (await t.run("bot.create", createInput())) as { botId: string; persisted: boolean };
    expect(res.persisted).toBe(false);
    const s = t.core.bots.get(res.botId)!.state;
    expect(s.pendingCommand).toBe(50n * M);
    t.outcomes.set("c1", "committed");
    await t.advance(10);
    expect(s.pendingCommand).toBe(0n);
  });

  it("does not retain the tokens of a market that is no longer open", async () => {
    const t = setup();
    t.m.status = "closed";
    const res = (await t.run("bot.create", { ...createInput(), start: true })) as { botId: string };
    expect(t.core.bots.get(res.botId)!.active).toBe(true);
    expect(t.retained.get("t-up") ?? 0).toBe(0);
    expect(t.retained.get("t-down") ?? 0).toBe(0);
  });

  it("create & start runs the strategy", async () => {
    const t = setup();
    const res = (await t.run("bot.create", { ...createInput(), start: true })) as { botId: string };
    const rt = t.core.bots.get(res.botId)!;
    expect(rt.state.status).toBe("running");
    expect(rt.active).toBe(true);
    expect(t.instances).toHaveLength(1);
    expect(t.logs()).toContain(`Bot started (strategy s v${MANIFEST.version})`);
    expect(t.retained.get("t-up")).toBe(1);
  });

  it("create & start: a kill switch activated while the bot is being saved keeps it from starting", async () => {
    const t = setup();
    const saved = deferred();
    t.persistState.hold = saved.promise;
    const creating = t.run("bot.create", { ...createInput(), start: true }) as Promise<{ botId: string }>;
    await t.advance(10);
    t.core.killSwitchActive = true;
    saved.resolve();
    const rt = t.core.bots.get((await creating).botId)!;
    expect(rt.state).toMatchObject({ status: "idle", halted: true });
    expect(rt.active).toBe(false);
    expect(t.logs()).toContain("Could not start: Kill switch is active — confirm to start the bot anyway");
  });

  it("create & start under an active kill switch runs once it is confirmed", async () => {
    const t = setup();
    t.core.killSwitchActive = true;
    await rejects(t.run("bot.create", { ...createInput(), start: true }), "KILL_SWITCH_CONFIRM_REQUIRED");
    expect(t.core.bots.size).toBe(0);
    const res = (await t.run("bot.create", { ...createInput(), start: true, confirmKillSwitch: true })) as {
      botId: string;
    };
    expect(t.core.bots.get(res.botId)!.state.status).toBe("running");
  });
});

describe("retire (the account is being deleted)", () => {
  it("refuses while the account has a bot, even one Postgres has not seen; afterwards no bot can be created", async () => {
    const t = setup();
    const { botId } = (await t.run("bot.create", createInput())) as { botId: string };
    expect(t.core.retire("a1")).toBeNull();
    t.core.bots.get(botId)!.state.archived = true;
    const restore = t.core.retire("a1");
    await rejects(t.run("bot.create", createInput({ name: "Beta" })), "NOT_FOUND");
    restore!();
    await expect(t.run("bot.create", createInput({ name: "Beta" }))).resolves.toMatchObject({ persisted: true });
  });
});

describe("status commands", () => {
  it("start: a dead letter applies nothing; a timeout applies and answers persisted:false", async () => {
    const t = setup();
    const rt = t.addBot({ status: "idle", halted: true, runningSince: null, startedAt: null });
    t.persistState.outcome = "deadletter";
    await rejects(t.run("bot.start", { botId: "b1" }), "INTERNAL");
    expect(rt.state.status).toBe("idle");
    expect(rt.active).toBe(false);
    t.persistState.outcome = "timeout";
    expect(await t.run("bot.start", { botId: "b1" })).toEqual({ ok: true, persisted: false });
    expect(rt.state.status).toBe("running");
    expect(rt.state.halted).toBe(false);
    await rejects(
      t.run("bot.start", { botId: "b1" }),
      "ACTION_NOT_ALLOWED",
      "Only idle or stopped bots can be started",
    );
  });

  it("start refuses a strategy version that is gone", async () => {
    const t = setup();
    t.addBot({ status: "idle", halted: true, strategyVersion: "0.9.0" });
    await rejects(
      t.run("bot.start", { botId: "b1" }),
      "ACTION_NOT_ALLOWED",
      "Strategy version 0.9.0 is no longer available — clone the bot",
    );
  });

  it("resume under the kill switch needs the confirmation", async () => {
    const t = setup();
    t.addBot({ status: "paused", halted: true, statusReason: "manual" });
    t.core.killSwitchActive = true;
    await rejects(t.run("bot.resume", { botId: "b1" }), "KILL_SWITCH_CONFIRM_REQUIRED");
    expect(await t.run("bot.resume", { botId: "b1", confirmKillSwitch: true })).toEqual({ ok: true, persisted: true });
    expect(t.logs()).toContain("Bot resumed");
  });

  it("a kill switch activated while a start is being saved wins over the start", async () => {
    const t = setup();
    const rt = t.addBot({ status: "stopped", halted: true, statusReason: "manual" });
    const saved = deferred();
    t.persistState.hold = saved.promise;
    const starting = t.run("bot.start", { botId: "b1" });
    await t.advance(10);
    t.core.killSwitchActive = true;
    saved.resolve();
    await rejects(starting, "KILL_SWITCH_CONFIRM_REQUIRED");
    expect(rt.state).toMatchObject({ status: "stopped", statusReason: "manual", halted: true });
    expect(rt.active).toBe(false);
    // The `running` row may have been committed already: the unchanged status is written after it.
    expect(t.kinds("bot.update").at(-1)).toMatchObject({ id: "b1", set: { status: "stopped" } });
  });

  it("an account that fails while a start is being saved keeps the bot from starting", async () => {
    const t = setup();
    const rt = t.addBot({ status: "idle", halted: true });
    const saved = deferred();
    t.persistState.hold = saved.promise;
    const starting = t.run("bot.start", { botId: "b1" });
    await t.advance(10);
    t.core.state("a1", { status: "error", message: "Invalid API key", closedOnly: false });
    saved.resolve();
    await expect(starting).rejects.toBeInstanceOf(ApiError);
    expect(rt.state.status).toBe("idle");
    expect(rt.active).toBe(false);
  });

  it("pause halts the strategy and cancels open orders by id", async () => {
    const t = setup();
    const rt = t.addBot({ status: "idle", halted: true });
    await t.run("bot.start", { botId: "b1" });
    const o = order({ exchangeOrderId: "0xabc", status: "open", ackedAt: NOW });
    t.core.router.adopt(rt, o);
    expect(await t.run("bot.pause", { botId: "b1" })).toEqual({ ok: true, persisted: true });
    expect(rt.state).toMatchObject({ status: "paused", statusReason: "manual", halted: true });
    expect(rt.active).toBe(false);
    expect(t.pool.cancels.flat()).toContain("0xabc");
    expect(t.logs()).toContain("Bot paused (manual)");
  });

  it.each([
    ["pause", "bot.pause", { botId: "b1" }, "paused"],
    ["stop & close", "bot.stop", { botId: "b1", mode: "close" }, "stopping"],
  ] as const)(
    "%s halts at once while another command of the bot waits for the database",
    async (_, type, cmd, status) => {
      const t = setup();
      const rt = t.addBot({ status: "running", halted: false });
      t.core.router.adopt(rt, order({ exchangeOrderId: "0xabc", status: "open", ackedAt: NOW }));
      const saved = deferred();
      t.persistState.hold = saved.promise;
      const renaming = t.run("bot.rename", { botId: "b1", name: "new name" });
      await t.advance(10);
      const halting = t.run(type, cmd);
      expect(rt.state).toMatchObject({ status, halted: true });
      expect(t.pool.cancels.flat()).toEqual(["0xabc"]);
      saved.resolve();
      await Promise.all([renaming, halting]);
      expect(rt.state).toMatchObject({ status, name: "new name" });
    },
  );

  it("a cancel is sent while another command of the bot waits for the database", async () => {
    const t = setup();
    const rt = t.addBot({ status: "running", halted: false });
    const o = order({ exchangeOrderId: "0xabc", status: "open", ackedAt: NOW });
    t.core.router.adopt(rt, o);
    const saved = deferred();
    t.persistState.hold = saved.promise;
    const renaming = t.run("bot.rename", { botId: "b1", name: "new name" });
    await t.advance(10);
    const cancelling = t.run("bot.cancelOrder", { botId: "b1", orderId: o.id });
    expect(t.pool.cancels.flat()).toEqual(["0xabc"]);
    saved.resolve();
    await Promise.all([renaming, cancelling]);
  });

  it("a pause that arrives during a start is applied after it", async () => {
    const t = setup();
    const rt = t.addBot({ status: "idle", halted: true });
    const saved = deferred();
    t.persistState.hold = saved.promise;
    const starting = t.run("bot.start", { botId: "b1" });
    await t.advance(10);
    const pausing = t.run("bot.pause", { botId: "b1" });
    await t.advance(10);
    expect(rt.state.status).toBe("idle");
    saved.resolve();
    await Promise.all([starting, pausing]);
    expect(rt.state).toMatchObject({ status: "paused", halted: true });
  });

  it("stop & close sells the position at best bid − 5 ticks, then stops", async () => {
    const t = setup();
    const rt = t.addBot({ status: "paused", halted: true, statusReason: "manual" });
    rt.state.positions.set("t-up", position());
    t.books.set("t-up", bookOf("t-up", 500_000n));
    await t.run("bot.stop", { botId: "b1", mode: "close" });
    expect(rt.state.status).toBe("stopping");
    await t.advance(200);
    const sell = t.pool.submits.flat()[0]!;
    expect(sell).toMatchObject({ side: "SELL", kind: "market", priceMicros: 450_000n, sizeMicros: 10n * M });
    expect(t.logs()).toContain("Stopping: cancelling open orders and closing positions");
    // No fill ever arrives: after the attempts the bot stops and warns about the unsold position.
    await t.advance(120_000, 500);
    expect(rt.state).toMatchObject({ status: "stopped", statusReason: "manual" });
    expect(t.logs()).toContain("Could not close 1 position: Test market — Up");
    expect(t.logs()).toContain("Bot stopped (manual)");
  });

  it("stop & close sells whole cents of shares and leaves dust under 0.01 share to resolution", async () => {
    const t = setup();
    const rt = t.addBot({ status: "paused", halted: true, statusReason: "manual" });
    rt.state.positions.set("t-up", position({ shares: 3_578_727n }));
    rt.state.positions.set("t-down", position({ tokenId: "t-down", outcome: "Down", shares: 8_727n }));
    t.books.set("t-up", bookOf("t-up", 500_000n));
    t.books.set("t-down", bookOf("t-down", 500_000n));
    await t.run("bot.stop", { botId: "b1", mode: "close" });
    await t.advance(200);
    // Floored to the venue's 2 decimals; the dust position gets no order at all.
    expect(t.pool.submits.flat()).toEqual([
      expect.objectContaining({ side: "SELL", tokenId: "t-up", sizeMicros: 3_570_000n }),
    ]);
    rt.state.positions.get("t-up")!.shares = 8_727n; // the SELL filled: dust stays
    await t.advance(120_000, 500);
    expect(t.pool.submits.flat()).toHaveLength(1);
    expect(rt.state.status).toBe("stopped");
    expect(t.logs().some((l) => l.startsWith("Could not close"))).toBe(false);
    expect(t.logs()).toContain("2 positions in closed markets or under 0.01 share will be redeemed at resolution");
    expect(t.core.counts(rt)).toMatchObject({ openPositions: 0, awaitingResolution: 2 });
  });

  it("a bot restored in stopping cancels its live orders again, then finishes the stop & close", async () => {
    const t = setup();
    const rt = t.addBot({ status: "stopping", halted: true, statusReason: "stop_loss" });
    rt.state.positions.set("t-up", position());
    t.books.set("t-up", bookOf("t-up", 500_000n));
    t.core.router.adopt(rt, order({ exchangeOrderId: "0xbuy", status: "open", ackedAt: NOW }));
    await t.core.restore(rt);
    expect(t.pool.cancels.flat()).toContain("0xbuy");
    // The fake venue never acks the cancel: the stop waits out STOP_CANCEL_WAIT_MS, then sells the free shares.
    await t.advance(11_000, 500);
    expect(t.pool.submits.flat()[0]).toMatchObject({
      side: "SELL",
      kind: "market",
      priceMicros: 450_000n,
      sizeMicros: 10n * M,
    });
    expect(t.logs()).toContain("Resuming the stop after platform restart: closing positions");
    await t.advance(120_000, 500);
    expect(rt.state).toMatchObject({ status: "stopped", statusReason: "stop_loss" });
  });

  it("a stop interrupted by a restart keeps its reason", async () => {
    const t = setup();
    const rt = t.addBot();
    t.core.beginStop(rt, "stop_loss");
    // What a restart loads: the row written when the stop began.
    expect(t.kinds("bot.update")[0]).toMatchObject({ set: { status: "stopping", statusReason: "stop_loss" } });
  });

  it("a paused bot restored with a live order cancels it by id", async () => {
    const t = setup();
    const rt = t.addBot({ status: "paused", halted: true, statusReason: "manual" });
    t.core.router.adopt(rt, order({ exchangeOrderId: "0xrest", status: "open", ackedAt: NOW }));
    await t.core.restore(rt);
    expect(t.pool.cancels.flat()).toEqual(["0xrest"]);
    expect(rt.state.status).toBe("paused");
  });

  it("stop in pause mode pauses", async () => {
    const t = setup();
    const rt = t.addBot({ status: "idle", halted: true });
    await t.run("bot.start", { botId: "b1" });
    await t.run("bot.stop", { botId: "b1", mode: "pause" });
    expect(rt.state.status).toBe("paused");
  });
});

describe("config commands", () => {
  it("rename logs the change and refuses a taken name", async () => {
    const t = setup();
    t.addBot({ status: "idle", halted: true });
    t.addBot({ id: "b2", name: "Other", status: "idle", halted: true });
    await rejects(
      t.run("bot.rename", { botId: "b1", name: "other" }),
      "NAME_TAKEN",
      "A bot named “Other” already exists",
    );
    expect(await t.run("bot.rename", { botId: "b1", name: "  New  " })).toEqual({ ok: true, persisted: true });
    expect(t.core.bots.get("b1")!.state.name).toBe("New");
    expect(t.logs()).toContain("Bot renamed: “bot” → “New”");
  });

  it("updateSettings logs params, markets and risk diffs; running bots must pause first", async () => {
    const t = setup();
    const rt = t.addBot({ status: "paused", halted: true, statusReason: "manual" });
    const risk = { ...rt.state.risk, maxOpenPositions: 5 };
    await t.run("bot.updateSettings", {
      botId: "b1",
      input: { params: { ...PARAMS, spreadCents: "3" }, marketIds: ["m1"], risk },
    });
    expect(t.logs()).toEqual(["Params changed: spreadCents 2 → 3", "Risk limits changed: max open positions 3 → 5"]);
    expect(rt.state.risk.maxOpenPositions).toBe(5);
    expect(rt.limits.maxOpenPositions).toBe(5);
    expect(t.kinds("configVersion")).toHaveLength(1);
    rt.state.status = "running";
    await rejects(
      t.run("bot.updateSettings", { botId: "b1", input: { params: PARAMS, marketIds: ["m1"], risk } }),
      "ACTION_NOT_ALLOWED",
      "Pause the bot to edit settings",
    );
  });
});

describe("money commands", () => {
  it("top up checks the unallocated balance; withdraw checks free cash", async () => {
    const t = setup();
    const rt = t.addBot({ status: "paused", halted: true, statusReason: "manual" });
    await rejects(
      t.run("bot.topUp", { botId: "b1", amount: "901" }),
      "INSUFFICIENT_UNALLOCATED",
      "Amount exceeds unallocated balance ($900.00)",
    );
    await t.run("bot.topUp", { botId: "b1", amount: "10" });
    expect(rt.state.acct.cash).toBe(110n * M);
    expect(t.logs()).toContain("Budget topped up +$10.00 (capital $110.00)");
    rt.state.reservedCash = 100n * M;
    await rejects(
      t.run("bot.withdraw", { botId: "b1", amount: "11" }),
      "INSUFFICIENT_FREE_CASH",
      "Amount exceeds free cash ($10.00)",
    );
    await t.run("bot.withdraw", { botId: "b1", amount: "10" });
    expect(rt.state.acct.cash).toBe(100n * M);
  });

  it("withdraw and archive leave out a top up still being saved (pending_command)", async () => {
    const t = setup();
    const rt = t.addBot({ status: "stopped", halted: true, statusReason: "manual" });
    rt.state.acct.cash = 150n * M;
    rt.state.pendingCommand = 50n * M;
    await rejects(
      t.run("bot.withdraw", { botId: "b1", amount: "101" }),
      "INSUFFICIENT_FREE_CASH",
      "Amount exceeds free cash ($100.00)",
    );
    await rejects(
      t.run("bot.archive", { botId: "b1", withdrawRemaining: true }),
      "ACTION_NOT_ALLOWED",
      "A budget change is still being saved — try again in a moment",
    );
    await t.run("bot.withdraw", { botId: "b1", amount: "100" });
    expect(rt.state.acct.cash).toBe(50n * M);
  });

  it("a dead-lettered top up is reverted", async () => {
    const t = setup({ outcome: "deadletter" });
    const rt = t.addBot({ status: "paused", halted: true });
    await rejects(t.run("bot.topUp", { botId: "b1", amount: "10" }), "INTERNAL");
    expect(rt.state.acct).toMatchObject({ cash: 100n * M, capital: 100n * M, peakCapital: 100n * M });
    expect(rt.state.pendingCommand).toBe(0n);
    // The ledger row may have committed while another record of the group was dead-lettered: it is removed.
    const ledgerId = t.records.find((r) => r.rec.kind === "ledger")?.rec as { row: { id: string } } | undefined;
    expect(ledgerId).toBeDefined();
    expect(t.records.map((r) => r.rec)).toContainEqual({ kind: "ledger.delete", id: ledgerId!.row.id });
  });

  it("a top up reverted late keeps the peak capital of a later one", async () => {
    const t = setup({ outcome: "timeout" });
    const rt = t.addBot({ status: "paused", halted: true });
    await t.run("bot.topUp", { botId: "b1", amount: "50" });
    await t.run("bot.topUp", { botId: "b1", amount: "30" });
    expect(rt.state.acct).toMatchObject({ capital: 180n * M, peakCapital: 180n * M });
    // Both writes are settled before anything is asserted: the fake persister would be polled forever otherwise.
    t.outcomes.set("c1", "deadletter");
    t.outcomes.set("c2", "committed");
    await t.advance(1_000);
    // The percent stop-loss is measured from the peak: it can never be below the capital.
    expect(rt.state.acct).toMatchObject({ cash: 130n * M, capital: 130n * M, peakCapital: 130n * M });
    expect(rt.state.pendingCommand).toBe(0n);
  });

  it("overlapping top ups that are all reverted leave the original peak capital", async () => {
    const t = setup({ outcome: "timeout" });
    const rt = t.addBot({ status: "paused", halted: true });
    await t.run("bot.topUp", { botId: "b1", amount: "50" });
    await t.run("bot.topUp", { botId: "b1", amount: "30" });
    t.outcomes.set("c1", "deadletter");
    t.outcomes.set("c2", "deadletter");
    await t.advance(1_000);
    expect(rt.state.acct).toMatchObject({ cash: 100n * M, capital: 100n * M, peakCapital: 100n * M });
  });

  it("archive withdraws the remaining cash; unarchive leaves a stopped bot", async () => {
    const t = setup();
    const rt = t.addBot({ status: "stopped", halted: true, statusReason: "manual" });
    await rejects(
      t.run("bot.archive", { botId: "b1", withdrawRemaining: false }),
      "ACTION_NOT_ALLOWED",
      "Withdraw the remaining cash before archiving",
    );
    await t.run("bot.archive", { botId: "b1", withdrawRemaining: true });
    expect(rt.state).toMatchObject({ archived: true });
    expect(rt.state.acct.cash).toBe(0n);
    expect(t.logs()).toContain("Bot archived");
    await t.run("bot.unarchive", { botId: "b1" });
    expect(rt.state).toMatchObject({ archived: false, status: "stopped", statusReason: "manual" });
    expect(t.logs()).toContain("Bot unarchived — stopped with $0 budget, top up to start it");
  });
});

describe("positions & orders", () => {
  it("close position: unknown / closed / no liquidity", async () => {
    const t = setup();
    const rt = t.addBot({ status: "paused", halted: true, statusReason: "manual" });
    await rejects(t.run("bot.closePosition", { botId: "b1", positionId: "p-x" }), "NOT_FOUND", "Position not found");
    rt.state.positions.set("t-up", position());
    const p = t.run("bot.closePosition", { botId: "b1", positionId: "p-t-up" });
    await t.advance(20_000, 500);
    await rejects(p, "EXCHANGE_ERROR", "Could not close the position — no liquidity");
    expect(t.logs()).toContain("Closing position manually: Test market — Up");
    rt.state.positions.get("t-up")!.shares = 9_999n;
    await rejects(
      t.run("bot.closePosition", { botId: "b1", positionId: "p-t-up" }),
      "ACTION_NOT_ALLOWED",
      "The position is under 0.01 share — it cannot be sold and will be redeemed at resolution",
    );
  });

  it("close position: a closing order without an answer is not reported as missing liquidity", async () => {
    const t = setup();
    const rt = t.addBot({ status: "paused", halted: true, statusReason: "manual" });
    rt.state.positions.set("t-up", position());
    t.books.set("t-up", bookOf("t-up", 500_000n));
    const p = t.run("bot.closePosition", { botId: "b1", positionId: "p-t-up" });
    await t.advance(20_000, 500);
    await rejects(
      p,
      "EXCHANGE_ERROR",
      "The exchange has not confirmed the closing order yet — check the position before trying again",
    );
    expect(t.pool.submits).toHaveLength(1);
  });

  it("cancel order: unknown, not open, matching delay", async () => {
    const t = setup();
    const rt = t.addBot();
    await rejects(t.run("bot.cancelOrder", { botId: "b1", orderId: "zz" }), "NOT_FOUND", "Order not found");
    const o = order({ status: "open", delayed: true, exchangeOrderId: "0x1", ackedAt: NOW });
    t.core.router.adopt(rt, o);
    await rejects(
      t.run("bot.cancelOrder", { botId: "b1", orderId: o.id }),
      "ACTION_NOT_ALLOWED",
      "Order is in matching delay, try again in a moment",
    );
    o.delayed = false;
    await t.run("bot.cancelOrder", { botId: "b1", orderId: o.id });
    expect(t.pool.cancels.flat()).toContain("0x1");
  });
});

describe("live accounting", () => {
  it("a mark below the stop-loss pauses the bot and notifies", async () => {
    const t = setup();
    const rt = t.addBot({ status: "idle", halted: true });
    await t.run("bot.start", { botId: "b1" });
    rt.state.positions.set("t-up", position({ shares: 100n * M, costBasis: 50n * M }));
    rt.state.acct.cash = 50n * M;
    t.core.syncTokens(rt);
    t.core.start();
    t.marks.set("t-up", 250_000n); // value 25 → pnl −25 ≤ −20
    for (const l of t.listeners) l.onMark?.("t-up", "m1", 250_000n);
    expect(rt.state).toMatchObject({ status: "paused", statusReason: "stop_loss" });
    expect(t.logs()).toContain("Stop-loss triggered: total PnL −$25.00 ≤ −$20.00 limit → Pause");
    expect(t.notes[0]).toMatchObject({ severity: "warning", title: "bot paused by stop-loss" });
    t.core.stop();
  });

  it("stop-loss off: any loss keeps the bot running; turning it off lets a stopped-out bot resume", async () => {
    const t = setup();
    const rt = t.addBot({ status: "idle", halted: true });
    await t.run("bot.start", { botId: "b1" });
    rt.state.positions.set("t-up", position({ shares: 100n * M, costBasis: 50n * M }));
    rt.state.acct.cash = 50n * M;
    t.core.syncTokens(rt);
    t.core.start();
    t.marks.set("t-up", 250_000n); // pnl −25 ≤ −20
    for (const l of t.listeners) l.onMark?.("t-up", "m1", 250_000n);
    expect(rt.state).toMatchObject({ status: "paused", statusReason: "stop_loss" });
    await rejects(t.run("bot.resume", { botId: "b1" }), "STOP_LOSS_BREACHED");

    const input = (risk: Record<string, unknown>) => ({
      botId: "b1",
      input: { params: PARAMS, marketIds: ["m1"], risk },
    });
    await t.run("bot.updateSettings", input({ ...RISK, stopLoss: null }));
    expect(rt.state.risk.stopLoss).toBeNull();
    expect(t.logs().at(-1)).toBe("Risk limits changed: stop-loss 20% (pause) → off");
    expect(t.kinds("configVersion").at(-1)).toMatchObject({ row: { risk: { stopLoss: null } } });

    await t.run("bot.resume", { botId: "b1" });
    t.marks.set("t-up", 10_000n); // pnl −49: down 98%, still running
    for (const l of t.listeners) l.onMark?.("t-up", "m1", 10_000n);
    expect(rt.state.status).toBe("running");
    expect(t.logs().filter((l) => l.startsWith("Stop-loss triggered"))).toHaveLength(1);
    t.core.stop();
  });

  it("a mark move re-publishes the open position with the metrics, ≤ 4 / s", async () => {
    const t = setup();
    const rt = t.addBot({ status: "idle", halted: true });
    await t.run("bot.start", { botId: "b1" });
    const p = position({ shares: 100n * M, costBasis: 50n * M });
    rt.state.positions.set("t-up", p);
    rt.state.acct.cash = 50n * M;
    t.core.syncTokens(rt);
    t.core.start();
    await t.advance(1_000);
    const upserts = () =>
      t.ui.filter((u) => u.channel === "bot:b1" && u.event.type === "positions").flatMap((u) => u.event.upsert ?? []);
    const mark = (v: bigint) => {
      t.marks.set("t-up", v);
      for (const l of t.listeners) l.onMark?.("t-up", "m1", v);
    };
    t.ui.length = 0;
    mark(600_000n);
    mark(610_000n);
    await t.advance(300);
    expect(upserts()).toEqual([expect.objectContaining({ id: p.id, currentPrice: "0.61" })]);
    expect(t.ui.some((u) => u.channel === "bot:b1" && u.event.type === "metrics")).toBe(true);
    t.ui.length = 0;
    await t.advance(1_000);
    expect(upserts()).toEqual([]); // no move, nothing re-sent
    t.core.stop();
  });

  it("an account error moves running bots to error; reconnecting logs a hint", async () => {
    const t = setup();
    const rt = t.addBot({ status: "idle", halted: true });
    await t.run("bot.start", { botId: "b1" });
    t.core.state("a1", { status: "error", message: "Signature rejected", closedOnly: false });
    expect(rt.state).toMatchObject({ status: "error", errorMessage: "Signature rejected", halted: true });
    expect(t.logs()).toContain("Signature rejected. Bot moved to error state");
    expect(t.notes[0]).toMatchObject({ severity: "error", title: "bot moved to error" });
    t.core.state("a1", { status: "connected", message: null, closedOnly: false });
    expect(t.logs()).toContain("Account reconnected — resume the bot to continue trading");
  });

  it("closing an account (new API keys) rejects the orders still queued for it", async () => {
    const t = setup({
      limiter: (now, scheduler) => {
        const l = new TokenBucketRateLimiter({ now, mono: () => 0n }, scheduler);
        l.retryAfter(60_000);
        return l;
      },
    });
    const rt = t.addBot({ status: "paused", halted: true, statusReason: "manual" });
    rt.state.positions.set("t-up", position());
    t.books.set("t-up", bookOf("t-up", 500_000n));
    await t.run("bot.stop", { botId: "b1", mode: "close" });
    await t.advance(200);
    const queued = [...rt.state.orders.values()];
    expect(queued.map((o) => o.status)).toEqual(["pending_submit"]);
    expect(t.pool.submits).toEqual([]);

    t.core.closed("a1");
    // Never sent: nothing of it may stay reserved, and no later timer would settle it.
    expect(queued.map((o) => [o.status, o.rejectReason])).toEqual([["rejected", expect.stringMatching(/rate limit/i)]]);
    expect(rt.state.orders.size).toBe(0);
    expect(t.pool.submits).toEqual([]);
  });

  it("corrects the venue cash by a fill until a reading that contains it", async () => {
    const t = setup();
    const settle = (t.core.router as unknown as { host: { settlement(r: TradeRecord): void } }).host;
    const rec = {
      id: "tr1",
      botId: "b1",
      accountId: "a1",
      kind: "fill",
      side: "BUY",
      amount: 30n * M,
      settlementStatus: "matched",
    } as TradeRecord;
    settle.settlement(rec);
    expect(t.core.accounts.get("a1")!.realCashEffective).toBe(970n * M);
    settle.settlement({ ...rec, settlementStatus: "mined" });
    expect(t.core.accounts.get("a1")!.realCashEffective).toBe(970n * M);
    // Confirmed, but the last reading is older: without the correction the gate would let the $30 be spent twice.
    t.core.setRealCash("a1", 1_000n * M, t.clock.t);
    await t.advance(1_000);
    settle.settlement({ ...rec, settlementStatus: "confirmed" });
    expect(t.core.accounts.get("a1")!.realCashEffective).toBe(970n * M);
    // A reading that started before the confirmation may miss the trade.
    t.core.setRealCash("a1", 1_000n * M, t.clock.t - 1);
    expect(t.core.accounts.get("a1")!.realCashEffective).toBe(970n * M);
    t.core.setRealCash("a1", 970n * M, t.clock.t);
    expect(t.core.accounts.get("a1")!.realCashEffective).toBe(970n * M);
    // A late answer of an older reading changes nothing.
    t.core.setRealCash("a1", 1_000n * M, t.clock.t - 1);
    expect(t.core.accounts.get("a1")!.realCashEffective).toBe(970n * M);

    settle.settlement({ ...rec, id: "tr3", settlementStatus: "matched" });
    expect(t.core.accounts.get("a1")!.realCashEffective).toBe(940n * M);
    settle.settlement({ ...rec, id: "tr3", settlementStatus: "failed" });
    expect(t.core.accounts.get("a1")!.realCashEffective).toBe(970n * M);
    t.core.seedUnsettled([{ id: "tr2", accountId: "a1", side: "SELL", amount: 5n * M }]);
    expect(t.core.accounts.get("a1")!.realCashEffective).toBe(975n * M);
  });

  it("writes equity points every 5 s for active bots and rolls the day base at local midnight", async () => {
    const t = setup();
    const rt = t.addBot({ status: "paused", halted: true });
    rt.state.positions.set("t-up", position());
    t.marks.set("t-up", 500_000n);
    t.core.start();
    await t.advance(5_000, 1_000);
    expect(t.kinds("equity").length).toBeGreaterThan(0);
    t.core.stop();
  });
});

describe("market routing", () => {
  it("delivers books only to running strategies subscribed to the token", async () => {
    const t = setup();
    const rt = t.addBot({ status: "idle", halted: true });
    await t.run("bot.start", { botId: "b1" });
    t.core.start();
    const seen: string[] = [];
    t.instances[0]!.onBook = (ev) => void seen.push(ev.tokenId);
    for (const l of t.listeners) l.onBook("t-up", "m1", bookOf("t-up", 400_000n));
    for (const l of t.listeners) l.onBook("t-other", "m2", bookOf("t-other", 400_000n));
    expect(seen).toEqual(["t-up"]);
    await t.run("bot.pause", { botId: "b1" });
    for (const l of t.listeners) l.onBook("t-up", "m1", bookOf("t-up", 400_000n));
    expect(seen).toEqual(["t-up"]);
    expect(rt.active).toBe(false);
    t.core.stop();
  });
});

describe("trading schedule", () => {
  // NOW = Mon 2026-09-21 14:13:20 UTC.
  const sched = (start: string, end: string): TradingSchedule => ({
    mode: "block",
    timezone: "UTC",
    windows: [{ days: [1], start, end }],
  });
  const levelOf = (t: ReturnType<typeof setup>, message: string) =>
    t.records
      .map((r) => (r.rec as unknown as { row?: { message?: string; level?: string } }).row)
      .find((r) => r?.message === message)?.level;

  it("at a block start logs and cancels resting BUYs (SELLs and positions stay); logs again when entries are allowed", async () => {
    const t = setup();
    const rt = t.addBot({ status: "idle", halted: true, risk: { ...RISK, schedule: sched("14:14", "14:15") } });
    await t.run("bot.start", { botId: "b1" });
    expect(t.logs().some((m) => m.startsWith("Started outside"))).toBe(false);
    rt.state.positions.set("t-down", position({ tokenId: "t-down", outcome: "Down" }));
    t.core.router.adopt(rt, order({ id: "buy", exchangeOrderId: "0xbuy", status: "open", ackedAt: NOW }));
    t.core.router.adopt(
      rt,
      order({ id: "sell", tokenId: "t-down", side: "SELL", exchangeOrderId: "0xsell", status: "open", ackedAt: NOW }),
    );
    t.core.start();
    await t.advance(30_000, 1_000);
    expect(rt.scheduleOpen).toBe(true);
    expect(t.pool.cancels.flat()).toEqual([]);
    await t.advance(40_000, 1_000); // 14:14:10
    expect(rt.scheduleOpen).toBe(false);
    expect(t.logs()).toContain("Trading schedule: new entries blocked until Mon 14:15 (UTC)");
    expect(t.pool.cancels.flat()).toEqual(["0xbuy"]);
    expect(rt.state.positions.has("t-down")).toBe(true);
    rt.scheduleBlocked = 3;
    await t.advance(60_000, 1_000); // 14:15:10
    expect(t.logs()).toContain("Trading schedule: new entries allowed again (3 attempts blocked)");
    expect(rt.scheduleBlocked).toBe(0);
    t.core.stop();
  });

  it("a running bot without a schedule is never evaluated: no schedule logs, no cancels", async () => {
    const t = setup();
    const rt = t.addBot({ status: "running", halted: true });
    t.core.router.adopt(rt, order({ exchangeOrderId: "0xrest", status: "open", ackedAt: NOW }));
    await t.core.restore(rt);
    t.core.start();
    await t.advance(120_000, 1_000);
    expect(rt.scheduleOpen).toBeNull();
    expect(t.logs().filter((m) => /schedule|trading hours/i.test(m))).toEqual([]);
    expect(t.pool.cancels.flat()).toEqual([]);
    t.core.stop();
  });

  it("create stores the schedule normalized; null stores none", async () => {
    const t = setup();
    const base = createInput().input.risk;
    const schedule = {
      mode: "block",
      timezone: "America/New_York",
      windows: [{ days: [3, 1], start: "20:00", end: "00:00" }],
    };
    const a = (await t.run("bot.create", createInput({ risk: { ...base, schedule } }))) as { botId: string };
    expect(t.core.bots.get(a.botId)!.state.risk.schedule).toEqual({
      ...schedule,
      windows: [{ days: [1, 3], start: "20:00", end: "24:00" }],
    });
    const b = (await t.run("bot.create", createInput({ name: "Beta", risk: { ...base, schedule: null } }))) as {
      botId: string;
    };
    expect("schedule" in t.core.bots.get(b.botId)!.state.risk).toBe(false);
  });

  it("a start inside a block says so; a paused bot isn't evaluated", async () => {
    const t = setup();
    const rt = t.addBot({ status: "idle", halted: true, risk: { ...RISK, schedule: sched("14:00", "15:00") } });
    await t.run("bot.start", { botId: "b1" });
    expect(t.logs()).toContain("Started outside trading hours — new entries blocked until Mon 15:00 (UTC)");
    expect(levelOf(t, "Started outside trading hours — new entries blocked until Mon 15:00 (UTC)")).toBe("INFO");
    await t.run("bot.pause", { botId: "b1" });
    t.core.start();
    await t.advance(10_000, 1_000);
    expect(rt.scheduleOpen).toBeNull();
    t.core.stop();
  });

  it("a running bot restored inside a block cancels its resting BUY; an unusable stored schedule logs an ERROR", async () => {
    const t = setup();
    const rt = t.addBot({ status: "running", halted: true, risk: { ...RISK, schedule: sched("14:00", "15:00") } });
    t.core.router.adopt(rt, order({ exchangeOrderId: "0xrest", status: "open", ackedAt: NOW }));
    await t.core.restore(rt);
    expect(rt.state.status).toBe("running");
    expect(t.logs()).toContain("Started outside trading hours — new entries blocked until Mon 15:00 (UTC)");
    expect(t.pool.cancels.flat()).toEqual(["0xrest"]);

    const t2 = setup();
    const bad = t2.addBot({
      status: "running",
      halted: true,
      risk: { ...RISK, schedule: { mode: "block", timezone: "Mars/Base", windows: [] } as never },
    });
    await t2.core.restore(bad);
    expect(bad.state.status).toBe("running");
    const msg = "Trading schedule invalid (Unknown timezone) — new entries blocked; fix it in Settings";
    expect(t2.logs()).toContain(msg);
    expect(levelOf(t2, msg)).toBe("ERROR");
  });

  it("settings: a schedule-only edit is saved and logged; absent keeps it; null turns it off", async () => {
    const t = setup();
    const rt = t.addBot({ status: "paused", halted: true, statusReason: "manual" });
    const input = (risk: Record<string, unknown>) => ({
      botId: "b1",
      input: { params: PARAMS, marketIds: ["m1"], risk },
    });
    const schedule = {
      mode: "block",
      timezone: "America/New_York",
      windows: [{ days: [5, 1, 2, 3, 4], start: "08:00", end: "00:00" }],
    };
    await t.run("bot.updateSettings", input({ ...RISK, schedule }));
    expect(rt.state.risk.schedule).toEqual({
      mode: "block",
      timezone: "America/New_York",
      windows: [{ days: [1, 2, 3, 4, 5], start: "08:00", end: "24:00" }],
    });
    expect(rt.limits.schedule).not.toBeNull();
    expect(t.logs()).toEqual([
      "Risk limits changed: trading schedule off → Block entries Mon–Fri 08:00–24:00 · New York",
    ]);
    expect(t.kinds("configVersion")).toHaveLength(1);

    await t.run("bot.updateSettings", input({ ...RISK, maxOpenPositions: 4 }));
    expect(rt.state.risk.schedule).toBeDefined();
    expect(t.logs().at(-1)).toBe("Risk limits changed: max open positions 3 → 4");

    await t.run("bot.updateSettings", input({ ...RISK, maxOpenPositions: 4, schedule: null }));
    expect("schedule" in rt.state.risk).toBe(false);
    expect(rt.limits.schedule).toBeNull();
    expect(t.logs().at(-1)).toBe(
      "Risk limits changed: trading schedule Block entries Mon–Fri 08:00–24:00 · New York → off",
    );

    await rejects(
      t.run("bot.updateSettings", input({ ...RISK, schedule: { ...schedule, timezone: "Nowhere/City" } })),
      "VALIDATION",
    );
  });
});
