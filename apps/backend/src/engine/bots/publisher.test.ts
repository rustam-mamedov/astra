import type { BotMetrics, Order, Position } from "@astra/shared";
import { afterEach, describe, expect, it } from "vitest";
import { Scheduler } from "../core/clock.js";
import { METRICS_INTERVAL_MS, UI_DELTA_MS, UI_FLUSH_MS, UiPublisher, type UiSource } from "./publisher.js";

describe("UiPublisher timing (deltas right away, metrics ≤ 4/s)", () => {
  const clock = { t: 1_000_000 };
  const scheduler = new Scheduler({ now: () => clock.t, mono: () => 0n });
  const sent: string[] = [];
  const source: UiSource = {
    bot: () => undefined,
    metrics: () => ({}) as BotMetrics,
    order: (_b, id) => ({ id }) as Order,
    position: () => undefined,
    cash: () => null,
  };
  const ui = new UiPublisher(
    { publish: async (ch, e) => void sent.push(`${ch}:${e.type}`) },
    source,
    null,
    scheduler,
    () => clock.t,
  );
  const advance = (ms: number) => {
    clock.t += ms;
    scheduler.runDue();
  };

  afterEach(() => scheduler.stop());

  it("a delta goes out UI_DELTA_MS after its first mark, not on the UI_FLUSH_MS tick", () => {
    ui.start();
    advance(METRICS_INTERVAL_MS);
    ui.order("b1", "o1");
    ui.order("b1", "o2");
    ui.metrics("b1");
    advance(UI_DELTA_MS - 1);
    expect(sent).toEqual([]);
    advance(1);
    // One coalesced `orders` upsert; metrics were published on this flush only because the interval had passed.
    expect(sent).toEqual(["bot:b1:orders", "bot:b1:metrics"]);
    sent.length = 0;
    ui.metrics("b1");
    ui.order("b1", "o3");
    advance(UI_DELTA_MS);
    // The metrics wait for their interval, the delta does not.
    expect(sent).toEqual(["bot:b1:orders"]);
    advance(UI_FLUSH_MS * 3);
    expect(sent).toEqual(["bot:b1:orders", "bot:b1:metrics"]);
  });
});

describe("UiPublisher — marked positions", () => {
  const clock = { t: 1_000_000 };
  const scheduler = new Scheduler({ now: () => clock.t, mono: () => 0n });
  afterEach(() => scheduler.stop());

  it("a moved mark re-publishes the position with the metrics; a delta of it in between takes it", () => {
    const sent: string[] = [];
    const source: UiSource = {
      bot: () => undefined,
      metrics: () => ({}) as BotMetrics,
      order: () => undefined,
      position: (_b, id) => ({ id }) as Position,
      cash: () => null,
    };
    const ui = new UiPublisher(
      {
        publish: async (ch, e) =>
          void sent.push(
            `${ch}:${e.type}:${((e as { upsert?: { id: string }[] }).upsert ?? []).map((p) => p.id).join(",")}`,
          ),
      },
      source,
      null,
      scheduler,
      () => clock.t,
    );
    const advance = (ms: number) => {
      clock.t += ms;
      scheduler.runDue();
    };
    ui.start();
    advance(METRICS_INTERVAL_MS);
    ui.metrics("b1");
    ui.positionMark("b1", "p1");
    ui.positionMark("b1", "p1");
    advance(UI_FLUSH_MS);
    expect(sent).toEqual(["bot:b1:positions:p1", "bot:b1:metrics:"]);
    sent.length = 0;
    ui.metrics("b1");
    ui.positionMark("b1", "p1");
    ui.positionMark("b1", "p2");
    ui.position("b1", "p1");
    advance(UI_DELTA_MS);
    // The fill's delta carries p1 at once; p2 waits for the metrics interval.
    expect(sent).toEqual(["bot:b1:positions:p1"]);
    advance(METRICS_INTERVAL_MS);
    expect(sent).toEqual(["bot:b1:positions:p1", "bot:b1:positions:p2", "bot:b1:metrics:"]);
  });
});

describe("UiPublisher — paper lane", () => {
  const clock = { t: 1_000_000 };
  const scheduler = new Scheduler({ now: () => clock.t, mono: () => 0n });
  afterEach(() => scheduler.stop());

  it("a paper bot's and a paper account's events are built in the lane, once per bot; live ones right away", async () => {
    const sent: string[] = [];
    const queued: (() => void)[] = [];
    const lane = { run: (fn: () => void) => void queued.push(fn) };
    const source: UiSource = {
      bot: () => undefined,
      metrics: () => ({}) as BotMetrics,
      order: (_b, id) => ({ id }) as Order,
      position: () => undefined,
      cash: () => null,
      account: (id) => ({ id }) as never,
    };
    const ui = new UiPublisher(
      { publish: async (ch, e) => void sent.push(`${ch}:${e.type}`) },
      source,
      null,
      scheduler,
      () => clock.t,
      undefined,
      {
        bot: (id) => (id.startsWith("p") ? lane : undefined),
        account: (id) => (id.startsWith("p") ? lane : undefined),
      },
    );
    ui.order("live", "o1");
    ui.order("paper", "o2");
    ui.account("paperAcc");
    ui.flush();
    ui.order("paper", "o3");
    ui.flush();
    expect(sent).toEqual(["bot:live:orders"]);
    // One task for the bot (the second flush found it queued) and one for the account.
    expect(queued).toHaveLength(2);
    for (const fn of queued.splice(0)) fn();
    await Promise.resolve();
    expect(sent).toEqual(["bot:live:orders", "bot:paper:orders", "account:paperAcc:account"]);
    // `force` (stop) publishes the paper bots right away.
    ui.order("paper", "o4");
    ui.stop();
    expect(queued).toHaveLength(0);
    expect(sent.at(-1)).toBe("bot:paper:orders");
  });
});

describe("UiPublisher — one Redis write per flush", () => {
  const clock = { t: 1_000_000 };
  const scheduler = new Scheduler({ now: () => clock.t, mono: () => 0n });
  afterEach(() => scheduler.stop());

  it("the events of a flush, and of the lane tasks of a slice, go out together, in order", async () => {
    const calls: string[][] = [];
    const queued: (() => void)[] = [];
    const lane = { run: (fn: () => void) => void queued.push(fn) };
    const source: UiSource = {
      bot: () => undefined,
      metrics: () => ({}) as BotMetrics,
      order: (_b, id) => ({ id }) as Order,
      position: () => undefined,
      cash: () => null,
      account: (id) => ({ id }) as never,
    };
    const sink = {
      publish: async (ch: string, e: { type: string }) => void calls.push([`${ch}:${e.type}`]),
      publishMany: async (items: readonly (readonly [string, { type: string }])[]) =>
        void calls.push(items.map(([ch, e]) => `${ch}:${e.type}`)),
    };
    const ui = new UiPublisher(sink, source, null, scheduler, () => clock.t, undefined, {
      bot: (id) => (id.startsWith("p") ? lane : undefined),
      account: () => undefined,
    });
    ui.order("l1", "o1");
    ui.log("l1", { id: "x" } as never);
    ui.activity("l1", { id: "a1" } as never);
    ui.activity("l1", { id: "a2" } as never);
    ui.order("l2", "o2");
    ui.account("acc");
    ui.order("paper", "o3");
    ui.flush();
    // Activity items go one by one, with the bot's other events.
    expect(calls).toEqual([
      [
        "bot:l1:orders",
        "bot:l1:logs:logs",
        "activity:activity",
        "activity:activity",
        "bot:l2:orders",
        "account:acc:account",
      ],
    ]);
    ui.order("paper2", "o4");
    ui.activity("paper2", { id: "a3" } as never);
    ui.flush();
    // The lane tasks of one slice: their events go out together when the slice ends.
    for (const fn of queued.splice(0)) fn();
    expect(calls).toHaveLength(1);
    await Promise.resolve();
    expect(calls.at(-1)).toEqual(["bot:paper:orders", "bot:paper2:orders", "activity:activity"]);
  });
});
