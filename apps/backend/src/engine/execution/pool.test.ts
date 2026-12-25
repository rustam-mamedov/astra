import { chmod, readdir, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VenueError } from "../../venues/errors.js";
import { FakeClob } from "../../../test/fakes/fake-clob.js";
import type { ExecutionAccountKeys, ExecutionPool, SignedMsg, SubmitIntent, SubmitOutcome } from "../ports.js";
import { captureLogger, collect, execFixture, until, type ExecFixture } from "./__fixtures__/exec-fixture.js";
import { createExecutionPool, type ExecutionEnv } from "./index.js";
import { InlineExecutionPool } from "./inline.js";
import { paperJournalRoot, readJournal, readTail, workerDir, type JournalEntry } from "./journal.js";
import { executionSpinMs, executionWorkers, WorkerExecutionPool, type WorkerPoolOptions } from "./pool.js";

/**
 * `WorkerExecutionPool`: the same behaviour as inline across `postMessage`, sticky routing per
 * bot, crash recovery (respawn, re-seeded accounts, in-flight orders → `onWorkerLost`), janitor round trip.
 */

let fx: ExecFixture;
let log: ReturnType<typeof captureLogger>;
let pools: { close(): Promise<void> }[] = [];

beforeEach(async () => {
  fx = await execFixture();
  log = captureLogger();
});
afterEach(async () => {
  await Promise.all(pools.map((p) => p.close()));
  pools = [];
  await fx.stop();
});

async function workers(n: number, over: Partial<WorkerPoolOptions> = {}): Promise<WorkerExecutionPool> {
  const pool = new WorkerExecutionPool({
    workers: n,
    clobUrl: fx.fake.url,
    journalRoot: fx.root,
    keepAliveMs: 0,
    connections: 2,
    logger: log.logger,
    ...over,
  });
  pools.push(pool);
  await pool.start();
  pool.setAccount(fx.keys);
  return pool;
}

const submit = (pool: ExecutionPool, intents: SubmitIntent[]) => {
  const c = collect();
  pool.submit(intents, c.cb);
  return c;
};

const posted = () =>
  fx.fake.requests.filter((r) => r.method === "POST" && (r.path === "/order" || r.path === "/orders"));

async function journal(): Promise<(JournalEntry & { dir: number })[]> {
  const out: (JournalEntry & { dir: number })[] = [];
  for (let i = 0; i < 4; i++) for (const e of await readTail(workerDir(fx.root, i), 100)) out.push({ ...e, dir: i });
  return out;
}

/** The observable result of a scenario, free of salts / hashes / timings. */
function shape(events: string[], outcomes: SubmitOutcome[]): unknown {
  return {
    events: events.map((e) => e.replace(/co-\d+-\d+/, "co")),
    outcomes: outcomes.map((o) =>
      o.ok
        ? { ok: true, venueOk: o.result.ok, status: o.result.status, reason: o.result.error?.reason ?? null }
        : {
            ok: false,
            lost: o.lost,
            isVenueError: o.error instanceof VenueError,
            kind: o.error.kind,
            reason: o.error.reason,
            status: o.error.httpStatus,
          },
    ),
  };
}

describe("WorkerExecutionPool", { timeout: 30_000 }, () => {
  it("behaves like the inline pool (single, batch, timed out, lost, rejected, resend, prepare)", async () => {
    const run = async (pool: ExecutionPool): Promise<unknown[]> => {
      const out: unknown[] = [];
      const one = async (intents: SubmitIntent[]) => {
        const c = submit(pool, intents);
        const r = await c.result;
        out.push(shape(c.events, r.outcomes));
        return { c, r };
      };
      const { c: single } = await one([fx.intent()]);
      const req = posted().at(-1)!;
      out.push(JSON.parse(req.body!).order.salt === single.signed[0]!.salt);
      await one([fx.intent(), fx.intent({ priceMicros: 400_000n }), fx.intent({ accountId: "acc-2" })]);
      fx.fake.fail("POST /order", { status: 500, body: { error: "order timed out" } }, 2);
      await one([fx.intent()]);
      fx.fake.fail("POST /order", { destroy: true, accept: true });
      const lostIntent = fx.intent();
      await one([lostIntent]);
      const before = posted().length;
      const r = collect();
      pool.resend("acc-1", "bot-1", lostIntent.clientOrderId, r.cb);
      const rr = await r.result;
      out.push(shape(r.events, rr.outcomes), posted()[before]!.body === posted()[before - 1]!.body);
      fx.fake.fail("POST /order", { status: 400, body: { error: "not enough balance / allowance" } });
      await one([fx.intent()]);
      const p = fx.intent();
      const msg = await new Promise<SignedMsg>((res, rej) =>
        pool.prepare("h", p, { onPrepared: (_h, m) => res(m), onError: (_h, e) => rej(e) }),
      );
      const sp = collect();
      out.push(
        pool.submitPrepared("h", { ...p, clientOrderId: "co-99-99" }, sp.cb),
        pool.submitPrepared("h", p, collect().cb),
      );
      const spr = await sp.result;
      out.push(
        shape(sp.events, spr.outcomes),
        spr.outcomes[0]!.ok && spr.outcomes[0]!.result.orderId?.toLowerCase() === msg.orderHash.toLowerCase(),
      );
      out.push(
        await new Promise((res) =>
          pool.cancel("acc-1", "bot-1", [msg.orderHash], (o) =>
            res([o.ok, o.result?.canceled.length, o.timings.tSentNs > 0n]),
          ),
        ),
      );
      return out;
    };

    const w = await workers(2);
    const viaWorkers = await run(w);
    const inline = new InlineExecutionPool({
      clobUrl: fx.fake.url,
      journalRoot: `${fx.root}/inline`,
      keepAliveMs: 0,
      connections: 2,
    });
    pools.push(inline);
    await inline.start();
    inline.setAccount(fx.keys);
    const viaInline = await run(inline);
    expect(viaWorkers).toEqual(viaInline);
    expect(fx.fake.forbiddenCalls).toEqual([]);
    for (const out of [inspect(w, { depth: 20, showHidden: true }), JSON.stringify(w), log.lines.join("\n")])
      for (const s of fx.secrets) expect(out).not.toContain(s);
  });

  it("routes a bot to one worker while it has requests in flight, others to the idle one", async () => {
    const pool = await workers(2);
    fx.fake.fail("POST /order", { delayMs: 300, accept: true }, 3);
    const a1 = submit(pool, [fx.intent({ botId: "bot-a" })]);
    const b1 = submit(pool, [fx.intent({ botId: "bot-b" })]);
    const a2 = submit(pool, [fx.intent({ botId: "bot-a" })]);
    await Promise.all([a1.result, b1.result, a2.result]);
    const entries = await journal();
    const dirOf = (c: typeof a1) => entries.find((e) => e.clientOrderId === c.signed[0]!.clientOrderId)!.dir;
    expect(dirOf(a2)).toBe(dirOf(a1));
    expect(dirOf(b1)).not.toBe(dirOf(a1));
    // Stickiness lasts only while the bot has requests in flight.
    expect(pool.inFlight()).toBe(0);
  });

  it("sends sequential requests of different bots to the most recently used idle worker (it is the hot one)", async () => {
    const pool = await workers(2);
    const sent: ReturnType<typeof submit>[] = [];
    for (const botId of ["bot-a", "bot-b", "bot-c"]) {
      const c = submit(pool, [fx.intent({ botId })]);
      await c.result;
      sent.push(c);
    }
    const entries = await journal();
    const dirs = new Set(sent.map((c) => entries.find((e) => e.clientOrderId === c.signed[0]!.clientOrderId)!.dir));
    expect(dirs.size).toBe(1);
  });

  it("paper accounts get their own worker (keys, journal dir, sockets); a respawn re-seeds only paper keys", async () => {
    const paperVenue = new FakeClob({ pageSize: 2 });
    await paperVenue.start();
    pools.push({ close: () => paperVenue.stop() });
    const pool = await workers(2, { paperWorkers: 1 });
    const paperKeys: ExecutionAccountKeys = {
      ...fx.keys,
      accountId: "paper-1",
      venue: "paper",
      origin: paperVenue.url,
    };
    pool.setAccount(paperKeys);
    const inDir = async (root: string, i: number, c: ReturnType<typeof submit>) =>
      (await readTail(workerDir(root, i), 100)).some((e) => e.clientOrderId === c.signed[0]!.clientOrderId);

    const live = submit(pool, [fx.intent({ botId: "bot-live" })]);
    const paper = submit(pool, [fx.intent({ botId: "bot-paper", accountId: "paper-1" })]);
    await Promise.all([live.result, paper.result]);
    expect(await inDir(paperJournalRoot(fx.root), 0, paper)).toBe(true);
    expect(await inDir(paperJournalRoot(fx.root), 0, live)).toBe(false);
    expect((await journal()).map((e) => e.clientOrderId)).toEqual([live.signed[0]!.clientOrderId]);
    expect(paperVenue.requests.filter((r) => r.path === "/order")).toHaveLength(1);
    expect(fx.fake.requests.filter((r) => r.path === "/order")).toHaveLength(1);
    // The paper worker never syncs with / warms the live origin: only the two live workers do (clock sync + 1 socket each).
    expect(fx.fake.requests.filter((r) => r.path === "/time")).toHaveLength(4);

    await pool.terminateWorker(2);
    await until(() => log.lines.some((l) => l.includes("Execution worker died")));
    const again = submit(pool, [fx.intent({ botId: "bot-paper", accountId: "paper-1" })]);
    const { outcomes } = await again.result;
    expect(outcomes[0]!.ok).toBe(true);
    expect(await inDir(paperJournalRoot(fx.root), 0, again)).toBe(true);
    // A live order still goes to a live worker (the paper one holds no live key).
    const live2 = submit(pool, [fx.intent({ botId: "bot-live-2" })]);
    const r2 = await live2.result;
    expect(r2.outcomes[0]!.ok && r2.outcomes[0]!.result.ok).toBe(true);
    expect(log.lines.some((l) => l.includes("Execution account rejected"))).toBe(false);
  });

  it("recovers from a worker crash: in-flight orders go to onWorkerLost, the worker is respawned with its accounts", async () => {
    const pool = await workers(1);
    const lost: string[][] = [];
    pool.onWorkerLost((ids) => lost.push(ids));
    fx.fake.fail("POST /order", { delayMs: 5_000, accept: true });
    const intent = fx.intent();
    const c = submit(pool, [intent]);
    let resulted = false;
    void c.result.then(() => (resulted = true));
    await until(() => c.signed.length === 1 && fx.fake.requests.some((r) => r.path === "/order"));
    await pool.terminateWorker(0);
    await until(() => lost.length === 1);
    expect(lost).toEqual([[intent.clientOrderId]]);
    expect(resulted).toBe(false);
    expect(log.lines.some((l) => l.includes("Execution worker died"))).toBe(true);

    const again = submit(pool, [fx.intent()]);
    const { outcomes } = await again.result;
    expect(outcomes[0]!.ok && outcomes[0]!.result.ok).toBe(true);
    // The journaled body survives for the resend by the new worker.
    const r = collect();
    pool.resend("acc-1", "bot-1", intent.clientOrderId, r.cb);
    await r.result;
    const bodies = fx.fake.requests.filter((x) => x.path === "/order").map((x) => x.body);
    expect(bodies.at(-1)).toBe(bodies[0]);
  });

  it("an order the worker had already signed is never reported as not sent, even when its journal cannot be read", async () => {
    const pool = await workers(1);
    const lost: string[][] = [];
    pool.onWorkerLost((ids) => lost.push(ids));
    fx.fake.fail("POST /order", { delayMs: 5_000, accept: true });
    const intent = fx.intent();
    const c = submit(pool, [intent]);
    await until(() => c.signed.length === 1 && fx.fake.requests.some((r) => r.path === "/order"));
    await rm(workerDir(fx.root, 0), { recursive: true });
    await pool.terminateWorker(0);
    await until(() => lost.length === 1 || c.events.includes("result"));
    expect(c.events).toEqual([`signed:${intent.clientOrderId}`]);
    expect(lost).toEqual([[intent.clientOrderId]]);
  });

  it("an order without a reported signature is `not sent` only when the journal could be read", async () => {
    const pool = await workers(1);
    const lost: string[][] = [];
    pool.onWorkerLost((ids) => lost.push(ids));
    /** The worker dies with the order still in its queue: nothing was signed or sent. */
    const submitToDyingWorker = async () => {
      const dead = pool.terminateWorker(0);
      const intent = fx.intent();
      const c = submit(pool, [intent]);
      await dead;
      await until(() => c.events.length > 0 || lost.length > 0);
      return { id: intent.clientOrderId, c };
    };
    const readable = await submitToDyingWorker();
    expect((await readable.c.result).outcomes[0]).toMatchObject({ ok: false, lost: false });
    expect(lost).toEqual([]);

    // The respawned worker is up and has written to its journal.
    expect((await submit(pool, [fx.intent()]).result).outcomes[0]).toMatchObject({ ok: true });
    await chmod(workerDir(fx.root, 0), 0o000);
    try {
      const unreadable = await submitToDyingWorker();
      expect(unreadable.c.events).toEqual([]);
      expect(lost).toEqual([[unreadable.id]]);
      expect(log.lines.some((l) => l.includes("Journal tail unreadable"))).toBe(true);
    } finally {
      await chmod(workerDir(fx.root, 0), 0o700);
    }
  });

  it("a crash-looping worker is respawned with a backoff; requests meanwhile fail as not sent; /healthz turns false", async () => {
    const pool = await workers(1);
    const alive = () => (pool as unknown as { slots: { alive: boolean }[] }).slots[0]!.alive;
    // First quick death: respawned at once.
    await pool.terminateWorker(0);
    await until(() => alive());
    // Second: dead for 250 ms; a request in the gap never leaves the process.
    await pool.terminateWorker(0);
    await until(() => !alive());
    const gap = await submit(pool, [fx.intent()]).result;
    expect(gap.outcomes[0]).toMatchObject({ ok: false, lost: false });
    expect(pool.healthy).toBe(true);
    await until(() => alive(), 2_000);
    for (let i = 0; i < 3; i++) {
      await pool.terminateWorker(0);
      await until(() => !alive());
      await until(() => alive(), 5_000);
    }
    expect(pool.healthy).toBe(false);
    expect(log.lines.some((l) => l.includes("crash-looping"))).toBe(true);
    const { outcomes } = await submit(pool, [fx.intent()]).result;
    expect(outcomes[0]!.ok && outcomes[0]!.result.ok).toBe(true);
  });

  it("a crash reports every order exactly once (onResult if never journaled, onWorkerLost otherwise)", async () => {
    const pool = await workers(1);
    const seen = new Map<string, number>();
    const bump = (id: string) => seen.set(id, (seen.get(id) ?? 0) + 1);
    pool.onWorkerLost((ids) => ids.forEach(bump));
    const cb = {
      onSigned: () => {},
      onResult: (outcomes: SubmitOutcome[]) => outcomes.forEach((o) => bump(o.clientOrderId)),
    };
    fx.fake.fail("POST /order", { delayMs: 2_000, accept: true }, 10);
    fx.fake.fail("POST /orders", { delayMs: 2_000, accept: true }, 10);
    // The crash lands at different stages: before signing, between the journal and the response.
    for (const delayMs of [0, 2, 10, 40]) {
      const batches = [[fx.intent()], [fx.intent(), fx.intent()]];
      for (const b of batches) pool.submit(b, cb);
      await new Promise((r) => setTimeout(r, delayMs));
      await pool.terminateWorker(0);
      const ids = batches.flat().map((i) => i.clientOrderId);
      await until(() => ids.every((id) => seen.has(id)));
      await until(() => pool.inFlight() === 0);
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(seen.size).toBe(12);
    expect([...seen.values()].every((n) => n === 1)).toBe(true);
  });

  it("journal janitor: closed segments are deleted once the main thread acknowledges every hash", async () => {
    const asked: string[] = [];
    const pool = await workers(1, {
      rotateLines: 1,
      janitorIntervalMs: 20,
      ackCheck: async (hashes) => {
        asked.push(...hashes);
        return new Set(hashes);
      },
    });
    const hashes: string[] = [];
    for (let i = 0; i < 3; i++) {
      const c = submit(pool, [fx.intent()]);
      await c.result;
      hashes.push(c.signed[0]!.orderHash);
    }
    await until(() => asked.length >= 2);
    for (let i = 0; i < 200 && (await readdir(workerDir(fx.root, 0))).length > 1; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(asked).toEqual(expect.arrayContaining(hashes.slice(0, 2)));
    const left: string[] = [];
    for await (const e of readJournal(fx.root)) left.push(e.orderHash);
    expect(left).toEqual([hashes[2]]);
  });
});

describe("createExecutionPool", { timeout: 30_000 }, () => {
  const env = (over: Partial<ExecutionEnv>): ExecutionEnv => ({
    EXECUTION_MODE: "workers",
    EXECUTION_WORKERS: 2,
    EXECUTION_SPIN_MS: 0,
    EXECUTION_CONNECTIONS: 4,
    POLYMARKET_CLOB_URL: fx.fake.url,
    JOURNAL_DIR: fx.root,
    BUILDER_CODE: "",
    ...over,
  });

  it("builds the configured mode, started and ready to submit", async () => {
    for (const mode of ["inline", "workers"] as const) {
      const pool = await createExecutionPool(env({ EXECUTION_MODE: mode }), {
        overrides: { keepAliveMs: 0, connections: 1 },
      });
      pools.push(pool);
      expect(pool).toBeInstanceOf(mode === "inline" ? InlineExecutionPool : WorkerExecutionPool);
      pool.setAccount(fx.keys);
      const { outcomes } = await submit(pool, [fx.intent()]).result;
      expect(outcomes[0]!.ok && outcomes[0]!.result.ok).toBe(true);
    }
    expect(executionWorkers(3)).toBe(3);
    expect(executionWorkers("auto")).toBeGreaterThanOrEqual(2);
    expect(executionWorkers("auto")).toBeLessThanOrEqual(4);
    expect(executionSpinMs(0)).toBe(0);
    expect(executionSpinMs(500)).toBe(500);
    expect(executionSpinMs("auto")).toBe(availableParallelism() >= 8 ? 2000 : 0);
  });
});
