import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { decodeSecret, hmacSignature } from "../../polymarket/auth.js";
import { CONTRACTS } from "../../polymarket/constants.js";
import type { Address, VenueMarket } from "../../types.js";
import type { SimApiKey, SimWallets } from "../wallets.js";
import {
  fmt,
  SimExchangeCore,
  type SimCoreOptions,
  type SimOrder,
  type SimTrade,
  type SubmitBody,
  type TakerDelay,
} from "./core.js";
import type { MarketDataFactory } from "./market-data.js";
import { SimRateLimiter, STANDARD_TIER, type BucketKind, type BucketSpec, type TakeResult } from "./rate-limit.js";

/** User-channel connections per server (the engine opens one per account). */
const MAX_USER_CONNS = 1_024;

/** Constant-time string equality (credentials). */
function sameText(got: unknown, want: string): boolean {
  if (typeof got !== "string") return false;
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Sim exchange server: a loopback `node:http` CLOB (the routes `ClobClient` uses) plus the
 * user channel over `ws`, on one port. The engine points `CLOB_URL` / the user WS URL at it in `VENUE_MODE=sim`;
 * the client code, signing and parsing are the production ones.
 *
 * - Auth: L2 headers against the API keys `SimAccounts` registered in the shared `SimWallets` (HMAC over
 *   `ts + METHOD + path + body`, POLY_ADDRESS = the signer EOA); the order `owner` is the API key.
 * - Rate limits: Standard-tier token buckets per API key with `Poly-RateLimit-*` headers, 429 + Retry-After.
 * - Faults: a `failRate` share of requests fails like the venue does — 503 before processing, 500 after
 *   processing (the order may exist), or a hang past the client's header timeout (the socket is then dropped).
 * - Heartbeat: ids chain per API key, the first one is ""; no heartbeat for `heartbeatWindowMs` after one
 *   was sent cancels the key's live orders (one-shot until the next heartbeat).
 * - Redeem (sim only): `POST /sim/redeem {conditionId}` (L2) pays each share of a resolved market its payout
 *   (1 / 0, 0.5 / 0.5) at once → `{ payout }` (micros as a decimal string).
 * - Bench mode: a fixed latency on every response, no signature checks, every order accepted `live`.
 */

export interface SimExchangeOptions {
  wallets: SimWallets;
  marketData: MarketDataFactory;
  /** Markets known up front (others come from `lookupMarket`). */
  markets?: readonly VenueMarket[];
  lookupMarket?: (tokenId: string) => Promise<VenueMarket | null>;
  /** Share of trades that end FAILED and of HTTP requests that fail (`SIM_FAIL_RATE`), 0..1. */
  failRate?: number;
  /** Share of failing HTTP requests when it should differ from `failRate` (tests). */
  httpFailRate?: number;
  /** Taker delay of every market (`null` = none; default: per market). */
  takerDelay?: TakerDelay | null;
  /** Wallets never match each other (paper). */
  isolate?: boolean;
  /** EIP-712 domain of order ids and signatures, see `SimCoreOptions.exchange`. */
  exchange?: SimCoreOptions["exchange"];
  /** Model clock and `LevelTape` windows (tests), see `SimCoreOptions`. */
  now?: () => number;
  tapeWindowMs?: number;
  tapePoolWindowMs?: number;
  onFill?: SimCoreOptions["onFill"];
  /** MATCHED → MINED / CONFIRMED, ms (defaults: `SimCoreOptions`). */
  mineMs?: number;
  confirmMs?: number;
  bookWaitMs?: number;
  verifySignatures?: boolean;
  /** Buckets per API key; `false` disables rate limiting (default Standard tier). */
  rateLimits?: Record<BucketKind, BucketSpec> | false;
  /** Dead-man switch window (default 10 s). */
  heartbeatWindowMs?: number;
  /** Page size of `/data/orders` and `/data/trades` (default 100). */
  pageSize?: number;
  /** How long a hanging (fault-injected) request is held before its socket is dropped (default 6 s). */
  hangMs?: number;
  /** Allowed L2 timestamp skew, seconds (default 30). */
  maxSkewSec?: number;
  /**
   * Bench mode: fixed latency on every HTTP response, no matching; `fillEvery` fills every n-th order
   * `fillDelayMs` (default 50) after it was accepted.
   */
  bench?: { latencyMs: number; fillEvery?: number; fillDelayMs?: number };
  random?: () => number;
  host?: string;
  port?: number;

  /* Hooks of the persistent paper venue; unset in sim. */
  /** See `SimCoreOptions.takerGuard`. */
  takerGuard?: SimCoreOptions["takerGuard"];
  /** Request bodies above this many bytes are refused with 413 (paper: 1 MiB). */
  maxBodyBytes?: number;
  /**
   * Wraps every rate-limited route except the heartbeat (paper: the latency model and the commit wait). `run`
   * handles the request; what it returns (or throws) is the response.
   */
  around?: (r: RouteInfo, run: () => Promise<unknown>) => Promise<unknown>;
  /** Every user-channel message goes through it; `deliver` sends it (paper: once its change-set committed). */
  userEventGate?: (msg: Record<string, unknown>, deliver: () => void) => void;
  /** An accepted heartbeat (paper: `last_heartbeat_at`). */
  onHeartbeat?: (key: SimApiKey) => void;
  /** `POST /orders` places its items concurrently: one taker-delay hold per batch (paper). */
  concurrentBatch?: boolean;
  /**
   * Runs before the server listens (paper: restore the core, load the keys, seed the dead-man switch from the
   * persisted heartbeats).
   */
  beforeListen?: (core: SimExchangeCore, server: BeforeListen) => void | Promise<void>;
  /** Serve the sim-only `/sim/*` routes (default true; the paper venue exposes only the CLOB surface). */
  simRoutes?: boolean;
}

/** What `beforeListen` can prepare on the server. */
export interface BeforeListen {
  /**
   * Arms the dead-man switch of an API key as if it last heartbeated at `at` (epoch ms): its live orders are
   * cancelled `windowMs` after `at` unless a heartbeat comes first. The heartbeat chain restarts at "".
   */
  seedHeartbeat(apiKey: string, at: number, windowMs: number): void;
}

/** What `around` sees of a request. */
export interface RouteInfo {
  method: string;
  path: string;
  /** `POLY_API_KEY` header ("" when absent). */
  apiKey: string;
  body: string;
}

export interface SimExchange {
  /** CLOB base URL (`http://127.0.0.1:<port>`). */
  clobUrl: string;
  /** User channel URL (`ws://127.0.0.1:<port>/ws/user`). */
  userWsUrl: string;
  core: SimExchangeCore;
  wallets: SimWallets;
  /**
   * Resolves a market by hand (the fixture / tests); market data `market_resolved` does the same. `outcome`: the
   * winning token, a payout vector (micros per share, e.g. 0.5 / 0.5) or `"voided"`.
   */
  resolve(conditionId: string, outcome: string | readonly bigint[] | "voided"): void;
  /** Instant redeem, see `POST /sim/redeem`. */
  redeem(wallet: Address, conditionId: string): bigint;
  close(): Promise<void>;
}

const END_CURSOR = "LTE=";
const UNAUTHORIZED = "Unauthorized/Invalid api key";
const MAX_BATCH = 15;
const MAX_CANCEL = 1000;

class HttpFail extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: unknown = { error: message },
  ) {
    super(message);
  }
}

interface Req {
  method: string;
  path: string;
  query: URLSearchParams;
  body: string;
  raw: IncomingMessage;
}

interface UserConn {
  socket: WebSocket;
  key: SimApiKey | null;
  /** Lower-case condition ids; empty = every market. */
  markets: Set<string>;
}

export async function startSimExchange(o: SimExchangeOptions): Promise<SimExchange> {
  const random = o.random ?? Math.random;
  const failRate = o.failRate ?? 0;
  const httpFailRate = o.httpFailRate ?? failRate;
  const conns = new Set<UserConn>();
  const core = new SimExchangeCore({
    wallets: o.wallets,
    marketData: o.marketData,
    markets: o.markets,
    lookupMarket: o.lookupMarket,
    takerDelay: o.takerDelay,
    isolate: o.isolate,
    exchange: o.exchange,
    takerGuard: o.takerGuard,
    now: o.now,
    tapeWindowMs: o.tapeWindowMs,
    tapePoolWindowMs: o.tapePoolWindowMs,
    onFill: o.onFill,
    failRate,
    mineMs: o.mineMs,
    confirmMs: o.confirmMs,
    bookWaitMs: o.bookWaitMs,
    verifySignatures: o.verifySignatures,
    bench: o.bench !== undefined,
    benchFillEvery: o.bench?.fillEvery,
    benchFillDelayMs: o.bench?.fillDelayMs,
    random,
    events: {
      onUserEvent: (owner, market, msg) => {
        const deliver = () => {
          const text = JSON.stringify(msg);
          for (const c of conns) {
            if (c.key?.apiKey !== owner || (c.markets.size > 0 && !c.markets.has(market.toLowerCase()))) continue;
            c.socket.send(text);
          }
        };
        if (o.userEventGate) o.userEventGate(msg, deliver);
        else deliver();
      },
    },
  });
  const limiter = o.rateLimits === false ? null : new SimRateLimiter(o.rateLimits ?? STANDARD_TIER);
  /** `windowMs`: a seeded entry's own window (`BeforeListen.seedHeartbeat`). */
  const heartbeats = new Map<string, { id: string; at: number; windowMs?: number }>();
  const pageSize = o.pageSize ?? 100;
  const windowMs = o.heartbeatWindowMs ?? 10_000;
  const sockets = new Set<Socket>();
  const hangs = new Set<NodeJS.Timeout>();

  const deadMan = setInterval(() => {
    const now = Date.now();
    for (const [key, hb] of heartbeats) {
      if (now - hb.at <= (hb.windowMs ?? windowMs)) continue;
      heartbeats.delete(key);
      core.cancelOwner(key);
    }
  }, 500);
  deadMan.unref();

  /* ------------------------------------------------------------ auth */

  const hdr = (r: Req, name: string): string => {
    const v = r.raw.headers[name.toLowerCase()];
    return typeof v === "string" ? v : "";
  };

  const l2 = (r: Req): SimApiKey => {
    const key = o.wallets.byApiKey(hdr(r, "POLY_API_KEY"));
    if (!key || !sameText(hdr(r, "POLY_PASSPHRASE"), key.passphrase)) throw new HttpFail(401, UNAUTHORIZED);
    if (hdr(r, "POLY_ADDRESS").toLowerCase() !== key.signer.toLowerCase()) throw new HttpFail(401, UNAUTHORIZED);
    const ts = Number(hdr(r, "POLY_TIMESTAMP"));
    if (!Number.isSafeInteger(ts) || Math.abs(ts - Math.floor(Date.now() / 1000)) > (o.maxSkewSec ?? 30))
      throw new HttpFail(401, UNAUTHORIZED);
    const want = Buffer.from(
      hmacSignature(decodeSecret(key.secret), ts, r.method, r.path, r.body === "" ? null : r.body),
    );
    const got = Buffer.from(hdr(r, "POLY_SIGNATURE"));
    if (want.length !== got.length || !timingSafeEqual(want, got)) throw new HttpFail(401, UNAUTHORIZED);
    return key;
  };

  const limit = (res: ServerResponse, key: string, kind: BucketKind, cost: number): void => {
    if (!limiter) return;
    const t: TakeResult = limiter.take(key, kind, cost);
    res.setHeader("Poly-RateLimit-Remaining", String(t.remaining));
    res.setHeader("Poly-RateLimit-Reset", String(t.resetSec));
    res.setHeader("Poly-RateLimit-Tier", "standard");
    if (!t.ok) {
      res.setHeader("Retry-After", String(t.retryAfterSec));
      throw new HttpFail(429, "Too Many Requests");
    }
  };

  const json = (r: Req): unknown => {
    try {
      return r.body === "" ? null : JSON.parse(r.body);
    } catch {
      throw new HttpFail(400, "Invalid order payload");
    }
  };

  const page = <T>(
    items: T[],
    cursor: string | null,
  ): { data: T[]; next_cursor: string; limit: number; count: number } => {
    const offset = cursor && cursor !== END_CURSOR ? Number(Buffer.from(cursor, "base64").toString("utf8")) || 0 : 0;
    const data = items.slice(offset, offset + pageSize);
    const end = offset + pageSize >= items.length;
    return {
      data,
      next_cursor: end ? END_CURSOR : Buffer.from(String(offset + pageSize)).toString("base64"),
      limit: pageSize,
      count: data.length,
    };
  };

  const marketOf = async (r: Req) => {
    const token = r.query.get("token_id") ?? "";
    const m = token ? await core.resolveToken(token) : undefined;
    if (!m) throw new HttpFail(404, "No orderbook exists for the requested token id");
    return { m, token };
  };

  const cancelInto = (
    key: SimApiKey,
    id: string,
    out: { canceled: string[]; not_canceled: Record<string, string> },
  ) => {
    const why = core.cancel(key, id);
    if (why === null) out.canceled.push(id);
    else out.not_canceled[id] = why;
  };

  // `/data/order(s)` see only the orders of the calling API key; trades are the wallet's.
  const ownOrders = (key: SimApiKey): SimOrder[] => [...core.orders.values()].filter((x) => x.owner === key.apiKey);
  const ownTrades = (key: SimApiKey): SimTrade[] => core.trades.filter((t) => core.involves(t, key.wallet));

  /* ------------------------------------------------------------ routes */

  type Handler = (r: Req, res: ServerResponse) => unknown;
  const routes: { method: string; path: RegExp; kind: BucketKind | null; h: Handler }[] = [];
  const route = (method: string, path: string, kind: BucketKind | null, h: Handler) => {
    routes.push({ method, path: new RegExp(`^${path.replace(/:\w+/g, "([^/]+)")}$`), kind, h });
  };

  route("GET", "/time", null, () => Math.floor(Date.now() / 1000));
  route("GET", "/tick-size", "read", async (r) => ({ minimum_tick_size: (await marketOf(r)).m.tickSize }));
  route("GET", "/neg-risk", "read", async (r) => ({ neg_risk: (await marketOf(r)).m.negRisk }));
  route("GET", "/book", "read", async (r) => {
    const { m, token } = await marketOf(r);
    const b = await core.book(token);
    const lv = (l: { price: bigint; size: bigint }) => ({ price: fmt(l.price), size: fmt(l.size) });
    return {
      market: m.conditionId,
      asset_id: token,
      timestamp: String(b?.timestamp || Date.now()),
      hash: randomBytes(20).toString("hex"),
      // Venue order: bids ascending, asks descending (best last).
      bids: [...(b?.bids ?? [])].reverse().map(lv),
      asks: [...(b?.asks ?? [])].reverse().map(lv),
      min_order_size: fmt(m.minOrderSize),
      tick_size: m.tickSize,
      neg_risk: m.negRisk,
      last_trade_price: "",
    };
  });
  route("GET", "/clob-markets/:id", "read", (r) => {
    const id = r.path.split("/")[2] ?? "";
    const m = core.marketById(id);
    if (!m) throw new HttpFail(404, "market not found");
    const fs = m.feesEnabled ? m.feeSchedule : null;
    return {
      nr: m.negRisk,
      mts: m.tickSize,
      mos: fmt(m.minOrderSize),
      t: m.tokens.map((t) => ({ t: t.tokenId, o: t.outcome })),
      fd: fs ? { r: fmt(fs.rate), e: fs.exponent, to: fs.takerOnly } : null,
    };
  });
  route("GET", "/auth/ban-status/closed-only", "read", (r) => {
    l2(r);
    return { closed_only: false };
  });
  route("GET", "/balance-allowance", "read", (r) => {
    const key = l2(r);
    if (r.query.get("signature_type") !== "3") throw new HttpFail(400, "invalid signature_type");
    const w = o.wallets.wallet(key.wallet);
    const type = r.query.get("asset_type");
    const balance =
      type === "CONDITIONAL"
        ? o.wallets.shares(key.wallet, r.query.get("token_id") ?? "")
        : o.wallets.balance(key.wallet);
    const max = w.approvalsOk ? ((1n << 256n) - 1n).toString() : "0";
    const x = o.exchange ?? CONTRACTS;
    return { balance: balance.toString(), allowances: { [x.exchange]: max, [x.negRiskExchange]: max } };
  });
  route("GET", "/balance-allowance/update", "read", (r) => {
    l2(r);
    return "";
  });
  route("POST", "/order", "order", async (r) => {
    const key = l2(r);
    const body: SubmitBody = await core.place(key, json(r));
    if (!body.success) throw new HttpFail(400, body.errorMsg, body);
    return body;
  });
  route("POST", "/orders", "order", async (r) => {
    const key = l2(r);
    const items = json(r);
    if (!Array.isArray(items) || items.length === 0) throw new HttpFail(400, "Invalid order payload");
    if (o.concurrentBatch) return Promise.all(items.map((it) => core.place(key, it)));
    const out: SubmitBody[] = [];
    for (const it of items) out.push(await core.place(key, it));
    return out;
  });
  route("DELETE", "/order", "cancel", (r) => {
    const key = l2(r);
    const b = json(r) as { orderID?: unknown } | null;
    if (typeof b?.orderID !== "string") throw new HttpFail(400, "Invalid order payload");
    const x = core.orders.get(b.orderID.toLowerCase());
    // A matched order answers `not_canceled` (`already matched`); a cancelled or unknown one is a 500.
    if (!x || x.wallet !== key.wallet || x.status === "CANCELED" || x.status === "CANCELED_MARKET_RESOLVED")
      throw new HttpFail(500, "there are no matching orders");
    const out = { canceled: [] as string[], not_canceled: {} as Record<string, string> };
    cancelInto(key, b.orderID, out);
    return out;
  });
  route("DELETE", "/orders", "cancel", (r) => {
    const key = l2(r);
    const ids = json(r);
    if (!Array.isArray(ids)) throw new HttpFail(400, "Invalid order payload");
    const out = { canceled: [] as string[], not_canceled: {} as Record<string, string> };
    for (const id of ids) cancelInto(key, String(id), out);
    return out;
  });
  route("GET", "/data/order/:id", "read", (r) => {
    const key = l2(r);
    const x = core.orders.get((r.path.split("/")[3] ?? "").toLowerCase());
    return x && x.owner === key.apiKey ? core.orderJson(x) : null;
  });
  route("GET", "/data/orders", "read", (r) => {
    const key = l2(r);
    const q = r.query;
    const live = ownOrders(key).filter(
      (x) =>
        x.status === "LIVE" &&
        (!q.get("market") || x.market.conditionId.toLowerCase() === q.get("market")!.toLowerCase()) &&
        (!q.get("asset_id") || x.tokenId === q.get("asset_id")) &&
        (!q.get("id") || x.id === q.get("id")!.toLowerCase()),
    );
    return page(
      live.map((x) => core.orderJson(x)),
      q.get("next_cursor"),
    );
  });
  route("GET", "/data/trades", "read", (r) => {
    const key = l2(r);
    const q = r.query;
    const after = q.get("after") ? Number(q.get("after")) * 1000 : null;
    const before = q.get("before") ? Number(q.get("before")) * 1000 : null;
    const list = ownTrades(key).filter(
      (t) =>
        (!q.get("market") || t.market.conditionId.toLowerCase() === q.get("market")!.toLowerCase()) &&
        (!q.get("asset_id") ||
          t.assetId === q.get("asset_id") ||
          t.makers.some((mk) => mk.wallet === key.wallet && mk.assetId === q.get("asset_id"))) &&
        (after === null || t.matchTime >= after) &&
        (before === null || t.matchTime <= before + 999),
    );
    return page(
      list.map((t) => core.tradeJson(t, key.apiKey, key.wallet)),
      q.get("next_cursor"),
    );
  });
  route("POST", "/v1/heartbeats", "read", (r) => {
    const key = l2(r);
    const b = json(r) as { heartbeat_id?: unknown } | null;
    const cur = heartbeats.get(key.apiKey);
    const sent = typeof b?.heartbeat_id === "string" ? b.heartbeat_id : null;
    if (sent === null || (cur ? sent !== cur.id : sent !== "")) {
      throw new HttpFail(400, "Invalid Heartbeat ID", { error: "Invalid Heartbeat ID", heartbeat_id: cur?.id ?? "" });
    }
    const next = { id: randomBytes(8).toString("hex"), at: Date.now() };
    heartbeats.set(key.apiKey, next);
    o.onHeartbeat?.(key);
    return { heartbeat_id: next.id };
  });
  if (o.simRoutes !== false) {
    route("POST", "/sim/redeem", null, (r) => {
      const key = l2(r);
      const b = json(r) as { conditionId?: unknown } | null;
      if (typeof b?.conditionId !== "string") throw new HttpFail(400, "conditionId required");
      if (!o.wallets.resolution(b.conditionId)) throw new HttpFail(400, `market ${b.conditionId} is not resolved`);
      return { payout: fmt(core.redeem(key.wallet, b.conditionId)) };
    });
  }

  /* ------------------------------------------------------------ dispatch */

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

  const send = (res: ServerResponse, status: number, body: unknown) => {
    if (res.destroyed || res.writableEnded) return;
    const text = typeof body === "string" ? body : JSON.stringify(body ?? null);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(text);
  };

  /** A fault for this request: 503 before, 500 after processing, or a hang (the client times out). */
  const fault = (path: string): "before" | "after" | "hang" | null => {
    if (httpFailRate <= 0 || path === "/time" || path.startsWith("/sim/") || random() >= httpFailRate) return null;
    const k = random();
    return k < 1 / 3 ? "before" : k < 2 / 3 ? "after" : "hang";
  };

  const cost = (kind: BucketKind, r: Req): number => {
    if (kind === "read") return 1;
    if (r.method === "POST" && r.path === "/orders") {
      const n = (json(r) as unknown[] | null)?.length ?? 1;
      if (n > MAX_BATCH) throw new HttpFail(400, `Too many orders in payload, max allowed: ${MAX_BATCH}`);
      return Math.max(1, n);
    }
    if (r.method === "DELETE" && r.path === "/orders") {
      const n = (json(r) as unknown[] | null)?.length ?? 1;
      if (n > MAX_CANCEL) throw new HttpFail(400, `Too many orders in payload, max allowed: ${MAX_CANCEL}`);
      return Math.max(1, n);
    }
    return 1;
  };

  const handle = async (raw: IncomingMessage, res: ServerResponse, body: string) => {
    const url = new URL(raw.url ?? "/", "http://sim");
    const r: Req = { method: raw.method ?? "GET", path: url.pathname, query: url.searchParams, body, raw };
    if (o.bench) await sleep(o.bench.latencyMs);
    try {
      const hit = routes.find((x) => x.method === r.method && x.path.test(r.path));
      if (!hit) throw new HttpFail(404, "not found");
      if (hit.kind) limit(res, hdr(r, "POLY_API_KEY") || (raw.socket.remoteAddress ?? ""), hit.kind, cost(hit.kind, r));
      const f = fault(r.path);
      if (f === "before") throw new HttpFail(503, "Service Unavailable");
      const wrap = o.around && hit.kind !== null && r.path !== "/v1/heartbeats";
      const run = async () => hit.h(r, res);
      const out = wrap
        ? await o.around!({ method: r.method, path: r.path, apiKey: hdr(r, "POLY_API_KEY"), body: r.body }, run)
        : await run();
      if (f === "after") throw new HttpFail(500, "Internal Server Error");
      if (f === "hang") {
        const t = setTimeout(() => {
          hangs.delete(t);
          raw.socket.destroy();
        }, o.hangMs ?? 6_000);
        hangs.add(t);
        return;
      }
      send(res, 200, out);
    } catch (err) {
      if (err instanceof HttpFail) send(res, err.status, err.body);
      else send(res, 500, { error: (err as Error).message });
    }
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (c: Buffer) => {
      if (tooLarge) return;
      size += c.length;
      if (o.maxBodyBytes === undefined || size <= o.maxBodyBytes) return void chunks.push(c);
      tooLarge = true;
      chunks.length = 0;
      res.setHeader("connection", "close");
      res.on("finish", () => req.socket.destroy());
      send(res, 413, { error: "Payload Too Large" });
    });
    req.on("end", () => {
      if (!tooLarge) void handle(req, res, Buffer.concat(chunks).toString("utf8"));
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });

  /* ------------------------------------------------------------ user channel */

  // Client frames are PING / auth / (un)subscribe: small; the connection count is bounded like the HTTP body size.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    if ((req.url ?? "").split("?")[0] !== "/ws/user") return socket.destroy();
    if (conns.size >= MAX_USER_CONNS) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  wss.on("connection", (socket: WebSocket) => {
    const c: UserConn = { socket, key: null, markets: new Set() };
    conns.add(c);
    socket.on("close", () => conns.delete(c));
    socket.on("message", (data) => {
      const text = data.toString();
      if (text === "PING") return socket.send("PONG");
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      const markets = Array.isArray(m.markets) ? m.markets.map((x) => String(x).toLowerCase()) : [];
      if (m.auth !== undefined) {
        const a = (m.auth ?? {}) as Record<string, unknown>;
        const key = o.wallets.byApiKey(String(a.apiKey ?? ""));
        if (!key || !sameText(a.secret, key.secret) || !sameText(a.passphrase, key.passphrase))
          return socket.close(4401, UNAUTHORIZED);
        c.key = key;
        c.markets = new Set(markets);
        return;
      }
      if (m.operation === "subscribe") for (const x of markets) c.markets.add(x);
      else if (m.operation === "unsubscribe") for (const x of markets) c.markets.delete(x);
    });
  });

  // A dropped key (paper wallet closed) loses its user-channel connections and its dead-man state at once; REST
  // stops authenticating it because `l2` looks the key up on every request.
  const offDrop = o.wallets.onKeyDropped((k) => {
    heartbeats.delete(k.apiKey);
    for (const c of conns) {
      if (c.key?.apiKey !== k.apiKey) continue;
      c.key = null;
      c.socket.close(4401, UNAUTHORIZED);
    }
  });

  try {
    await o.beforeListen?.(core, {
      seedHeartbeat: (apiKey, at, window) => {
        if (!heartbeats.has(apiKey)) heartbeats.set(apiKey, { id: "", at, windowMs: window });
      },
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(o.port ?? 0, o.host ?? "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (err) {
    clearInterval(deadMan);
    offDrop();
    await core.close();
    throw err;
  }
  const { port } = server.address() as AddressInfo;
  const host = o.host ?? "127.0.0.1";
  let closed = false;

  return {
    clobUrl: `http://${host}:${port}`,
    userWsUrl: `ws://${host}:${port}/ws/user`,
    core,
    wallets: o.wallets,
    resolve: (conditionId, outcome) => core.resolveMarket(conditionId, outcome),
    redeem: (wallet, conditionId) => core.redeem(wallet, conditionId),
    close: async () => {
      if (closed) return;
      closed = true;
      clearInterval(deadMan);
      offDrop();
      for (const t of hangs) clearTimeout(t);
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await core.close();
    },
  };
}
