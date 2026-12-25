import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseDec } from "@astra/shared";
import {
  DEFAULT_OPTIONS,
  probeContext,
  ProbeServices,
  type Probe,
  type ProbeOptions,
  type SharedState,
} from "./context.js";
import type { OnchainClient } from "../venues/polymarket/onchain.js";
import { loadProbeCredentials, resolveEndpoints, resolveRpcUrls, type ProbeCredentials } from "./env.js";
import {
  LeftoverOrdersError,
  MAX_PROBE_RISK_MICROS,
  ProbeAbort,
  RiskRefused,
  type CleanupReport,
  type ProbeGuard,
} from "./guard.js";
import { run as latency } from "./latency.js";
import { run as p1 } from "./p1-self-trade.js";
import { run as p2 } from "./p2-heartbeat-scope.js";
import { run as p3 } from "./p3-transport.js";
import { run as p4 } from "./p4-min-size.js";
import { run as p5 } from "./p5-order-hash.js";
import { run as p6 } from "./p6-fees-fills.js";
import { run as p7 } from "./p7-relayer-auth.js";
import { run as p8 } from "./p8-ws-limits.js";
import { run as p9 } from "./p9-marketable-min.js";
import { errorText, PROBE_NAMES, Scrubber, usd, type ProbeName, type ProbeResult } from "./result.js";
import { run as reconcile } from "./reconcile.js";
import { run as smoke, SMOKE_KEY_NONCE } from "./smoke-live.js";

/**
 * Probe runner: small experiments that establish how the venue really behaves, with a real wallet and a hard
 * risk limit. `scripts/probes/README.md` explains every probe and how to run them (`scripts/probes/run.sh`).
 * One scrubbed JSON per probe in `--out`; a short summary on stdout; exit 1 on FAIL or leftover orders.
 * The live smoke runs the same way as `smoke` with `LIVE_SMOKE=1`; it is never part of `all`.
 */

interface ProbeSpec {
  run: Probe;
  /** Places orders: preflight + guard + cleanup. */
  trading: boolean;
  /** Needs the probe account (env keys). */
  creds: boolean;
  /** CLOB key nonce of the trading session (default 0, the probe key). */
  keyNonce?: number;
}

export const PROBES: Record<ProbeName, ProbeSpec> = {
  latency: { run: latency, trading: false, creds: false },
  P1: { run: p1, trading: true, creds: true },
  P2: { run: p2, trading: true, creds: true },
  P3: { run: p3, trading: true, creds: true },
  P4: { run: p4, trading: true, creds: true },
  P5: { run: p5, trading: true, creds: true },
  P6: { run: p6, trading: true, creds: true },
  P7: { run: p7, trading: false, creds: true },
  P8: { run: p8, trading: false, creds: false },
  P9: { run: p9, trading: true, creds: true },
  smoke: { run: smoke, trading: true, creds: true, keyNonce: SMOKE_KEY_NONCE },
  reconcile: { run: reconcile, trading: false, creds: true },
};

/** `all`: read-only first, then the cheap trading probes; P1 reuses shares from P5/P6; P2 last (arms the dead-man switch). */
export const ALL_ORDER: readonly ProbeName[] = ["latency", "P7", "P8", "P4", "P5", "P3", "P6", "P1", "P2"];

const DEFAULT_OUT = "probe-results";

export const USAGE = `Usage: node dist/probes/run.js <${PROBE_NAMES.join("|")}|all> [flags]
  --out <dir>             result directory (default ${DEFAULT_OUT})
  --max-risk-usd <n>      risk limit per probe, ≤ 5 (default 5)
  --market <id|slug>      condition id or Gamma slug to use instead of scanning
  --complementary         P1: also try the complementary-token match
  --clob-url --gamma-url --data-url --relayer-url --ws-url --geoblock-url <url>
Env: POLYMARKET_SIGNER_PRIVATE_KEY, POLYMARKET_SIGNER_ADDRESS, POLYMARKET_RELAYER_API_KEY,
     POLYMARKET_RELAYER_API_KEY_ADDRESS (not needed for latency / P8).
     smoke: LIVE_SMOKE=1 (required), POLYGON_RPC_URLS (default publicnode, drpc).
     reconcile: read-only close-out (open orders of both keys, cash vs chain, positions); POLYGON_RPC_URLS.`;

export interface RunDeps {
  env: NodeJS.ProcessEnv;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** Tests: shorter waits / fewer samples. */
  options?: Partial<Omit<ProbeOptions, "maxRiskMicros">>;
  /** Installs SIGINT / SIGTERM handling; returns the uninstaller. */
  onSignal?: (handler: (sig: NodeJS.Signals) => void) => () => void;
  /** Hard exit after a signal when the run does not stop on its own. */
  exit?: (code: number) => void;
  /** Grace period after a signal before `exit` (ms). */
  signalGraceMs?: number;
  /** Tests: Polygon reads of the smoke instead of `POLYGON_RPC_URLS`. */
  onchain?: OnchainClient;
}

class UsageError extends Error {}

function parseCli(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      out: { type: "string", default: DEFAULT_OUT },
      "max-risk-usd": { type: "string", default: "5" },
      market: { type: "string" },
      complementary: { type: "boolean", default: false },
      "clob-url": { type: "string" },
      "gamma-url": { type: "string" },
      "data-url": { type: "string" },
      "relayer-url": { type: "string" },
      "ws-url": { type: "string" },
      "geoblock-url": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return null;
  if (positionals.length !== 1) throw new UsageError("Exactly one probe name (or `all`) is required");
  const which = positionals[0]!;
  const byName = new Map(PROBE_NAMES.map((n) => [n.toLowerCase(), n]));
  const probes: ProbeName[] =
    which.toLowerCase() === "all"
      ? [...ALL_ORDER]
      : byName.has(which.toLowerCase())
        ? [byName.get(which.toLowerCase())!]
        : [];
  if (probes.length === 0) throw new UsageError(`Unknown probe "${which}"`);
  let maxRisk: bigint;
  try {
    maxRisk = parseDec(values["max-risk-usd"], 6);
  } catch {
    throw new UsageError("--max-risk-usd must be a decimal number");
  }
  if (maxRisk <= 0n || maxRisk > MAX_PROBE_RISK_MICROS) throw new UsageError("--max-risk-usd must be > 0 and ≤ 5");
  return {
    probes,
    out: values.out,
    maxRisk,
    market: values.market,
    complementary: values.complementary,
    urls: {
      clob: values["clob-url"],
      gamma: values["gamma-url"],
      data: values["data-url"],
      relayer: values["relayer-url"],
      ws: values["ws-url"],
      geoblock: values["geoblock-url"],
    },
  };
}

const fileStamp = (iso: string) => iso.replace(/[:.]/g, "-");

function blocked(probe: ProbeName, reason: string, conclusion: string): ProbeResult {
  const now = new Date().toISOString();
  return {
    probe,
    status: "BLOCKED",
    startedAt: now,
    finishedAt: now,
    conclusion,
    observations: { abort: reason },
    raw: [],
  };
}

/** Runs the probes; returns the process exit code. */
export async function main(argv: string[], deps: RunDeps): Promise<number> {
  let cli: ReturnType<typeof parseCli>;
  try {
    cli = parseCli(argv);
  } catch (err) {
    deps.stderr(`${errorText(err)}\n${USAGE}`);
    return 2;
  }
  if (!cli) {
    deps.stdout(USAGE);
    return 0;
  }
  if (cli.probes.includes("smoke") && deps.env.LIVE_SMOKE !== "1") {
    deps.stderr("The live smoke trades on the real account: set LIVE_SMOKE=1 to run it");
    return 2;
  }
  const scrubber = new Scrubber();
  const log = (line: string) => deps.stderr(scrubber.text(line));
  let endpoints;
  let rpcUrls: string[];
  try {
    endpoints = resolveEndpoints(deps.env, cli.urls);
    rpcUrls = resolveRpcUrls(deps.env);
  } catch (err) {
    deps.stderr(errorText(err));
    return 2;
  }
  let creds: ProbeCredentials | null = null;
  let credsError: string | null = null;
  if (cli.probes.some((p) => PROBES[p].creds)) {
    try {
      creds = loadProbeCredentials(deps.env);
    } catch (err) {
      credsError = errorText(err); // names the keys, never the values
    }
  }
  const options: ProbeOptions = {
    ...DEFAULT_OPTIONS,
    ...deps.options,
    maxRiskMicros: cli.maxRisk,
    market: cli.market,
    complementary: cli.complementary,
  };
  const services = new ProbeServices(endpoints, creds, scrubber, { rpcUrls, onchain: deps.onchain });
  const shared: SharedState = { inventory: new Map(), cashBelowFloor: false };

  let interrupted: NodeJS.Signals | null = null;
  let current: { abort: AbortController; guard: ProbeGuard | null } | null = null;
  let hardTimer: NodeJS.Timeout | undefined;
  const uninstall = deps.onSignal?.((sig) => {
    const code = sig === "SIGINT" ? 130 : 143;
    if (interrupted) {
      deps.exit?.(code); // second signal: stop now
      return;
    }
    interrupted = sig;
    log(`${sig}: stopping, cancelling probe orders…`);
    current?.abort.abort();
    const g = current?.guard;
    void (async () => {
      try {
        await g?.cleanup();
      } catch (err) {
        log(`cleanup after ${sig}: ${errorText(err)}`);
      }
      hardTimer = setTimeout(() => deps.exit?.(code), deps.signalGraceMs ?? 15_000);
      hardTimer.unref();
    })();
  });

  const results: { result: ProbeResult; file: string | null; leftovers: boolean }[] = [];
  try {
    await mkdir(cli.out, { recursive: true });
    for (const name of cli.probes) {
      if (interrupted) break;
      const spec = PROBES[name];
      let result: ProbeResult;
      let leftovers = false;
      if (spec.creds && !creds)
        result = blocked(name, "precondition", `Probe credentials missing: ${credsError ?? "not loaded"}`);
      else if (spec.trading && shared.cashBelowFloor)
        result = blocked(name, "cash", "Wallet cash is below the $5 floor (seen by an earlier probe)");
      else {
        const abort = new AbortController();
        current = { abort, guard: null };
        const cur = current;
        const ctx = probeContext({
          probe: name,
          services,
          options,
          shared,
          scrubber,
          signal: abort.signal,
          log,
          onGuard: (g) => (cur.guard = g),
          keyNonce: spec.keyNonce,
        });
        log(`${name}: running`);
        try {
          result = await spec.run(ctx);
        } catch (err) {
          if (err instanceof ProbeAbort) {
            ctx.rec.note("abort", { reason: err.reason, ...err.details });
            if (err.reason === "cash") shared.cashBelowFloor = true;
            result = ctx.rec.finish(err.status, err.message);
          } else {
            ctx.rec.note("error", {
              name: err instanceof Error ? err.name : "Error",
              message: errorText(err),
              refused: err instanceof RiskRefused,
            });
            result = ctx.rec.finish("FAIL", `${err instanceof Error ? err.name : "Error"}: ${errorText(err)}`);
          }
        } finally {
          if (cur.guard) {
            let report: CleanupReport | null = null;
            try {
              report = await cur.guard.cleanup();
            } catch (err) {
              // Leftovers, or cleanup could not prove the wallet clean: either way the run fails.
              leftovers = true;
              report = err instanceof LeftoverOrdersError ? ((err as { report?: CleanupReport }).report ?? null) : null;
              log(`${name}: cleanup: ${errorText(err)}`);
            }
            ctx.rec.note("cleanup", report);
            try {
              await cur.guard.reconcile();
              const late = await cur.guard.cancelLate();
              if (late.length) {
                leftovers = true;
                ctx.rec.note("lateOrders", late);
                // A late order may have filled in part before the cancel: settle it into the inventory.
                await cur.guard.reconcile();
              }
            } catch (err) {
              // A failed final reconcile or late cancel cannot prove the wallet clean.
              leftovers = true;
              log(`${name}: reconcile: ${errorText(err)}`);
            }
            shared.inventory = cur.guard.inventory();
            ctx.rec.note("inventoryAfter", Object.fromEntries([...shared.inventory].map(([t, v]) => [t, usd(v)])));
          }
          current = null;
        }
        if (leftovers)
          result = {
            ...result!,
            status: "FAIL",
            conclusion: `LEFTOVER PROBE ORDERS after cleanup — cancel them by id. ${result!.conclusion}`,
          };
        if (interrupted)
          result = { ...result!, status: "FAIL", conclusion: `Interrupted by ${interrupted}. ${result!.conclusion}` };
      }
      const clean = scrubber.result(result!);
      let file: string | null = join(cli.out, `${fileStamp(clean.startedAt)}-${name}.json`);
      try {
        await writeFile(file, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o640 });
      } catch (err) {
        log(`${name}: cannot write ${file}: ${errorText(err)}`);
        file = null;
      }
      results.push({ result: clean, file, leftovers });
      deps.stdout(scrubber.text(`${name.padEnd(7)} ${clean.status.padEnd(8)} ${clean.conclusion.split("\n")[0]}`));
    }
  } catch (err) {
    log(`runner: ${errorText(err)}`);
    return 1;
  } finally {
    uninstall?.();
    clearTimeout(hardTimer);
    await services.close();
  }

  for (const r of results) if (r.file) deps.stdout(`  ${r.result.probe}: ${r.file}`);
  if (interrupted) return interrupted === "SIGINT" ? 130 : 143;
  return results.some((r) => r.result.status === "FAIL" || r.leftovers) ? 1 : 0;
}

/** Process signal wiring for the CLI. */
export function processSignals(handler: (sig: NodeJS.Signals) => void): () => void {
  const h = (sig: NodeJS.Signals) => handler(sig);
  process.on("SIGINT", h);
  process.on("SIGTERM", h);
  return () => {
    process.off("SIGINT", h);
    process.off("SIGTERM", h);
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await main(process.argv.slice(2), {
    env: process.env,
    stdout: (l) => process.stdout.write(`${l}\n`),
    stderr: (l) => process.stderr.write(`${l}\n`),
    onSignal: processSignals,
    exit: (c) => process.exit(c),
  });
  process.exit(code);
}
