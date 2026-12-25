/**
 * Latency budget from an engine event to the socket client: p50 ≤ 50 ms, p99 ≤ 250 ms, without the network (DEC-043).
 * Two Spread MM bots trade in sim while a socket.io client follows their channels, the logs and the account.
 *
 * What is measured: the whole engine buffer → Redis → api → socket.io → client path, all clocks being this process's.
 * - Start: the event happens in the engine. The `UiPublisher` dirty marks (`order`, `trade`, `log`, …) are wrapped; the
 *   first mark since the last publish of that channel and kind is the event's origin. Ledger / equity entries and
 *   activity items are published one by one, so theirs are queued.
 * - Hand-off: `EventPublisher.publish` and `publishMany` (a flush's events in one write) are wrapped to tie the origin
 *   to the published message; events published directly (notifications) start here.
 * - End: the socket receives the event. Either the publish or the receipt may be seen first (the publish promise
 *   resolves after the `EXEC` reply), so both are kept until the pair is complete.
 *
 * Delta events (`n` grows) are matched one to one by channel and seq and held to the budget. Snapshots (`metrics`) are
 * coalesced to 4/s by design, in the engine and again in the api; their delay from the first state change of the
 * delivered snapshot is reported, not gated. Every event received while measuring must pair with a publish.
 * `RT_LATENCY_MS` sets the measuring time, `RT_LATENCY_OUT` writes the numbers as JSON.
 */
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import type { Bot, RtEvent } from "@astra/shared";
import type { Socket } from "socket.io-client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { EventPublisher } from "../../src/bus/events.js";
import { UiPublisher } from "../../src/engine/bots/publisher.js";
import { connectSocket } from "../integration/helpers.js";
import { Client, mmInput, startStack, waitFor, type Stack } from "./harness.js";

const MEASURE_MS = Number(process.env["RT_LATENCY_MS"] ?? 30_000);
const BUDGET = { p50: 50, p99: 250 };

let st: Stack;
let c: Client;
let socket: Socket;
/** Origin, publish and receipt marks by `channel|epoch|n` (deltas) or by the snapshot's JSON (snapshots). */
const marks = new Map<string, { origin?: number; pub?: number; recv?: number; snapshot: boolean }>();
/** First dirty mark not yet published, by `channel|type`; ledger / equity keep one per entry. */
const pending = new Map<string, number>();
const queued = new Map<string, number[]>();
const delta = { engine: [] as number[], bus: [] as number[] };
const snapshot: number[] = [];
let measuring = false;
const restore: (() => void)[] = [];

const deltaKey = (e: RtEvent) => `${e.channel}|${e.seq.epoch}|${e.seq.n}`;
const isSnapshot = (e: RtEvent) => e.event.type === "metrics";
const keyOf = (e: RtEvent) => (isSnapshot(e) ? JSON.stringify(e) : deltaKey(e));

function mark(e: RtEvent, at: "pub" | "recv", t: number, origin?: number): void {
  const key = keyOf(e);
  const m = marks.get(key) ?? { snapshot: isSnapshot(e) };
  if (at === "pub") {
    m.pub = t;
    m.origin = origin ?? t;
  }
  // Only events delivered while measuring are counted; a publish is kept for a receipt that may follow.
  else if (measuring) m.recv = t;
  else return;
  marks.set(key, m);
}

/** Dirty marks of `UiPublisher`: which channel and event type each one ends up in. */
const DIRTY: Record<string, { channel: (id: string) => string; type: string; each?: boolean }> = {
  bot: { channel: (id) => `bot:${id}`, type: "bot" },
  metrics: { channel: (id) => `bot:${id}`, type: "metrics" },
  order: { channel: (id) => `bot:${id}`, type: "orders" },
  position: { channel: (id) => `bot:${id}`, type: "positions" },
  trade: { channel: (id) => `bot:${id}`, type: "trades" },
  ledger: { channel: (id) => `bot:${id}`, type: "ledger", each: true },
  equity: { channel: (id) => `bot:${id}`, type: "equity", each: true },
  log: { channel: (id) => `bot:${id}:logs`, type: "logs" },
  activity: { channel: () => "activity", type: "activity", each: true },
  account: { channel: (id) => `account:${id}`, type: "account" },
};

function dirty(key: string, each: boolean, t: number): void {
  if (each) queued.set(key, [...(queued.get(key) ?? []), t]);
  else if (!pending.has(key)) pending.set(key, t);
}

/** The origin of an event about to be published (`undefined`: not buffered by `UiPublisher`). */
function takeOrigin(channel: string, type: string): number | undefined {
  const key = `${channel}|${type}`;
  const q = queued.get(key);
  if (q) return q.shift();
  const t = pending.get(key);
  pending.delete(key);
  // A `bot` event carries the metrics: they count as published.
  if (type === "bot") pending.delete(`${channel}|metrics`);
  return t;
}

beforeAll(async () => {
  const proto = UiPublisher.prototype as unknown as Record<string, (id: string, ...rest: unknown[]) => void>;
  for (const [method, d] of Object.entries(DIRTY)) {
    const orig = proto[method]!;
    restore.push(() => (proto[method] = orig));
    proto[method] = function (this: UiPublisher, id: string, ...rest: unknown[]) {
      dirty(`${d.channel(id)}|${d.type}`, d.each === true, performance.now());
      orig.call(this, id, ...rest);
    };
  }
  // A flush that builds nothing for a mark (the order / bot is gone) publishes nothing: that origin is void.
  const flush = proto["flush"]! as unknown as (this: UiPublisher, force?: boolean) => void;
  restore.push(() => (proto["flush"] = flush as never));
  proto["flush"] = function (this: UiPublisher, force?: boolean) {
    const before = [...pending].filter(([key]) => !key.endsWith("|metrics"));
    flush.call(this, force);
    for (const [key, t] of before) if (pending.get(key) === t) pending.delete(key);
  } as never;
  const publish = EventPublisher.prototype.publish;
  vi.spyOn(EventPublisher.prototype, "publish").mockImplementation(async function (
    this: EventPublisher,
    channel,
    event,
  ) {
    const t = performance.now();
    const origin = takeOrigin(channel, event.type);
    const msg = await publish.call(this, channel, event);
    mark(msg as RtEvent, "pub", t, origin);
    return msg;
  });
  const publishMany = EventPublisher.prototype.publishMany;
  vi.spyOn(EventPublisher.prototype, "publishMany").mockImplementation(async function (this: EventPublisher, items) {
    const t = performance.now();
    const origins = items.map(([channel, event]) => takeOrigin(channel, event.type));
    const msgs = await publishMany.call(this, items);
    msgs.forEach((msg, i) => mark(msg as RtEvent, "pub", t, origins[i]));
    return msgs;
  });
  st = await startStack();
  c = new Client(st);
  socket = await connectSocket(st.api, { cookie: st.cookie });
  socket.on("event", (e: RtEvent) => mark(e, "recv", performance.now()));
});

afterAll(async () => {
  socket?.close();
  await st?.close();
  vi.restoreAllMocks();
  for (const r of restore) r();
});

function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] ?? Number.NaN;
}

const stats = (xs: number[]) => ({ n: xs.length, p50: pct(xs, 50), p99: pct(xs, 99), max: Math.max(...xs) });

it("engine events reach the socket within the latency budget", { timeout: MEASURE_MS + 150_000 }, async () => {
  const ids: string[] = [];
  for (const name of ["RT A", "RT B"]) {
    const r = await c.createBot(mmInput(st.accountId, name), true);
    expect(r.status).toBe(200);
    ids.push((r.body as Bot).id);
  }
  for (const channel of [
    ...ids.flatMap((id) => [`bot:${id}`, `bot:${id}:logs`]),
    `account:${st.accountId}`,
    "activity",
    "notifications",
  ]) {
    expect(await socket.emitWithAck("subscribe", { channel })).toHaveProperty("seq");
  }
  await waitFor(async () => {
    for (const id of ids) expect((await c.bot(id)).metrics.openOrders).toBeGreaterThan(0);
  }, 30_000);

  measuring = true;
  await new Promise((r) => setTimeout(r, MEASURE_MS));
  measuring = false;
  for (const id of ids) await c.ok("POST", `/bots/${id}/pause`, {});
  // Publishes of the last received events resolve after their `EXEC` reply.
  await new Promise((r) => setTimeout(r, 500));
  let unmatched = 0;
  for (const m of marks.values()) {
    if (m.recv === undefined) continue;
    if (m.pub === undefined || m.origin === undefined) unmatched++;
    else if (m.snapshot) snapshot.push(m.recv - m.origin);
    else {
      delta.engine.push(m.recv - m.origin);
      delta.bus.push(m.recv - m.pub);
    }
  }

  const result = {
    measuredMs: MEASURE_MS,
    delta: stats(delta.engine),
    deltaFromPublish: stats(delta.bus),
    snapshot: stats(snapshot),
    unmatched,
    budget: BUDGET,
  };
  console.info(`[rt-latency] ${JSON.stringify(result)}`);
  if (process.env["RT_LATENCY_OUT"])
    writeFileSync(process.env["RT_LATENCY_OUT"], `${JSON.stringify(result, null, 2)}\n`);

  expect(delta.engine.length).toBeGreaterThanOrEqual(50);
  expect(unmatched).toBe(0);
  expect(result.delta.p50).toBeLessThanOrEqual(BUDGET.p50);
  expect(result.delta.p99).toBeLessThanOrEqual(BUDGET.p99);
});
