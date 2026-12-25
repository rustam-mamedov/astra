/**
 * Comparison of two engine benchmark runs on one host: run A (the live profile) and run B (the same live profile plus
 * `--paper N` active paper bots on a real `WorkerPaperVenue`); `--gate-against A.json` in run B does it. Pure functions
 * only (tests in `gate.test.ts`); `engine.ts` measures, this decides.
 *
 * Criteria (production mode `workers`):
 * - every live segment of B (paper samples split off, see `engine.ts`): p99 ≤ the absolute budget and
 *   ≤ A's p99 × (1 + `tolerance`) (default +10%; `floorMs` optionally widens the relative limit to A + floor for
 *   sub-10 µs tails, default 0);
 * - bot independence under B's flood: bot A's gate → send p99 the same way; none of A's orders dropped;
 * - restart (`--restart-trials`): lock acquired → every live account's first accepted heartbeat, median ≤ A + 100 ms
 *   and worst < 3 s; lock acquired → bots resumed, median ≤ A + 2 s, and so for the one restart right after the
 *   load phase (with its backlog); paper worker start → listening, p99 < 1 s;
 * - run B really exercised the paper venue (orders sent, user-WS fills), so it cannot pass vacuously, and its paper
 *   orders kept up with the bots: ≤ 5% of the placements still queued for the venue at the end (a pool too narrow
 *   for the paper venue's modelled RTT queued half of them, p50 10 s gate → send).
 */
import type { SegmentStats } from "../src/engine/latency.js";

export const GATE = {
  tolerance: 0.1,
  heartbeatExtraMs: 100,
  heartbeatMaxMs: 3_000,
  resumeExtraMs: 2_000,
  paperReadyP99Ms: 1_000,
  paperBacklogShare: 0.05,
} as const;

/** The compared segments and their budgets, ms — the same as `BUDGETS` in `engine.ts`. */
export type Budgets = Record<string, { p50?: number; p99: number; label: string }>;

export interface Independence {
  aDemand: number;
  aSent: number;
  aRejected: number;
  aGateToSend: SegmentStats;
  bSent: number;
  shareB: number;
  shareC: number;
}

/** Paper side of run B (not gated: reported). */
export interface PaperLoad {
  bots: number;
  accounts: number;
  segments: Record<string, SegmentStats>;
  placed: number;
  taken: number;
  rejected: number;
  fills: number;
  /** `WorkerPaperVenue.health().details` at the end of the measured window (commit queue depth, WS lag, …). */
  health: Record<string, unknown>;
  heartbeats: { ok: number; failed: number };
  syncs: { ok: number; failed: number };
  /** Paper orders still queued for the venue (`pending_submit`) at the end of the measured window. */
  backlog?: number;
}

export interface ModeResult {
  mode: string;
  /** Live samples only (in run B the paper bots' samples are in `paper.segments`). */
  segments: Record<string, SegmentStats>;
  counts: { orders: number; fills: number; frames: number; callbacks: number };
  independence: Independence;
  paper?: PaperLoad | null;
}

export interface RestartTrial {
  /** Lock acquired → the first accepted heartbeat of the first / of every live account. */
  firstHeartbeatMs: number | null;
  allHeartbeatsMs: number | null;
  /** Lock acquired → `TradingStack.start()` done (state loaded, execution pool warm; the trading core gets the accounts next — the live ones opened and sent heartbeats before the load). */
  tradingStartMs: number | null;
  /** Lock acquired → execution pool ready (`TradingStack.start` begins loading the trading state). */
  poolReadyMs?: number | null;
  /** Lock acquired → `TradingStack.resume()` done (bots running again). */
  resumeMs: number;
  /** Lock acquired → `EngineKernel.start()` done ("engine ready"). */
  readyMs: number;
  /** Paper worker `start()` → listening with its keys (run B). */
  paperReadyMs: number | null;
  /** Lock acquired → every paper account opened (run B). */
  paperOpenMs: number | null;
  botsRunning: number;
  botsError: number;
}

export interface Summary {
  n: number;
  p50: number;
  p99: number;
  max: number;
}

export interface RestartResult {
  /** The steady trials (after the first). */
  trials: RestartTrial[];
  /** The first trial: right after the load phase, with its backlog (open orders, orders still queued). */
  afterLoad?: RestartTrial | null;
  liveAccounts: number;
  paperAccounts: number;
  bots: number;
  poolReady?: Summary | null;
  tradingStart: Summary | null;
  firstHeartbeat: Summary | null;
  allHeartbeats: Summary | null;
  resume: Summary;
  ready: Summary;
  paperReady: Summary | null;
  paperOpen: Summary | null;
}

export interface BenchResults {
  version: 2;
  paper: number;
  cpus: number;
  referenceCpus: number;
  latencyGated: boolean;
  durationS: number;
  warmupS: number;
  modes: ModeResult[];
  restart: RestartResult | null;
}

/** Nearest-rank percentile (`p` in 0…100) of unsorted values; `null` for none. */
export function summarize(values: readonly (number | null)[]): Summary | null {
  const v = values.filter((x): x is number => x !== null && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const at = (p: number) => v[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))]!;
  return { n: v.length, p50: at(50), p99: at(99), max: v[v.length - 1]! };
}

/** Results of `--out`: this format, or the array of mode results the bench wrote before the paper gate. */
export function readResults(raw: unknown): BenchResults {
  if (Array.isArray(raw)) {
    return {
      version: 2,
      paper: 0,
      cpus: 0,
      referenceCpus: 0,
      latencyGated: false,
      durationS: 0,
      warmupS: 0,
      modes: raw as ModeResult[],
      restart: null,
    };
  }
  const r = raw as Partial<BenchResults> | null;
  if (!r || r.version !== 2 || !Array.isArray(r.modes))
    throw new Error("not a bench results file (expected --out of pnpm bench:engine)");
  return r as BenchResults;
}

export interface GateRow {
  check: string;
  a: string;
  b: string;
  limit: string;
  ok: boolean;
  /** Not a pass / fail criterion (reported next to them). */
  info?: boolean;
}

export interface GateOptions {
  tolerance?: number;
  floorMs?: number;
  /** The production mode, the only one that gates (as for the absolute budgets). */
  mode?: string;
}

const f = (v: number | null | undefined): string =>
  v === null || v === undefined ? "—" : v < 0.1 ? v.toFixed(3) : v < 10 ? v.toFixed(2) : v.toFixed(0);

/** The relative limit on B: A × (1 + tolerance), at least A + floor. */
export function relativeLimit(a: number, tolerance: number, floorMs: number): number {
  return Math.max(a * (1 + tolerance), a + floorMs);
}

export function gate(
  a: BenchResults,
  b: BenchResults,
  budgets: Budgets,
  o: GateOptions = {},
): { rows: GateRow[]; pass: boolean } {
  const tol = o.tolerance ?? GATE.tolerance;
  const floor = o.floorMs ?? 0;
  const mode = o.mode ?? "workers";
  const rows: GateRow[] = [];
  const ma = a.modes.find((m) => m.mode === mode);
  const mb = b.modes.find((m) => m.mode === mode);
  if (b.paper <= 0)
    rows.push({
      check: "run B has paper bots (--paper)",
      a: String(a.paper),
      b: String(b.paper),
      limit: "> 0",
      ok: false,
    });
  if (a.paper !== 0) rows.push({ check: "run A has no paper bots", a: String(a.paper), b: "", limit: "0", ok: false });
  if (a.cpus && b.cpus && a.cpus !== b.cpus)
    rows.push({ check: "same host class (CPUs)", a: String(a.cpus), b: String(b.cpus), limit: "equal", ok: false });
  if (!ma || !mb) {
    rows.push({
      check: `mode ${mode} in both runs`,
      a: ma ? "yes" : "no",
      b: mb ? "yes" : "no",
      limit: "both",
      ok: false,
    });
  } else {
    const pct = `+${Math.round(tol * 100)}%`;
    for (const [key, budget] of Object.entries(budgets)) {
      const sa = ma.segments[key];
      const sb = mb.segments[key];
      if (!sa || !sb || sb.count === 0) {
        rows.push({
          check: `live ${budget.label} p99`,
          a: f(sa?.p99),
          b: sb ? `${f(sb.p99)} (n=${sb.count})` : "—",
          limit: "samples",
          ok: false,
        });
        continue;
      }
      const rel = relativeLimit(sa.p99, tol, floor);
      const lim = Math.min(budget.p99, rel);
      rows.push({
        check: `live ${budget.label} p99`,
        a: f(sa.p99),
        b: f(sb.p99),
        limit: `≤ ${f(lim)} (budget ${budget.p99}, A ${pct})`,
        ok: sb.p99 <= budget.p99 && sb.p99 <= rel,
      });
    }
    const ia = ma.independence;
    const ib = mb.independence;
    const g = budgets.gate_to_send?.p99 ?? Number.POSITIVE_INFINITY;
    const rel = relativeLimit(ia.aGateToSend.p99, tol, floor);
    rows.push({
      check: "bot independence: A gate → send p99 while B floods",
      a: f(ia.aGateToSend.p99),
      b: f(ib.aGateToSend.p99),
      limit: `≤ ${f(Math.min(g, rel))} (budget ${g}, A ${pct})`,
      ok: ib.aGateToSend.p99 <= g && ib.aGateToSend.p99 <= rel,
    });
    rows.push({
      check: "bot independence: A orders sent / rejected",
      a: `${ia.aSent}/${ia.aDemand}, ${ia.aRejected}`,
      b: `${ib.aSent}/${ib.aDemand}, ${ib.aRejected}`,
      limit: "≥ 95% sent, 0 rejected",
      ok: ib.aDemand > 0 && ib.aRejected === 0 && ib.aSent >= ib.aDemand * 0.95,
    });
    // A run B whose paper orders never reached the venue or never filled would pass vacuously.
    const p = mb.paper;
    const sent = p?.segments.gate_to_send?.count ?? 0;
    rows.push({
      check: "run B exercised the paper venue (orders sent, fills)",
      a: "—",
      b: p ? `${sent} sent, ${p.fills} fills` : "—",
      limit: "> 0 each",
      ok: !!p && sent > 0 && p.fills > 0,
    });
    const backlog = p?.backlog;
    rows.push({
      check: "run B paper orders still queued for the venue at the end",
      a: "—",
      b: p && backlog !== undefined ? `${backlog} of ${p.placed} placed` : "—",
      limit: `≤ ${GATE.paperBacklogShare * 100}% of placed`,
      ok: !!p && backlog !== undefined && backlog <= p.placed * GATE.paperBacklogShare,
    });
  }
  const ra = a.restart;
  const rb = b.restart;
  if (!ra || !rb) {
    rows.push({
      check: "restart trials in both runs (--restart-trials)",
      a: ra ? String(ra.trials.length) : "0",
      b: rb ? String(rb.trials.length) : "0",
      limit: "≥ 1",
      ok: false,
    });
  } else {
    const ha = ra.allHeartbeats;
    const hb = rb.allHeartbeats;
    rows.push({
      check: "restart: lock → first live heartbeat (every account), median",
      a: f(ha?.p50),
      b: f(hb?.p50),
      limit: `≤ A + ${GATE.heartbeatExtraMs} ms`,
      ok: !!ha && !!hb && hb.p50 <= ha.p50 + GATE.heartbeatExtraMs,
    });
    rows.push({
      check: "restart: lock → first live heartbeat (every account), worst",
      a: f(ha?.max),
      b: f(hb?.max),
      limit: `< ${GATE.heartbeatMaxMs} ms`,
      ok: !!hb && hb.max < GATE.heartbeatMaxMs,
    });
    rows.push({
      check: "restart: lock → first live heartbeat (first account), median",
      a: f(ra.firstHeartbeat?.p50),
      b: f(rb.firstHeartbeat?.p50),
      limit: "reported",
      ok: true,
      info: true,
    });
    rows.push({
      check: "restart: lock → bots resumed, median",
      a: f(ra.resume.p50),
      b: f(rb.resume.p50),
      limit: `≤ A + ${GATE.resumeExtraMs} ms`,
      ok: rb.resume.p50 <= ra.resume.p50 + GATE.resumeExtraMs,
    });
    const la = ra.afterLoad;
    const lb = rb.afterLoad;
    rows.push({
      check: "restart right after the load phase (n=1): lock → bots resumed",
      a: f(la?.resumeMs),
      b: f(lb?.resumeMs),
      limit: `≤ A + ${GATE.resumeExtraMs} ms`,
      ok: !!la && !!lb && lb.resumeMs <= la.resumeMs + GATE.resumeExtraMs,
    });
    rows.push({
      check: "restart: paper worker start → listening, p99",
      a: "—",
      b: rb.paperReady ? `${f(rb.paperReady.p99)} (n=${rb.paperReady.n})` : "—",
      limit: `< ${GATE.paperReadyP99Ms} ms`,
      ok: !!rb.paperReady && rb.paperReady.p99 < GATE.paperReadyP99Ms,
    });
    rows.push({
      check: "restart: lock → execution pool ready, median",
      a: f(ra.poolReady?.p50),
      b: f(rb.poolReady?.p50),
      limit: "reported",
      ok: true,
      info: true,
    });
    rows.push({
      check: "restart: lock → trading state loaded, median",
      a: f(ra.tradingStart?.p50),
      b: f(rb.tradingStart?.p50),
      limit: "reported",
      ok: true,
      info: true,
    });
    rows.push({
      check: "restart: lock → engine ready, median",
      a: f(ra.ready.p50),
      b: f(rb.ready.p50),
      limit: "reported",
      ok: true,
      info: true,
    });
    if (rb.paperOpen)
      rows.push({
        check: "restart: lock → paper accounts opened, median",
        a: "—",
        b: f(rb.paperOpen.p50),
        limit: "reported",
        ok: true,
        info: true,
      });
  }
  return { rows, pass: rows.every((r) => r.ok) };
}

export function gateMarkdown(rows: readonly GateRow[], pass: boolean, gated: boolean): string {
  const out = ["| check | A | B | limit | result |", "|---|---|---|---|---|"];
  for (const r of rows)
    out.push(`| ${r.check} | ${r.a} | ${r.b} | ${r.limit} | ${r.info ? "—" : r.ok ? "PASS" : "**FAIL**"} |`);
  out.push(
    "",
    `**Paper gate: ${pass ? "PASS" : "FAIL"}**${gated ? "" : " — host below the reference class: reported, not gated (exit code unaffected)."}`,
  );
  return out.join("\n");
}
