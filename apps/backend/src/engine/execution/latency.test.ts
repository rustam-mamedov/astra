import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ExecutionPool, SubmitOutcome } from "../ports.js";
import { execFixture, type ExecFixture } from "./__fixtures__/exec-fixture.js";
import { InlineExecutionPool } from "./inline.js";
import { WorkerExecutionPool } from "./pool.js";

/**
 * Hot-path latency against the local fake CLOB, one order at a time (no queueing):
 * - gate → bytes written = `tSentNs − tDecisionNs` (build + sign + journal `writeSync` + request written);
 * - HTTP response → event = engine-thread `onResult` time − `tRespNs` (parse + `postMessage` in workers mode).
 * The budgets are p50 1 ms / p99 3 ms and p50 0.2 ms / p99 1 ms; a shared CI box is noisy, so the test asserts only a
 * loose bound (`pnpm bench:engine` measures the budgets).
 */

const ORDERS = 1_000;
const WARMUP = 50;

let fx: ExecFixture;
beforeAll(async () => {
  fx = await execFixture();
});
afterAll(async () => {
  await fx.stop();
});

/** ns */
const p99 = (xs: bigint[]): bigint => {
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return s[Math.floor(0.99 * s.length)]!;
};

async function measure(pool: ExecutionPool, n: number): Promise<{ gate: bigint[]; resp: bigint[] }> {
  const gate: bigint[] = [];
  const resp: bigint[] = [];
  for (let i = 0; i < n; i++) {
    const intent = fx.intent({ botId: `bot-${i % 4}` });
    const outcome = await new Promise<SubmitOutcome>((resolve) =>
      pool.submit([intent], {
        onSigned: () => {},
        onResult: (outcomes, t) => {
          resp.push(process.hrtime.bigint() - t.tRespNs);
          gate.push(t.tSentNs - intent.tDecisionNs);
          resolve(outcomes[0]!);
        },
      }),
    );
    if (!(outcome.ok && outcome.result.ok)) throw new Error(`order ${i} failed`);
  }
  return { gate, resp };
}

describe("execution latency", { timeout: 180_000 }, () => {
  it.each([
    [
      "inline",
      () =>
        new InlineExecutionPool({
          clobUrl: fx.fake.url,
          journalRoot: `${fx.root}/inline`,
          keepAliveMs: 0,
          connections: 2,
        }),
    ],
    [
      "workers",
      () =>
        new WorkerExecutionPool({
          workers: 2,
          clobUrl: fx.fake.url,
          journalRoot: `${fx.root}/workers`,
          keepAliveMs: 0,
          connections: 2,
        }),
    ],
  ] as const)("%s: p99 over 1000 orders stays within a loose bound", async (_mode, make) => {
    const pool = make();
    try {
      await pool.start();
      pool.setAccount(fx.keys);
      await measure(pool, WARMUP);
      const { gate, resp } = await measure(pool, ORDERS);
      expect(gate.every((x) => x > 0n)).toBe(true);
      expect(p99(gate), "gate → bytes, ns").toBeLessThan(250_000_000n);
      expect(p99(resp), "response → event, ns").toBeLessThan(250_000_000n);
    } finally {
      await pool.close();
    }
  });
});
