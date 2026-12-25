import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { BinanceChannel, MarketChannel, PolyboltChannel } from "./channels.js";
import { GammaStore } from "./gamma.js";
import { maxBinanceId, nearest, readReplayFile, rebaseMsg, type Rebase, type ReplayRecord } from "./records.js";

/**
 * Market-data replay server (`SIM_DATA=replay:<file>`): plays an NDJSON session back on one
 * loopback port with the venue protocols, so the engine and the sim exchange connect to it with their production
 * clients and only the URLs change:
 *
 *   ws   /ws/market                 — Polymarket market channel      (`POLYMARKET_WS_MARKET_URL`)
 *   ws   /polybolt                  — PolyBolt price feed            (`POLYBOLT_URL`)
 *   ws   /binance/ws, /binance/stream — Binance spot streams         (`BINANCE_WS_URL` = the `/ws` base)
 *   http /markets/…, /events/…, /series… — Gamma reads              (`POLYMARKET_GAMMA_URL`)
 *   http /book?token_id=            — current replayed book (resync of `MarketWs`)
 *
 * Time: record `t` is played at `start + (t − t0) / speed` and every time field of the message is mapped the same
 * way, so the content always agrees with the wall clock (the engine runs on system time). Slug suffixes
 * (`<prefix>-<unix start>`) move by a whole number of `slugAlignSec` so series slugs stay on their grid.
 * With `alignSec` (speed 1 only) the whole session moves by a multiple of it instead: window starts in the file
 * land on real window starts of the wall clock (a 15-minute series rolls over at :00/:15/:30/:45) — playback then
 * joins mid-session (earlier records only build state) or waits for the next slot.
 * `loop` restarts the session after `loopGapMs` (aligned: at the next slot); state is reset and Binance ids are
 * shifted to keep increasing. Condition / token ids repeat in every loop.
 */

export interface ReplayServerOptions {
  records?: readonly ReplayRecord[];
  /** NDJSON file (used when `records` is not given). */
  file?: string;
  /** `SIM_REPLAY_SPEED` (default 1). */
  speed?: number;
  /** `SIM_REPLAY_LOOP` (default false). */
  loop?: boolean;
  /** Pause between loops, ms (default 1000; unaligned mode). */
  loopGapMs?: number;
  /** Align the session to the wall-clock grid of this many seconds (e.g. 900); speed must be 1. */
  alignSec?: number;
  /** Grid of the slug suffix shift in unaligned mode (default 900). */
  slugAlignSec?: number;
  /** Wall-clock start (default now). */
  startAt?: number;
  /** PolyBolt points kept per stream for the subscribe snapshot (default 120). */
  historySize?: number;
  host?: string;
  port?: number;
}

export interface ReplayStatus {
  iteration: number;
  /** Records played in the current iteration. */
  played: number;
  total: number;
  finished: boolean;
}

export interface ReplayServer {
  /** HTTP origin; also the Gamma base URL. */
  url: string;
  marketWsUrl: string;
  polyboltUrl: string;
  /** A `/ws` base for `BinanceFeed` / `binanceStreamUrl`. */
  binanceUrl: string;
  gammaUrl: string;
  /** Session ms → wall-clock ms in the current iteration. */
  toWall(t: number): number;
  /** Rebased unix-seconds slug suffix shift of the current iteration. */
  slugShiftSec(): number;
  status(): ReplayStatus;
  /** Resolves when a non-looping session has played its last record. */
  finished: Promise<void>;
  close(): Promise<void>;
}

export async function startReplayServer(o: ReplayServerOptions): Promise<ReplayServer> {
  const records = o.records ?? (o.file ? await readReplayFile(o.file) : null);
  if (!records || records.length === 0) throw new Error("replay: no records");
  const speed = o.speed ?? 1;
  if (!(speed > 0)) throw new Error(`replay: bad speed ${speed}`);
  if (o.alignSec !== undefined && (speed !== 1 || !(o.alignSec > 0)))
    throw new Error("replay: alignSec needs speed 1 and a positive grid");
  const t0 = records[0]!.t;
  const durMs = records[records.length - 1]!.t - t0;
  const start = o.startAt ?? Date.now();
  const slugGrid = o.alignSec ?? o.slugAlignSec ?? 900;
  const idStep = maxBinanceId(records) + 1n;

  // offset(k): wall = t + offset(k) at speed 1; the unaligned form generalises it to `start_k + (t − t0) / speed`.
  let rebaseFor: (k: number) => Rebase;
  if (o.alignSec !== undefined) {
    const grid = o.alignSec * 1000;
    let base = Math.floor((start - t0) / grid) * grid;
    if (start - base - t0 > durMs) base += grid;
    const period = Math.ceil((durMs + 1) / grid) * grid;
    rebaseFor = (k) => {
      const off = base + k * period;
      return { time: (t) => t + off, slugShiftSec: off / 1000, idShift: BigInt(k) * idStep };
    };
  } else {
    const gap = Math.max(1, o.loopGapMs ?? 1_000);
    rebaseFor = (k) => {
      const startK = start + k * (durMs / speed + gap);
      return {
        time: (t) => nearest(startK + (t - t0) / speed),
        slugShiftSec: nearest((startK - t0) / 1000 / slugGrid) * slugGrid,
        idShift: BigInt(k) * idStep,
      };
    };
  }

  const market = new MarketChannel();
  const polybolt = new PolyboltChannel(o.historySize);
  const binance = new BinanceChannel();
  const gamma = new GammaStore();

  /* ------------------------------------------------------------ playback */

  let iteration = 0;
  let i = 0;
  let rb = rebaseFor(0);
  let timer: NodeJS.Timeout | undefined;
  let resetDue = false;
  let closed = false;
  let finished = false;
  let resolveFinished!: () => void;
  const finishedP = new Promise<void>((r) => (resolveFinished = r));

  const play = (r: ReplayRecord) => {
    const msg = rebaseMsg(r.source, r.msg, rb);
    if (r.source === "market") market.apply(msg);
    else if (r.source === "polybolt") polybolt.apply(msg);
    else if (r.source === "binance") binance.apply(msg);
    else gamma.apply(msg);
  };

  const tick = () => {
    timer = undefined;
    if (closed) return;
    const now = Date.now();
    for (;;) {
      if (i >= records.length) {
        if (!o.loop) {
          finished = true;
          resolveFinished();
          return;
        }
        iteration++;
        i = 0;
        rb = rebaseFor(iteration);
        resetDue = true;
      }
      const due = rb.time(records[i]!.t);
      if (due > now) {
        timer = setTimeout(tick, due - now);
        return;
      }
      if (resetDue) {
        // The previous loop's state stays served until the next one starts.
        resetDue = false;
        market.reset();
        polybolt.reset();
        gamma.reset();
      }
      play(records[i++]!);
    }
  };

  /* ------------------------------------------------------------ transport */

  const sockets = new Set<Socket>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://replay");
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && url.pathname === "/book") {
      const snap = market.snapshot(url.searchParams.get("token_id") ?? "");
      if (!snap) return send(404, { error: "No orderbook exists for the requested token id" });
      const { event_type: _, ...book } = snap;
      return send(200, book);
    }
    const r = gamma.handle(req.method ?? "GET", url);
    if (r) return send(r.status, r.body);
    send(404, { error: "not found" });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const path = req.url ?? "/";
    const pathname = path.split("?")[0]!;
    let route: ((ws: WebSocket) => void) | null = null;
    if (pathname === "/ws/market") route = (ws) => market.connect(ws);
    else if (pathname === "/polybolt") route = (ws) => polybolt.connect(ws);
    else if (pathname.startsWith("/binance/")) route = (ws) => binance.connect(ws, path.slice("/binance".length));
    if (!route) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => route(ws));
  });

  const host = o.host ?? "127.0.0.1";
  await new Promise<void>((resolve) => server.listen(o.port ?? 0, host, resolve));
  const { port } = server.address() as AddressInfo;
  tick();

  const origin = `http://${host}:${port}`;
  return {
    url: origin,
    marketWsUrl: `ws://${host}:${port}/ws/market`,
    polyboltUrl: `ws://${host}:${port}/polybolt`,
    binanceUrl: `ws://${host}:${port}/binance/ws`,
    gammaUrl: origin,
    toWall: (t) => rb.time(t),
    slugShiftSec: () => rb.slugShiftSec,
    status: () => ({ iteration, played: i, total: records.length, finished }),
    finished: finishedP,
    close: async () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      market.close();
      polybolt.close();
      binance.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
