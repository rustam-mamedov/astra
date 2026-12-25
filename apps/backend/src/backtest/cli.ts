import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { BotRiskSchema, defaultParams, formatDec, type BotRisk } from "@astra/shared";
import {
  ASSETS,
  datasetRecords,
  datasetWindows,
  prepareDataset,
  TAIL_MS,
  timeMs,
  telonexRows,
  type Asset,
  type DatasetSpec,
} from "./data/dataset.js";
import { WINDOW_MS } from "./data/gamma.js";
import { mapLimit } from "./data/http.js";
import { Telonex, TelonexKeyMissing, type TelonexChannel } from "./data/telonex.js";
import { FIXTURE_IDENTITIES } from "../scripts/sim-fixture-identities.js";
import { getStrategy, STRATEGIES } from "../strategies/registry.js";
import { generateSimSession, SIM_SERIES } from "../venues/sim/replay/generate.js";
import { readReplayFile, type ReplayRecord } from "../venues/sim/replay/records.js";
import { DEFAULT_RISK, runBacktest, type BacktestRun } from "./host.js";

const USAGE = `Backtests a strategy: recorded market data goes through the production engine in virtual time, against the
matching model of the paper exchange.

Usage (from the repository root):
  pnpm --filter @astra/backend backtest <command> [options]

Commands:
  demo    Run on a built-in synthetic session. Needs no network, account, key or database.
  run     Run once, on prepared days (--asset, --from, --to) or on a recorded session (--records).
  sweep   Run a parameter grid on the prepared days, rank it, re-run the best on held-out days.
  fetch   Prepare days for run and sweep. Order books and trades come from Telonex, a paid service:
          set TELONEX_API_KEY. --no-telonex takes only the free data, which is not enough to trade on.

Options of demo, run and sweep:
  --params JSON      Strategy parameters over the defaults, e.g. '{"minMovePct":"0.2"}'
  --risk JSON        Risk settings of the bot over "no limits", e.g. '{"maxOrderUsd":"25"}'
  --budget USD       Bot budget (default: 1000)
  --latency-ms N     Time an order or a cancel takes to reach the exchange (default: 0, which is optimistic)
  --out FILE         Write the full result as JSON
  --json             Print the summary as JSON (demo and run)

Options of demo and run --records:
  --records FILE     Session in the replay format (see src/scripts/record-market-data.ts); run only
  --seed N           Seed of the synthetic session (default: 1); demo only
  --strategy ID      Strategy (default: crypto-updown-momentum)
  --market ID        Series or market the bot trades; repeatable (default: the BTC 15-minute series; in demo
                     the market made for the strategy). A strategy has a fixed list: an unknown ID prints it

Options of fetch, run and sweep on prepared days:
  --asset NAME       ${Object.keys(ASSETS).join(", ")} (default: btc)
  --from, --to TIME  UTC, YYYY-MM-DD or YYYY-MM-DDTHH:MM; --to is exclusive
  --book CHANNEL     Telonex book channel (default: book_snapshot_5)
  --book-step MS     Keep one book snapshot per step (default: 100)

Options of sweep:
  --grid JSON        Values to combine, e.g. '{"minMovePct":["0.1","0.2"]}'
  --holdout DAYS     Days at the end kept out of the ranking (default: 7)
  --min-trades N     Closed positions a run needs to be ranked (default: 30)
  --top N            Runs to repeat on the held-out days (default: 5)
  --jobs N           Runs at a time (default: CPUs - 2)

Prepared days are cached in ASTRA_BACKTEST_CACHE (default: apps/backend/.backtest-cache).
A result is a simulation. It does not include the latency you did not set, or the market's reaction to your orders.
`;

const STRATEGY = "crypto-updown-momentum";
const here = dirname(fileURLToPath(import.meta.url));
const CACHE = process.env.ASTRA_BACKTEST_CACHE ?? resolve(here, "../../.backtest-cache");

/** Default sweep grid: the momentum strategy's entry knobs (stake fixed, one entry a window). */
const DEFAULT_GRID: Record<string, unknown[]> = {
  entryWindowSec: [60, 120, 180, 300],
  minMovePct: ["0.05", "0.1", "0.2", "0.3", "0.5"],
  maxEntryPrice: ["0.7", "0.8", "0.9"],
  takeProfitPrice: ["0.97", "0.99"],
};
/** The latest version's defaults (a bot is created with every param), a $10 stake and one entry a window. */
const BASE_PARAMS: Record<string, unknown> = {
  ...defaultParams(getStrategy(STRATEGY)!.params),
  orderSizeUsd: "10",
  maxEntriesPerMarket: 1,
};

const log = (msg: string) => process.stderr.write(`${msg}\n`);

/** A mistake in the command line: printed without a stack, exit code 2. */
class UsageError extends Error {}

/** A path given on the command line: `pnpm --filter` runs the script in apps/backend, not where it was called. */
const fromCaller = (path: string) => resolve(process.env.INIT_CWD ?? ".", path);

const OPTIONS = {
  allowPositionals: true,
  options: {
    help: { type: "boolean", short: "h", default: false },
    records: { type: "string" },
    seed: { type: "string", default: "1" },
    strategy: { type: "string", default: STRATEGY },
    market: { type: "string", multiple: true },
    "latency-ms": { type: "string", default: "0" },
    asset: { type: "string", default: "btc" },
    from: { type: "string" },
    to: { type: "string" },
    book: { type: "string", default: "book_snapshot_5" },
    "book-step": { type: "string", default: "100" },
    "no-telonex": { type: "boolean", default: false },
    params: { type: "string", default: "{}" },
    risk: { type: "string", default: "{}" },
    budget: { type: "string", default: "1000" },
    grid: { type: "string" },
    holdout: { type: "string", default: "7" },
    "min-trades": { type: "string", default: "30" },
    top: { type: "string", default: "5" },
    jobs: { type: "string", default: String(Math.max(1, availableParallelism() - 2)) },
    out: { type: "string" },
    json: { type: "boolean", default: false },
  },
} as const;

function parseCommandLine() {
  try {
    return parseArgs(OPTIONS);
  } catch (err) {
    log(`${(err as Error).message}\nTry --help.`);
    process.exit(2);
  }
}
const { values: opt, positionals } = parseCommandLine();

/** A JSON object given on the command line. */
function jsonOption(name: string, text: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    // Reported below.
  }
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new UsageError(`--${name}: expected a JSON object, got ${text}`);
  return v as Record<string, unknown>;
}

function numberOption(name: "book-step" | "holdout" | "jobs" | "latency-ms" | "min-trades" | "seed" | "top"): number {
  const v = Number(opt[name]);
  if (!Number.isFinite(v) || v < (name === "jobs" ? 1 : 0) || opt[name].trim() === "")
    throw new UsageError(`--${name}: expected a number, got ${opt[name]}`);
  return v;
}

/**
 * The bot's risk settings: unlimited, with the `--risk` fields over them — validated like the API does (the host
 * creates the bot without it), e.g. `--risk '{"schedule":{"mode":"block","timezone":"America/New_York",…}}'`.
 */
function risk(): BotRisk {
  const r = BotRiskSchema.safeParse({ ...DEFAULT_RISK, ...jsonOption("risk", opt.risk) });
  if (r.success) return r.data;
  const i = r.error.issues[0];
  throw new UsageError(`--risk: ${i ? `${i.path.join(".")}: ${i.message}` : "invalid"}`);
}

function spec(): DatasetSpec {
  const asset = opt.asset as Asset;
  if (!(asset in ASSETS)) throw new UsageError(`--asset: expected one of ${Object.keys(ASSETS).join(", ")}`);
  if (!opt.from || !opt.to) throw new UsageError("--from and --to are required (YYYY-MM-DD, --to is exclusive)");
  if (timeMs(opt.from) >= timeMs(opt.to)) throw new UsageError("--from must be before --to");
  return {
    cacheDir: CACHE,
    asset,
    from: opt.from,
    to: opt.to,
    book: opt.book as TelonexChannel,
    bookStepMs: numberOption("book-step"),
  };
}

const usd = (v: bigint) => formatDec(v, 6, { maxFrac: 2 });
const pct = (v: bigint) => `${formatDec(v * 100n, 6, { maxFrac: 2 })}%`;

/** JSON with bigints as decimal strings (micros → USD). */
const toJson = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? formatDec(x, 6) : x), 2);

/* ---------------------------------------------------------------- summary */

interface Summary {
  params: Record<string, unknown>;
  from: string;
  to: string;
  error: string | null;
  trades: number;
  closed: number;
  wins: number;
  winRate: string | null;
  totalPnl: string;
  realizedPnl: string;
  fees: string;
  maxDrawdown: string;
  roi: string;
  wallMs: number;
}

function summarize(params: Record<string, unknown>, from: string, to: string, r: BacktestRun): Summary {
  const a = r.acct;
  return {
    params,
    from,
    to,
    error: r.error,
    trades: a?.tradesCount ?? 0,
    closed: a?.closedPositionsCount ?? 0,
    wins: a?.winsCount ?? 0,
    winRate: a && a.closedPositionsCount ? ((a.winsCount / a.closedPositionsCount) * 100).toFixed(1) : null,
    totalPnl: usd(r.live?.totalPnl ?? 0n),
    realizedPnl: usd(a?.realizedPnl ?? 0n),
    fees: usd(a?.feesPaid ?? 0n),
    maxDrawdown: usd(a?.maxDdUsd ?? 0n),
    roi: pct(r.live?.roi ?? 0n),
    wallMs: Math.round(r.stats.wallMs),
  };
}

const line = (s: Summary) =>
  `pnl ${s.totalPnl.padStart(9)}  trades ${String(s.trades).padStart(4)}  closed ${String(s.closed).padStart(4)}  win ${(s.winRate ?? "-").padStart(5)}%  dd ${s.maxDrawdown.padStart(8)}  fees ${s.fees.padStart(7)}  ${JSON.stringify(s.params)}`;

async function output(v: unknown): Promise<void> {
  if (opt.out) {
    const file = fromCaller(opt.out);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, toJson(v));
    log(`→ ${file}`);
  }
}

/* ---------------------------------------------------------------- commands */

async function fetchCmd(): Promise<void> {
  const s = spec();
  const tx = new Telonex(CACHE);
  const telonex = !opt["no-telonex"];
  if (telonex && !tx.hasKey) throw new TelonexKeyMissing();
  const r = await prepareDataset(s, telonexRows(tx), { log, telonex });
  const agree = r.windows.filter((w) => w.twapWinner != null && w.winner != null);
  const same = agree.filter((w) => w.twapWinner === w.winner).length;
  const empty = r.windows.filter((w) => telonex && w.bookFrames === 0).length;
  log(
    `windows: ${r.windows.length} (missing on Gamma ${r.missingWindows.length}${telonex ? `, without Telonex books ${empty}` : ""})`,
  );
  if (agree.length) log(`TWAP rule vs Gamma result: ${same}/${agree.length} agree`);
  await output(r);
}

async function runOnce(
  params: Record<string, unknown>,
  from: string,
  to: string,
): Promise<Summary & { run: BacktestRun }> {
  const s = spec();
  const fromMs = timeMs(from);
  const toMs = timeMs(to);
  const windows = await datasetWindows({ ...s, from, to });
  if (!windows.length) throw new Error(`no prepared windows in ${from} … ${to}: run \`fetch\` first`);
  const r = await runBacktest({
    records: datasetRecords(s, fromMs, toMs),
    strategyId: STRATEGY,
    params: { ...BASE_PARAMS, ...params },
    risk: risk(),
    marketIds: [ASSETS[s.asset]],
    budget: opt.budget,
    latencyMs: numberOption("latency-ms"),
    startMs: fromMs,
    endMs: toMs + TAIL_MS,
    onProgress: (t) => {
      if (!opt.json) log(`  ${new Date(t).toISOString().slice(0, 16)}`);
    },
  });
  return { ...summarize({ ...BASE_PARAMS, ...params }, from, to, r), run: r };
}

/** One run over a whole session (synthetic or recorded), with any strategy. */
async function runSession(
  records: ReplayRecord[],
  defaults: { marketIds: string[]; params?: Record<string, unknown> },
): Promise<void> {
  const manifest = getStrategy(opt.strategy);
  if (!manifest)
    throw new UsageError(`--strategy: expected one of ${STRATEGIES.map((s) => s.id).join(", ")}, got ${opt.strategy}`);
  const marketIds = opt.market ?? defaults.marketIds;
  const unknown = marketIds.find((id) => !manifest.markets.some((m) => m.id === id));
  if (unknown !== undefined)
    throw new UsageError(
      `--market: ${manifest.name} does not trade ${unknown}; expected one of\n${manifest.markets.map((m) => `  ${m.id}  ${m.title}`).join("\n")}`,
    );
  if (!records.length) throw new Error("the session has no records");
  const base = opt.strategy === STRATEGY ? BASE_PARAMS : defaultParams(manifest.params);
  const params = { ...base, ...defaults.params, ...jsonOption("params", opt.params) };
  const run = await runBacktest({
    records,
    strategyId: opt.strategy,
    params,
    risk: risk(),
    marketIds,
    budget: opt.budget,
    latencyMs: numberOption("latency-ms"),
    allLogs: true,
  });
  const iso = (t: number) => new Date(t).toISOString();
  await report(summarize(params, iso(run.stats.startMs), iso(run.stats.endMs), run), run);
}

/** The session's market made for each strategy; the momentum thresholds fit the calm synthetic BTC price. */
async function demoCmd(): Promise<void> {
  const { records, markets } = generateSimSession({
    seed: numberOption("seed"),
    tailSec: 960,
    identities: FIXTURE_IDENTITIES,
  });
  log("Synthetic market data: this shows how a run works and says nothing about the strategy's results.");
  if (opt.strategy === STRATEGY)
    return runSession(records, {
      marketIds: [SIM_SERIES.id],
      params: { minMovePct: "0.05", maxEntryPrice: "0.95" },
    });
  const market = opt.strategy === "favorite-near-resolution" ? markets.fav : markets.mm;
  return runSession(records, { marketIds: [market.conditionId] });
}

async function runCmd(): Promise<void> {
  if (opt.records) {
    const file = fromCaller(opt.records);
    if (!existsSync(file)) throw new UsageError(`--records: no such file: ${file}`);
    return runSession(await readReplayFile(file), { marketIds: [ASSETS.btc] });
  }
  const s = spec();
  const { run, ...sum } = await runOnce(jsonOption("params", opt.params), s.from, s.to);
  await report(sum, run);
}

async function report(sum: Summary, run: BacktestRun): Promise<void> {
  if (opt.json) process.stdout.write(`${toJson(sum)}\n`);
  else {
    for (const l of run.logs) log(`  ${new Date(l.ts).toISOString()} ${l.level.padEnd(5)} ${l.message}`);
    log(line(sum));
    // With --json the error is a field of the output: a sweep reads it from its child runs.
    if (run.error) {
      log(`error: ${run.error}`);
      process.exitCode = 1;
    }
  }
  await output({ summary: sum, trades: run.trades, equity: run.equity, logs: run.logs });
}

function gridOption(text: string): Record<string, unknown[]> {
  const g = jsonOption("grid", text);
  for (const [k, v] of Object.entries(g))
    if (!Array.isArray(v) || !v.length) throw new UsageError(`--grid: ${k} needs a list of values`);
  return g as Record<string, unknown[]>;
}

function grid(g: Record<string, unknown[]>): Record<string, unknown>[] {
  let out: Record<string, unknown>[] = [{}];
  for (const [k, vs] of Object.entries(g)) out = out.flatMap((p) => vs.map((v) => ({ ...p, [k]: v })));
  return out;
}

const execFileP = promisify(execFile);

/** One run in a child process (the engine is single-threaded; `--jobs` of them in parallel). */
async function runChild(params: Record<string, unknown>, from: string, to: string): Promise<Summary> {
  const args = [
    ...process.execArgv,
    fileURLToPath(import.meta.url),
    "run",
    "--json",
    "--asset",
    opt.asset,
    "--from",
    from,
    "--to",
    to,
    "--budget",
    opt.budget,
    "--book",
    opt.book,
    "--book-step",
    opt["book-step"],
    "--params",
    JSON.stringify(params),
    "--risk",
    opt.risk,
    "--latency-ms",
    opt["latency-ms"],
  ];
  const { stdout } = await execFileP(process.execPath, args, { maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(stdout) as Summary;
}

async function sweepCmd(): Promise<void> {
  const s = spec();
  const holdoutDays = numberOption("holdout");
  // On a window boundary: train and holdout share no window.
  const split = new Date(Math.round((timeMs(s.to) - holdoutDays * 86_400_000) / WINDOW_MS) * WINDOW_MS)
    .toISOString()
    .slice(0, 16);
  if (timeMs(split) <= timeMs(s.from)) throw new Error("--holdout leaves no training days");
  const combos = grid(opt.grid ? gridOption(opt.grid) : DEFAULT_GRID);
  const minTrades = numberOption("min-trades");
  log(
    `sweep: ${combos.length} combos, train ${s.from} … ${split}, holdout ${split} … ${s.to}, risk ${JSON.stringify(risk())}`,
  );
  let done = 0;
  const train = await mapLimit(combos, numberOption("jobs"), async (p) => {
    const r = await runChild({ ...BASE_PARAMS, ...p }, s.from, split);
    log(`[${++done}/${combos.length}] ${line(r)}`);
    return r;
  });
  const byPnl = (a: Summary, b: Summary) => Number(b.totalPnl) - Number(a.totalPnl);
  const ranked = train.filter((r) => !r.error && r.closed >= minTrades).sort(byPnl);
  const best = ranked.slice(0, numberOption("top"));
  log(`\ntrain top ${best.length} (of ${ranked.length} with ≥ ${minTrades} closed positions):`);
  for (const r of best) log(`  ${line(r)}`);
  const holdout = await mapLimit(best, numberOption("jobs"), (r) => runChild(r.params, split, s.to));
  log(`\nholdout ${split} … ${s.to}:`);
  for (const r of holdout) log(`  ${line(r)}`);
  const pick = holdout.find((r) => Number(r.totalPnl) > 0 && r.closed > 0);
  const verdict = pick
    ? {
        go: true,
        params: pick.params,
        reason: `best train combo profitable on the holdout: ${pick.totalPnl} USD over ${pick.closed} positions`,
      }
    : {
        go: false,
        params: best[0]?.params ?? null,
        reason: best.length
          ? "no train top combo is profitable on the holdout"
          : "no combo reached --min-trades on train",
      };
  log(`\nverdict: ${verdict.go ? "YES" : "NO"} — ${verdict.reason}`);
  const bot = verdict.params
    ? { strategyId: STRATEGY, marketSelection: [ASSETS[s.asset]], params: verdict.params, risk: risk() }
    : null;
  if (bot) log(`bot.create: ${JSON.stringify(bot)}`);
  await output({ verdict, bot, split, train, holdout });
}

const commands: Record<string, () => Promise<void>> = { demo: demoCmd, fetch: fetchCmd, run: runCmd, sweep: sweepCmd };
const name = positionals[0];
if (opt.help || name === undefined) {
  process.stdout.write(USAGE);
  process.exit(opt.help ? 0 : 2);
}
const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
if (!command) {
  log(`unknown command ${name}: expected ${Object.keys(commands).join(", ")}\nTry --help.`);
  process.exit(2);
}
command().catch((err: unknown) => {
  log(err instanceof Error ? err.message : String(err));
  process.exit(err instanceof UsageError ? 2 : 1);
});
