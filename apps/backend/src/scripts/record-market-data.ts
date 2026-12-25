import { createWriteStream } from "node:fs";
import { parseArgs } from "node:util";
import { WebSocket } from "ws";
import { binanceStreamUrl, BINANCE_DEFAULT_URL } from "../venues/feeds/binance.js";
import { POLYBOLT_BTC } from "../venues/feeds/polybolt.js";
import { seriesEventSlug, seriesRefOf, type GammaSeries } from "../venues/polymarket/gamma.js";
import type { ReplaySource } from "../venues/sim/replay/records.js";

const USAGE = `Records public market data into the replay format: one {"t", "source", "msg"} JSON line per message, t = local
receive time in ms. Read-only: no account, no orders.

Usage (from apps/backend):
  node --conditions=development --import @swc-node/register/esm-register src/scripts/record-market-data.ts \\
    --out session.ndjson [options]

Options:
  --out FILE          Output file; must not exist
  --minutes N         Length of the recording (default: 30); Ctrl-C ends it earlier
  --series SLUG       Gamma series whose current and next windows are recorded; repeatable (default: btc-up-or-down-15m)
  --slug SLUG         A single market to record; repeatable
  --binance SYMBOL    Binance symbol: best prices and trades; repeatable (default: btcusdt)
  --gamma-poll SEC    Period of the Gamma requests (default: 15); a listing is written again only when it changed

Sources: Polymarket Gamma, the public market WebSocket and Binance. The Polymarket reference prices (PolyBolt) need CLOB
API credentials and are recorded only with RECORD_POLYBOLT_API_KEY, RECORD_POLYBOLT_SECRET and
RECORD_POLYBOLT_PASSPHRASE set. POLYMARKET_GAMMA_URL, POLYMARKET_WS_MARKET_URL, BINANCE_WS_URL and POLYBOLT_URL replace
the default endpoints.

A replay continues after a dropped connection from the book snapshots that follow it.
`;

function options() {
  try {
    const { values } = parseArgs({
      options: {
        help: { type: "boolean", short: "h", default: false },
        out: { type: "string" },
        minutes: { type: "string", default: "30" },
        series: { type: "string", multiple: true, default: ["btc-up-or-down-15m"] },
        slug: { type: "string", multiple: true, default: [] },
        binance: { type: "string", multiple: true, default: ["btcusdt"] },
        "gamma-poll": { type: "string", default: "15" },
      },
    });
    if (values.help) {
      console.log(USAGE);
      process.exit(0);
    }
    const minutes = Number(values.minutes);
    const gammaPollSec = Number(values["gamma-poll"]);
    if (!values.out) throw new Error("--out is required");
    if (!(minutes > 0)) throw new Error(`--minutes: expected a positive number, got ${values.minutes}`);
    if (!(gammaPollSec >= 1)) throw new Error(`--gamma-poll: expected at least 1, got ${values["gamma-poll"]}`);
    return { ...values, out: values.out, minutes, gammaPollSec };
  } catch (err) {
    console.error(`${(err as Error).message}\nTry --help.`);
    process.exit(2);
  }
}
const values = options();

const GAMMA = (process.env.POLYMARKET_GAMMA_URL ?? "https://gamma-api.polymarket.com").replace(/\/+$/, "");
const MARKET_WS = process.env.POLYMARKET_WS_MARKET_URL ?? "wss://ws-subscriptions-clob.polymarket.com/ws/market";
const BINANCE_WS = process.env.BINANCE_WS_URL ?? BINANCE_DEFAULT_URL;
const POLYBOLT = process.env.POLYBOLT_URL ?? "wss://ws-live-v2.polymarket.com/ws";
const pbCreds =
  process.env.RECORD_POLYBOLT_API_KEY && process.env.RECORD_POLYBOLT_SECRET && process.env.RECORD_POLYBOLT_PASSPHRASE
    ? {
        apiKey: process.env.RECORD_POLYBOLT_API_KEY,
        secret: process.env.RECORD_POLYBOLT_SECRET,
        passphrase: process.env.RECORD_POLYBOLT_PASSPHRASE,
      }
    : null;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const out = createWriteStream(values.out, { flags: "wx" });
const counts: Record<ReplaySource, number> = { market: 0, polybolt: 0, binance: 0, gamma: 0 };
let stopping = false;

function record(source: ReplaySource, msg: unknown): void {
  if (stopping) return;
  counts[source]++;
  out.write(`${JSON.stringify({ t: Date.now(), source, msg })}\n`);
}

/* ---------------------------------------------------------------- streams */

interface Stream {
  send(data: string): void;
  close(): void;
}

/** A connection silent for this long is dead even if no close arrived: every source answers pings or sends more often. */
const SILENT_MS = 30_000;

/** A WebSocket that reconnects 1 s after a drop or a silence; `onOpen` (re)sends the subscriptions. */
function stream(
  name: string,
  url: () => string,
  onOpen: (ws: WebSocket) => void,
  onMessage: (text: string, ws: WebSocket) => void,
  pingMs = 0,
  ping = "PING",
): Stream {
  let ws: WebSocket | null = null;
  let timer: NodeJS.Timeout | undefined;
  let watchdog: NodeJS.Timeout | undefined;
  const open = () => {
    const s = new WebSocket(url(), { handshakeTimeout: 10_000 });
    ws = s;
    let heardAt = Date.now();
    const heard = () => (heardAt = Date.now());
    watchdog = setInterval(() => {
      if (Date.now() - heardAt < SILENT_MS) return;
      console.warn(`${name}: silent for ${SILENT_MS / 1000} s`);
      s.terminate();
    }, 5_000);
    s.on("ping", heard);
    s.on("open", () => {
      console.log(`${name}: connected`);
      onOpen(s);
      if (pingMs > 0) timer = setInterval(() => s.readyState === WebSocket.OPEN && s.send(ping), pingMs);
    });
    s.on("message", (d) => {
      heard();
      onMessage(d.toString(), s);
    });
    s.on("error", (e) => console.error(`${name}: ${e.message}`));
    s.on("close", (code) => {
      clearInterval(timer);
      clearInterval(watchdog);
      if (stopping) return;
      console.warn(`${name}: closed ${code}, reconnecting`);
      setTimeout(open, 1_000);
    });
  };
  open();
  return {
    send: (data) => ws?.readyState === WebSocket.OPEN && ws.send(data),
    close: () => {
      clearInterval(timer);
      clearInterval(watchdog);
      ws?.close();
    },
  };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/* ---------------------------------------------------------------- gamma */

const lastJson = new Map<string, string>();
const tokens = new Set<string>();
const eventSlugs = new Set<string>();

function upsert(type: "series" | "event" | "market", data: Obj): void {
  const key = `${type}:${String(data.slug)}`;
  const json = JSON.stringify(data);
  if (lastJson.get(key) === json) return;
  lastJson.set(key, json);
  record("gamma", { type, data });
}

async function getJson(path: string): Promise<unknown> {
  const res = await fetch(`${GAMMA}${path}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`gamma ${path}: HTTP ${res.status}`);
  return res.json();
}

function tokensOf(m: Obj): string[] {
  const raw = typeof m.clobTokenIds === "string" ? parse(m.clobTokenIds) : m.clobTokenIds;
  return Array.isArray(raw) ? raw.map(String) : [];
}

/**
 * Event slugs of the window in progress and the next ones starting within 30 minutes. Gamma lists only some of a
 * series' windows, not always the current one, so a series named by window start gets its slugs from the clock.
 */
function currentWindows(series: Obj, now: number): string[] {
  const events = Array.isArray(series.events) ? series.events.filter(isObj) : [];
  const ref = seriesRefOf({ ...series, events } as unknown as GammaSeries);
  const until = now + 30 * 60_000;
  if (!ref)
    return events
      .filter((e) => Date.parse(String(e.endDate)) > now - 60_000 && Date.parse(String(e.startTime)) < until)
      .map((e) => String(e.slug));
  const slugs: string[] = [];
  const first = Math.floor((now / 1000 - 60) / ref.intervalSec) * ref.intervalSec;
  for (let start = first; start * 1000 < until; start += ref.intervalSec) slugs.push(seriesEventSlug(ref, start));
  return slugs;
}

/** Polls Gamma; returns the token ids not seen before. */
async function pollGamma(): Promise<string[]> {
  const found: string[] = [];
  const take = (m: Obj) => {
    for (const t of tokensOf(m)) {
      if (tokens.has(t)) continue;
      tokens.add(t);
      found.push(t);
    }
  };
  const now = Date.now();
  for (const slug of values.series) {
    const list = await getJson(`/series?slug=${encodeURIComponent(slug)}`);
    const series = Array.isArray(list) ? list.find(isObj) : undefined;
    if (!series) {
      console.warn(`gamma: series ${slug} not found`);
      continue;
    }
    upsert("series", series);
    for (const window of currentWindows(series, now)) eventSlugs.add(window);
  }
  // Windows recorded before are asked for again: their closing and result are part of the session.
  for (const eventSlug of eventSlugs) {
    const ev = await getJson(`/events/slug/${encodeURIComponent(eventSlug)}`);
    if (!isObj(ev)) continue;
    upsert("event", ev);
    for (const m of Array.isArray(ev.markets) ? ev.markets.filter(isObj) : []) take(m);
  }
  for (const slug of values.slug) {
    const m = await getJson(`/markets/slug/${encodeURIComponent(slug)}`);
    if (!isObj(m)) {
      console.warn(`gamma: market ${slug} not found`);
      continue;
    }
    upsert("market", m);
    take(m);
  }
  return found;
}

/* ---------------------------------------------------------------- main */

await pollGamma();
if (tokens.size === 0) console.warn("no markets found; recording the feeds only");

const market = stream(
  "market",
  () => MARKET_WS,
  (ws) => ws.send(JSON.stringify({ assets_ids: [...tokens], type: "market", custom_feature_enabled: true })),
  (text) => {
    if (text === "PONG") return;
    const msg = parse(text);
    if (msg !== undefined) record("market", msg);
  },
  10_000,
);

const binanceStreams = values.binance.flatMap((s) => [`${s.toLowerCase()}@bookTicker`, `${s.toLowerCase()}@aggTrade`]);
const binance = stream(
  "binance",
  () => binanceStreamUrl(BINANCE_WS, binanceStreams),
  () => {},
  (text) => {
    const msg = parse(text);
    if (isObj(msg) && isObj(msg.data)) record("binance", msg);
  },
);

const polybolt = pbCreds
  ? stream(
      "polybolt",
      () => POLYBOLT,
      (ws) => ws.send(JSON.stringify({ op: "auth", rid: "auth", auth: pbCreds })),
      (text, ws) => {
        const msg = parse(text);
        if (!isObj(msg)) return;
        if (msg.op === "authed") ws.send(JSON.stringify({ op: "subscribe", rid: "sub", subscriptions: POLYBOLT_BTC }));
        else if (msg.op === "error") console.error(`polybolt: ${String(msg.code)}`);
        else if (typeof msg.channel === "string" && isObj(msg.payload)) record("polybolt", msg);
      },
      30_000,
      '{"op":"ping"}',
    )
  : null;
if (!pbCreds) console.warn("polybolt: RECORD_POLYBOLT_API_KEY/_SECRET/_PASSPHRASE not set, not recorded");

const gammaTimer = setInterval(() => {
  pollGamma()
    .then((added) => {
      if (added.length > 0)
        market.send(JSON.stringify({ operation: "subscribe", assets_ids: added, custom_feature_enabled: true }));
    })
    .catch((err: unknown) => console.error(`gamma: ${err instanceof Error ? err.message : String(err)}`));
}, values.gammaPollSec * 1000);
const statsTimer = setInterval(() => console.log("recorded", counts), 60_000);

const stop = () => {
  if (stopping) return;
  stopping = true;
  clearInterval(gammaTimer);
  clearInterval(statsTimer);
  market.close();
  binance.close();
  polybolt?.close();
  out.end(() => {
    console.log(`${values.out}:`, counts);
    process.exit(0);
  });
};
setTimeout(stop, values.minutes * 60_000);
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
