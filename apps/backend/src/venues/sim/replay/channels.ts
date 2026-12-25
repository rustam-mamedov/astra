import { formatDec, parseDecRound } from "@astra/shared";
import type { WebSocket } from "ws";
import { L2Book } from "../../polymarket/market-ws.js";

/**
 * The three streaming channels of the replay server, each speaking the venue protocol the
 * production client expects, so `MarketWs`, `PolyboltClient` and `BinanceFeed` run unchanged against it:
 *
 * - market WS: per-connection asset subscriptions (`type: "market"` first frame, then `operation`
 *   frames), the current `book` of every newly subscribed asset, events filtered to the subscribed assets,
 *   custom-feature events (`new_market`, `market_resolved`, `best_bid_ask`) only when enabled, text PING → PONG;
 * - PolyBolt: auth → `authed`, per-item `subscribed` / `unsubscribed` acks, a snapshot of the recent points
 *   after each subscribe, `seq` dense per channel per connection, `{"op":"ping"}` → `pong`;
 * - Binance: `/ws` (raw payloads, `SUBSCRIBE` / `UNSUBSCRIBE` / `LIST_SUBSCRIPTIONS`) and
 *   `/stream?streams=a/b` (combined `{stream, data}` frames); no snapshot on subscribe, like the venue.
 *
 * Records reach `apply` already rebased; channels keep only the state a late subscriber needs.
 */

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function sendJson(socket: WebSocket, v: unknown): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(v));
}

function parse(text: string): Obj | null {
  try {
    const v = JSON.parse(text) as unknown;
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

const micros = (v: unknown): bigint => parseDecRound(String(v), 6, "halfEven");

/* ---------------------------------------------------------------- market WS */

interface AssetBook {
  market: string;
  book: L2Book;
  hash: string | null;
  timestamp: string;
  tickSize: string | null;
  minOrderSize: string | null;
}

interface MarketConn {
  socket: WebSocket;
  assets: Set<string>;
  custom: boolean;
}

const assetOf = (m: Obj): string => String(m.asset_id ?? m.token_id ?? "");

export class MarketChannel {
  private readonly books = new Map<string, AssetBook>();
  private readonly conns = new Set<MarketConn>();

  connect(socket: WebSocket): void {
    const c: MarketConn = { socket, assets: new Set(), custom: false };
    this.conns.add(c);
    socket.on("close", () => this.conns.delete(c));
    socket.on("message", (data) => {
      const text = data.toString();
      if (text === "PING") return socket.send("PONG");
      const m = parse(text);
      if (!m || !Array.isArray(m.assets_ids)) return;
      const ids = m.assets_ids.map(String);
      if (m.operation === "unsubscribe") {
        for (const id of ids) c.assets.delete(id);
        return;
      }
      if (m.operation !== "subscribe") {
        // The first frame (`type: "market"`) sets the subscription.
        c.assets.clear();
        c.custom = m.custom_feature_enabled === true;
      } else if (m.custom_feature_enabled === true) c.custom = true;
      const added = ids.filter((id) => !c.assets.has(id));
      for (const id of added) c.assets.add(id);
      const snaps = added.map((id) => this.snapshot(id)).filter((s) => s !== null);
      if (snaps.length) sendJson(socket, snaps);
    });
  }

  /** The venue `book` event for the current state of `assetId` (also `GET /book`). */
  snapshot(assetId: string): Obj | null {
    const b = this.books.get(assetId);
    if (!b) return null;
    const lv = (side: "BUY" | "SELL") =>
      b.book
        .levels(side)
        .reverse() // the venue lists the best level last
        .map((l) => ({ price: formatDec(l.price), size: formatDec(l.size) }));
    const out: Obj = {
      event_type: "book",
      market: b.market,
      asset_id: assetId,
      timestamp: b.timestamp,
      hash: b.hash ?? "",
      bids: lv("BUY"),
      asks: lv("SELL"),
    };
    if (b.tickSize !== null) out.tick_size = b.tickSize;
    if (b.minOrderSize !== null) out.min_order_size = b.minOrderSize;
    return out;
  }

  apply(msg: unknown): void {
    for (const m of Array.isArray(msg) ? msg : [msg]) if (isObj(m)) this.applyOne(m);
  }

  reset(): void {
    this.books.clear();
  }

  close(): void {
    for (const c of this.conns) c.socket.terminate();
  }

  private applyOne(m: Obj): void {
    const type = m.event_type ?? m.type;
    const ts = m.timestamp === undefined ? String(Date.now()) : String(m.timestamp);
    switch (type) {
      case "book": {
        const id = assetOf(m);
        const prev = this.books.get(id);
        const book = new L2Book();
        const levels = (v: unknown) =>
          Array.isArray(v) ? v.filter(isObj).map((l) => ({ price: micros(l.price), size: micros(l.size) })) : [];
        book.replace(levels(m.bids), levels(m.asks));
        this.books.set(id, {
          market: String(m.market),
          book,
          hash: typeof m.hash === "string" ? m.hash : null,
          timestamp: ts,
          tickSize: m.tick_size === undefined ? (prev?.tickSize ?? null) : String(m.tick_size),
          minOrderSize: m.min_order_size === undefined ? (prev?.minOrderSize ?? null) : String(m.min_order_size),
        });
        return this.forward(m, [id]);
      }
      case "price_change": {
        const changes = Array.isArray(m.price_changes) ? m.price_changes.filter(isObj) : [];
        for (const ch of changes) {
          const id = assetOf(ch);
          let b = this.books.get(id);
          if (!b)
            this.books.set(
              id,
              (b = {
                market: String(m.market),
                book: new L2Book(),
                hash: null,
                timestamp: ts,
                tickSize: null,
                minOrderSize: null,
              }),
            );
          b.book.set(ch.side === "SELL" ? "SELL" : "BUY", micros(ch.price), micros(ch.size));
          if (typeof ch.hash === "string") b.hash = ch.hash;
          b.timestamp = ts;
        }
        for (const c of this.conns) {
          const mine = changes.filter((ch) => c.assets.has(assetOf(ch)));
          if (mine.length) sendJson(c.socket, { ...m, price_changes: mine });
        }
        return;
      }
      case "tick_size_change": {
        const b = this.books.get(assetOf(m));
        if (b && m.new_tick_size !== undefined) b.tickSize = String(m.new_tick_size);
        return this.forward(m, [assetOf(m)]);
      }
      case "new_market":
        for (const c of this.conns) if (c.custom) sendJson(c.socket, m);
        return;
      case "market_resolved": {
        const ids = [m.assets_ids, m.asset_ids, m.token_ids].find(Array.isArray)?.map(String) ?? [];
        return this.forward(m, ids, true);
      }
      case "best_bid_ask":
        return this.forward(m, [assetOf(m)], true);
      default:
        return this.forward(m, [assetOf(m)]);
    }
  }

  private forward(m: Obj, assetIds: string[], customOnly = false): void {
    for (const c of this.conns) {
      if (customOnly && !c.custom) continue;
      if (assetIds.some((id) => c.assets.has(id))) sendJson(c.socket, m);
    }
  }
}

/* ---------------------------------------------------------------- PolyBolt */

interface PbSub {
  channel: string;
  symbol: string;
  window: number | null;
}

interface PbConn {
  socket: WebSocket;
  authed: boolean;
  subs: Map<string, PbSub>;
  seq: Map<string, number>;
}

const pbKey = (channel: string, symbol: string, window: number | null) => `${channel}|${symbol}|${window ?? ""}`;
const PB_CHANNELS = /^price\.[a-z_.]+$/;

export class PolyboltChannel {
  /** Recent points per `channel|symbol|window`, sent as the subscribe snapshot. */
  private readonly history = new Map<string, Obj[]>();
  private readonly conns = new Set<PbConn>();

  constructor(private readonly historySize = 120) {}

  connect(socket: WebSocket): void {
    const c: PbConn = { socket, authed: false, subs: new Map(), seq: new Map() };
    this.conns.add(c);
    socket.on("close", () => this.conns.delete(c));
    socket.on("message", (data) => {
      const m = parse(data.toString());
      if (!m) return sendJson(socket, { op: "error", code: "bad_op" });
      const rid = m.rid;
      switch (m.op) {
        case "ping":
          return sendJson(socket, { op: "pong" });
        case "auth": {
          const a = isObj(m.auth) ? m.auth : {};
          // Any non-empty key passes: the replay stands in for the feed, not for its access control.
          if (typeof a.apiKey !== "string" || a.apiKey === "")
            return sendJson(socket, { op: "error", rid, code: "auth_invalid" });
          c.authed = true;
          return sendJson(socket, { op: "authed", rid });
        }
        case "subscribe":
        case "unsubscribe": {
          if (!c.authed) return sendJson(socket, { op: "error", rid, code: "auth_required" });
          const items = Array.isArray(m.subscriptions) ? m.subscriptions : [];
          for (const it of items) this.operate(c, m.op, rid, it);
          return;
        }
        default:
          return sendJson(socket, { op: "error", rid, code: "bad_op" });
      }
    });
  }

  private operate(c: PbConn, op: "subscribe" | "unsubscribe", rid: unknown, it: unknown): void {
    const channel = isObj(it) && typeof it.channel === "string" ? it.channel : null;
    if (!channel || !PB_CHANNELS.test(channel))
      return sendJson(c.socket, { op: "error", rid, channel, code: "bad_channel" });
    const filter = isObj(it) && isObj(it.filter) ? it.filter : {};
    if (typeof filter.symbol !== "string" || filter.symbol === "")
      return sendJson(c.socket, { op: "error", rid, channel, code: "bad_filter" });
    const sub: PbSub = {
      channel,
      symbol: filter.symbol.toLowerCase(),
      window: filter.window_seconds === undefined ? null : Number(filter.window_seconds),
    };
    const key = pbKey(sub.channel, sub.symbol, sub.window);
    if (op === "unsubscribe") {
      c.subs.delete(key);
      return sendJson(c.socket, { op: "unsubscribed", rid, channel });
    }
    c.subs.set(key, sub);
    sendJson(c.socket, { op: "subscribed", rid, channel });
    const hkey =
      [...this.history.keys()].find((k) => k === key) ??
      [...this.history.keys()].find((k) => sub.window === null && k.startsWith(`${channel}|${sub.symbol}|`));
    const points = hkey ? this.history.get(hkey)! : [];
    if (points.length === 0) return;
    const window = hkey!.split("|")[2];
    const payload: Obj = { symbol: sub.symbol, data: points };
    if (window) payload.window_seconds = Number(window);
    sendJson(c.socket, { v: 1, channel, seq: this.nextSeq(c, channel), ts: Date.now(), snapshot: true, payload });
  }

  apply(msg: unknown): void {
    if (!isObj(msg) || typeof msg.channel !== "string" || !isObj(msg.payload) || typeof msg.payload.symbol !== "string")
      return;
    const channel = msg.channel;
    const { symbol: rawSymbol, window_seconds: rawWindow, ...rest } = msg.payload;
    const symbol = (rawSymbol as string).toLowerCase();
    const window = rawWindow === undefined ? null : Number(rawWindow);
    const hkey = pbKey(channel, symbol, window);
    if (msg.snapshot === true) {
      const pts = Array.isArray(rest.data) ? rest.data.filter(isObj) : [];
      this.history.set(hkey, pts.slice(-this.historySize));
      return;
    }
    const hist = this.history.get(hkey) ?? [];
    hist.push(rest);
    if (hist.length > this.historySize) hist.splice(0, hist.length - this.historySize);
    this.history.set(hkey, hist);
    for (const c of this.conns) {
      const hit = [...c.subs.values()].some(
        (s) =>
          s.channel === channel && s.symbol === symbol && (s.window === null || window === null || s.window === window),
      );
      if (hit)
        sendJson(c.socket, {
          v: 1,
          channel,
          seq: this.nextSeq(c, channel),
          ts: typeof msg.ts === "number" ? msg.ts : Date.now(),
          payload: msg.payload,
        });
    }
  }

  reset(): void {
    this.history.clear();
  }

  close(): void {
    for (const c of this.conns) c.socket.terminate();
  }

  private nextSeq(c: PbConn, channel: string): number {
    const n = (c.seq.get(channel) ?? 0) + 1;
    c.seq.set(channel, n);
    return n;
  }
}

/* ---------------------------------------------------------------- Binance */

interface BnConn {
  socket: WebSocket;
  combined: boolean;
  streams: Set<string>;
}

/** `btcusdt@bookTicker` for a bookTicker / aggTrade payload. */
function streamOf(d: Obj): string | null {
  if (typeof d.s !== "string") return null;
  const sym = d.s.toLowerCase();
  if (d.e === "aggTrade") return `${sym}@aggTrade`;
  if (d.e === undefined && d.u !== undefined) return `${sym}@bookTicker`;
  return typeof d.e === "string" ? `${sym}@${d.e}` : null;
}

export class BinanceChannel {
  private readonly conns = new Set<BnConn>();

  /** `path` is what follows the channel prefix: `/ws`, `/ws/<stream>` or `/stream?streams=a/b`. */
  connect(socket: WebSocket, path: string): void {
    const u = new URL(path, "http://replay");
    const combined = u.pathname.endsWith("/stream");
    const streams = new Set<string>();
    if (combined) {
      for (const s of (u.searchParams.get("streams") ?? "").split("/")) if (s) streams.add(s);
    } else {
      const m = /\/ws\/(.+)$/.exec(u.pathname);
      if (m) for (const s of m[1]!.split("/")) streams.add(decodeURIComponent(s));
    }
    const c: BnConn = { socket, combined, streams };
    this.conns.add(c);
    socket.on("close", () => this.conns.delete(c));
    socket.on("message", (data) => {
      const m = parse(data.toString());
      const params = m && Array.isArray(m.params) ? m.params.map(String) : [];
      const id = m?.id ?? null;
      switch (m?.method) {
        case "SUBSCRIBE":
          for (const s of params) c.streams.add(s);
          return sendJson(socket, { result: null, id });
        case "UNSUBSCRIBE":
          for (const s of params) c.streams.delete(s);
          return sendJson(socket, { result: null, id });
        case "LIST_SUBSCRIPTIONS":
          return sendJson(socket, { result: [...c.streams], id });
        default:
          return sendJson(socket, { error: { code: 2, msg: "Invalid request" }, id });
      }
    });
  }

  apply(msg: unknown): void {
    if (!isObj(msg)) return;
    const data = isObj(msg.data) ? msg.data : msg;
    const stream = typeof msg.stream === "string" ? msg.stream : streamOf(data);
    if (!stream) return;
    for (const c of this.conns) if (c.streams.has(stream)) sendJson(c.socket, c.combined ? { stream, data } : data);
  }

  close(): void {
    for (const c of this.conns) c.socket.terminate();
  }
}
