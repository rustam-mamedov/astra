import { describe, expect, it } from "vitest";
import type { SegmentStats } from "../src/engine/latency.js";
import {
  gate,
  gateMarkdown,
  readResults,
  relativeLimit,
  summarize,
  type BenchResults,
  type Budgets,
  type ModeResult,
  type RestartResult,
  type RestartTrial,
} from "./gate.js";

// The pass / fail logic of `--gate-against`.

const BUDGETS: Budgets = {
  gate_to_send: { p50: 1, p99: 3, label: "gate → HTTP bytes" },
  fill_to_accounting: { p50: 0.2, p99: 1, label: "user WS trade → accounting + stop-loss" },
};

const seg = (p99: number, count = 100): SegmentStats => ({ count, p50: p99 / 2, p99, max: p99 }) as SegmentStats;

function mode(
  p: {
    gate?: number;
    fill?: number;
    indep?: number;
    paper?: boolean;
    paperSent?: number;
    paperFills?: number;
    paperBacklog?: number;
  } = {},
): ModeResult {
  return {
    mode: "workers",
    segments: { gate_to_send: seg(p.gate ?? 1), fill_to_accounting: seg(p.fill ?? 0.3) },
    counts: { orders: 100, fills: 10, frames: 1000, callbacks: 2000 },
    independence: {
      aDemand: 50,
      aSent: 50,
      aRejected: 0,
      aGateToSend: seg(p.indep ?? 1, 50),
      bSent: 180,
      shareB: 0.5,
      shareC: 0.5,
    },
    paper: p.paper
      ? {
          bots: 20,
          accounts: 4,
          segments: { gate_to_send: seg(2, p.paperSent ?? 100) },
          placed: 100,
          taken: 20,
          rejected: 0,
          fills: p.paperFills ?? 30,
          health: {},
          heartbeats: { ok: 8, failed: 0 },
          syncs: { ok: 4, failed: 0 },
          backlog: p.paperBacklog ?? 1,
        }
      : null,
  };
}

const sum = (v: number) => ({ n: 3, p50: v, p99: v, max: v });

function trial(p: Partial<RestartTrial> = {}): RestartTrial {
  return {
    firstHeartbeatMs: 900,
    allHeartbeatsMs: 1000,
    tradingStartMs: 700,
    resumeMs: 2000,
    readyMs: 2010,
    paperReadyMs: null,
    paperOpenMs: null,
    botsRunning: 20,
    botsError: 0,
    ...p,
  };
}

function restart(
  p: { hb?: number; hbMax?: number; resume?: number; afterLoad?: number; paperReady?: number | null } = {},
): RestartResult {
  return {
    trials: [trial(), trial(), trial()],
    afterLoad: trial({ resumeMs: p.afterLoad ?? 2000 }),
    liveAccounts: 5,
    paperAccounts: p.paperReady === undefined ? 0 : 4,
    bots: 20,
    poolReady: sum(500),
    tradingStart: sum(700),
    firstHeartbeat: sum(900),
    allHeartbeats: { n: 3, p50: p.hb ?? 1000, p99: p.hbMax ?? p.hb ?? 1000, max: p.hbMax ?? p.hb ?? 1000 },
    resume: sum(p.resume ?? 2000),
    ready: sum(2010),
    paperReady: p.paperReady === undefined || p.paperReady === null ? null : sum(p.paperReady),
    paperOpen: p.paperReady === undefined ? null : sum(800),
  };
}

function results(
  p: { paper?: number; cpus?: number; mode?: ModeResult; restart?: RestartResult | null } = {},
): BenchResults {
  return {
    version: 2,
    paper: p.paper ?? 0,
    cpus: p.cpus ?? 8,
    referenceCpus: 8,
    latencyGated: true,
    durationS: 30,
    warmupS: 5,
    modes: [p.mode ?? mode()],
    restart: p.restart === undefined ? restart() : p.restart,
  };
}

const A = () => results();
const B = (
  m: Parameters<typeof mode>[0] = {},
  r: Parameters<typeof restart>[0] = { paperReady: 800 },
  extra: Parameters<typeof results>[0] = {},
) => results({ paper: 20, mode: mode({ paper: true, ...m }), restart: restart(r), ...extra });

const failed = (g: ReturnType<typeof gate>) => g.rows.filter((r) => !r.ok).map((r) => r.check);

describe("summarize", () => {
  it("nearest-rank percentiles, ignoring missing values", () => {
    expect(summarize([3, null, 1, 2])).toEqual({ n: 3, p50: 2, p99: 3, max: 3 });
    const v = Array.from({ length: 200 }, (_, i) => i + 1);
    expect(summarize(v)).toEqual({ n: 200, p50: 100, p99: 198, max: 200 });
  });

  it("null without values", () => {
    expect(summarize([])).toBeNull();
    expect(summarize([null, Number.NaN])).toBeNull();
  });
});

describe("relativeLimit", () => {
  it("A + 10% by default, widened to A + floor", () => {
    expect(relativeLimit(1, 0.1, 0)).toBeCloseTo(1.1);
    expect(relativeLimit(0.02, 0.1, 0.05)).toBeCloseTo(0.07);
    expect(relativeLimit(10, 0.1, 0.05)).toBeCloseTo(11);
  });
});

describe("readResults", () => {
  it("reads the v2 format and the legacy array of mode results", () => {
    expect(readResults(A()).modes).toHaveLength(1);
    const legacy = readResults([mode()]);
    expect(legacy.paper).toBe(0);
    expect(legacy.restart).toBeNull();
    expect(legacy.modes[0]!.mode).toBe("workers");
  });

  it("rejects anything else", () => {
    expect(() => readResults({ version: 1, modes: [] })).toThrow(/bench results/);
    expect(() => readResults(null)).toThrow();
  });
});

describe("gate", () => {
  it("passes when B stays within the budgets, A + 10% and the restart limits", () => {
    const g = gate(
      A(),
      B({ gate: 1.05, fill: 0.32 }, { hb: 1090, hbMax: 1500, resume: 3900, afterLoad: 3900, paperReady: 900 }),
      BUDGETS,
    );
    expect(failed(g)).toEqual([]);
    expect(g.pass).toBe(true);
  });

  it("fails a live p99 more than 10% over A, even within the budget", () => {
    const g = gate(A(), B({ gate: 1.2 }), BUDGETS);
    expect(g.pass).toBe(false);
    expect(failed(g)).toEqual(["live gate → HTTP bytes p99"]);
  });

  it("fails a live p99 over the absolute budget, even within A + 10%", () => {
    const g = gate(results({ mode: mode({ gate: 3 }) }), B({ gate: 3.1 }), BUDGETS);
    expect(failed(g)).toEqual(["live gate → HTTP bytes p99"]);
  });

  it("the floor widens the relative limit of sub-ms tails", () => {
    const a = results({ mode: mode({ fill: 0.1 }) });
    expect(gate(a, B({ fill: 0.14 }), BUDGETS).pass).toBe(false);
    expect(gate(a, B({ fill: 0.14 }), BUDGETS, { floorMs: 0.05 }).pass).toBe(true);
  });

  it("fails bot independence: gate → send over A + 10%, or dropped orders", () => {
    expect(failed(gate(A(), B({ indep: 1.2 }), BUDGETS))).toEqual([
      "bot independence: A gate → send p99 while B floods",
    ]);
    const dropped = B();
    dropped.modes[0]!.independence = { ...dropped.modes[0]!.independence, aSent: 40 };
    expect(failed(gate(A(), dropped, BUDGETS))).toEqual(["bot independence: A orders sent / rejected"]);
  });

  it("fails a run B that did not exercise the paper venue", () => {
    expect(failed(gate(A(), B({ paperFills: 0 }), BUDGETS))).toEqual([
      "run B exercised the paper venue (orders sent, fills)",
    ]);
    expect(failed(gate(A(), B({ paperSent: 0 }), BUDGETS))).toEqual([
      "run B exercised the paper venue (orders sent, fills)",
    ]);
    expect(failed(gate(A(), B({ paperBacklog: 5 }), BUDGETS))).toEqual([]);
    expect(failed(gate(A(), B({ paperBacklog: 6 }), BUDGETS))).toEqual([
      "run B paper orders still queued for the venue at the end",
    ]);
  });

  it("restart: heartbeat median ≤ A + 100 ms and worst < 3 s", () => {
    expect(failed(gate(A(), B({}, { hb: 1101, paperReady: 800 }), BUDGETS))).toEqual([
      "restart: lock → first live heartbeat (every account), median",
    ]);
    expect(failed(gate(A(), B({}, { hb: 1000, hbMax: 3000, paperReady: 800 }), BUDGETS))).toEqual([
      "restart: lock → first live heartbeat (every account), worst",
    ]);
  });

  it("restart: resume ≤ A + 2 s, steady and right after the load phase", () => {
    expect(failed(gate(A(), B({}, { resume: 4001, paperReady: 800 }), BUDGETS))).toEqual([
      "restart: lock → bots resumed, median",
    ]);
    expect(failed(gate(A(), B({}, { afterLoad: 36_000, paperReady: 800 }), BUDGETS))).toEqual([
      "restart right after the load phase (n=1): lock → bots resumed",
    ]);
  });

  it("restart: paper worker readiness p99 < 1 s, and measured", () => {
    expect(failed(gate(A(), B({}, { paperReady: 1000 }), BUDGETS))).toEqual([
      "restart: paper worker start → listening, p99",
    ]);
    expect(failed(gate(A(), B({}, { paperReady: null }), BUDGETS))).toEqual([
      "restart: paper worker start → listening, p99",
    ]);
  });

  it("fails without restart trials in either run", () => {
    const g = gate(results({ restart: null }), B(), BUDGETS);
    expect(failed(g)).toEqual(["restart trials in both runs (--restart-trials)"]);
  });

  it("fails swapped or mismatched runs", () => {
    expect(failed(gate(A(), results({ restart: restart({ paperReady: 800 }) }), BUDGETS))).toContain(
      "run B has paper bots (--paper)",
    );
    expect(failed(gate(B(), B(), BUDGETS))).toContain("run A has no paper bots");
    expect(failed(gate(A(), B({}, { paperReady: 800 }, { cpus: 16 }), BUDGETS))).toEqual(["same host class (CPUs)"]);
    expect(failed(gate(A(), B(), BUDGETS, { mode: "inline" }))).toContain("mode inline in both runs");
  });

  it("fails a live segment without samples in B", () => {
    const b = B();
    b.modes[0]!.segments.fill_to_accounting = seg(0, 0);
    expect(failed(gate(A(), b, BUDGETS))).toEqual(["live user WS trade → accounting + stop-loss p99"]);
  });

  it("reported rows never fail the gate", () => {
    const g = gate(A(), B(), BUDGETS);
    const info = g.rows.filter((r) => r.info);
    expect(info.length).toBeGreaterThan(0);
    expect(info.every((r) => r.ok)).toBe(true);
  });
});

describe("gateMarkdown", () => {
  it("a table with PASS / FAIL / — and the verdict", () => {
    const g = gate(A(), B({ gate: 1.2 }), BUDGETS);
    const md = gateMarkdown(g.rows, g.pass, true);
    expect(md).toContain("| check | A | B | limit | result |");
    expect(md).toMatch(
      /\| live gate → HTTP bytes p99 \| 1\.00 \| 1\.20 \| ≤ 1\.10 \(budget 3, A \+10%\) \| \*\*FAIL\*\* \|/,
    );
    expect(md).toContain("| PASS |");
    expect(md).toContain("| reported | — |");
    expect(md).toContain("**Paper gate: FAIL**");
    expect(md).not.toContain("not gated");
  });

  it("says when the host is below the reference class", () => {
    expect(gateMarkdown([], true, false)).toContain("reported, not gated");
  });
});
