import { getAddress, type PrivateKeyAccount } from "viem";
import { classifyVenueError, isVenueError, VenueError } from "../errors.js";
import { compactJson, decOf, decOrNull, fillPriceOf, toMs } from "../json.js";
import type { HttpMethod, HttpResponse, HttpTransport, Query, ServerClock } from "../transport.js";
import {
  TICK_SIZES,
  type Address,
  type BookLevel,
  type CancelResult,
  type ClobCredentials,
  type Hex,
  type OrderBookSnapshot,
  type OrderType,
  type Side,
  type SignedOrder,
  type SubmitResult,
  type TickSize,
  type VenueMakerOrder,
  type VenueOrder,
  type VenueOrderStatus,
  type VenueTrade,
  type VenueTradeStatus,
  isFeeExponent,
} from "../types.js";
import { l1Headers, type L2Signer } from "./auth.js";
import { CHAIN_ID, MAX_BATCH_ORDERS, MAX_CANCEL_IDS } from "./constants.js";

/**
 * CLOB REST client. One instance per CLOB origin, shared by all accounts: the
 * account-scoped calls take the account's `L2Signer`. Every body is serialised once and the same bytes
 * are signed and sent.
 *
 * Deliberately absent: `DELETE /cancel-all` and `DELETE /cancel-market-orders` — Astra cancels only by
 * order id so that the owner's manual orders are never touched.
 */

/** Cursor that marks the last page of `/data/*` listings. */
export const END_CURSOR = "LTE=";
/** Safety bound on paginated listings. */
const MAX_PAGES = 200;

const ORDER_ID_RE = /^0x[0-9a-fA-F]{64}$/;
const CONDITION_ID_RE = /^0x[0-9a-fA-F]{64}$/;
const TOKEN_ID_RE = /^\d{1,78}$/;

export interface BalanceAllowance {
  /** Base units (6 decimals for pUSD and outcome tokens) = micros. */
  balance: bigint;
  /** Spender address → allowance, base units. */
  allowances: Record<string, bigint>;
}

export type AssetType = "COLLATERAL" | "CONDITIONAL";

export interface ClobMarketInfo {
  conditionId: Hex;
  negRisk: boolean;
  tickSize: TickSize;
  /** `mos`, micros; `null` when absent. */
  minOrderSize: bigint | null;
  tokenIds: string[];
  /** Platform fee `fd.r` (micros) / `fd.e`; zero when the market has none. */
  feeRate: bigint;
  feeExponent: number;
  /**
   * `itode: true` → a synchronous hold of marketable orders (its length is the venue's, not in the
   * answer); `sd` (seconds) > 0 → sports, `delayed` asynchronously. Absent = not parsed (older fixtures).
   */
  takerDelay?: ClobTakerDelay | null;
}

export type ClobTakerDelay = { kind: "itode" } | { kind: "sports"; ms: number };

export interface HeartbeatResult {
  /** `true` on 200; `false` when the venue answered 400 with the id it expects instead. */
  accepted: boolean;
  /** The id to send next time. */
  heartbeatId: string;
}

export interface OrdersQuery {
  market?: string;
  assetId?: string;
}

export interface TradesQuery {
  market?: string;
  assetId?: string;
  /** Unix seconds. */
  after?: number;
  before?: number;
  cursor?: string;
}

export interface ClobClientOptions {
  transport: HttpTransport;
  clock: ServerClock;
  chainId?: number;
}

export class ClobClient {
  private readonly t: HttpTransport;
  readonly clock: ServerClock;
  private readonly chainId: number;

  constructor(opts: ClobClientOptions) {
    this.t = opts.transport;
    this.clock = opts.clock;
    this.chainId = opts.chainId ?? CHAIN_ID;
  }

  // ---------------------------------------------------------------- public

  /** `GET /time` (unix seconds) and feeds the venue clock. */
  async syncTime(): Promise<number> {
    const t0 = Date.now();
    const res = await this.t.get<unknown>("/time", undefined, { route: "GET /time" });
    const t1 = Date.now();
    const v = res.body;
    const sec = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN;
    if (!Number.isSafeInteger(sec) || sec <= 0) throw unexpected("/time", "not a unix timestamp");
    this.clock.observe(sec, t0, t1);
    return sec;
  }

  async tickSize(tokenId: string): Promise<TickSize> {
    const res = await this.t.get<Record<string, unknown>>("/tick-size", { token_id: checkToken(tokenId) });
    return parseTickSize(obj(res.body, "/tick-size").minimum_tick_size, "/tick-size");
  }

  async negRisk(tokenId: string): Promise<boolean> {
    const res = await this.t.get<Record<string, unknown>>("/neg-risk", { token_id: checkToken(tokenId) });
    const v = obj(res.body, "/neg-risk").neg_risk;
    if (typeof v !== "boolean") throw unexpected("/neg-risk", "neg_risk is not a bool");
    return v;
  }

  async book(tokenId: string): Promise<OrderBookSnapshot> {
    const res = await this.t.get<unknown>("/book", { token_id: checkToken(tokenId) });
    return parseBook(res.body);
  }

  async clobMarket(conditionId: string): Promise<ClobMarketInfo> {
    if (!CONDITION_ID_RE.test(conditionId)) throw new VenueError("validation", `Invalid condition id: ${conditionId}`);
    const res = await this.t.get<unknown>(`/clob-markets/${conditionId}`, undefined, {
      route: "GET /clob-markets/:id",
    });
    return parseClobMarket(conditionId as Hex, res.body);
  }

  // ---------------------------------------------------------------- L1 (API keys)

  /**
   * Creates the account's CLOB API key (`POST /auth/api-key`) or, when one exists for this nonce
   * (400), derives it (`GET /auth/derive-api-key`). Signed by the EOA owner.
   */
  async createOrDeriveApiKey(account: PrivateKeyAccount, nonce = 0): Promise<ClobCredentials> {
    try {
      const headers = await l1Headers(account, this.clock.nowSec(), nonce, this.chainId);
      const res = await this.t.request<unknown>({ method: "POST", path: "/auth/api-key", headers });
      return parseCreds(res.body);
    } catch (err) {
      if (!(isVenueError(err) && err.httpStatus === 400)) throw scrub(err);
    }
    try {
      const headers = await l1Headers(account, this.clock.nowSec(), nonce, this.chainId);
      const res = await this.t.request<unknown>({ method: "GET", path: "/auth/derive-api-key", headers });
      return parseCreds(res.body);
    } catch (err) {
      throw scrub(err);
    }
  }

  // ---------------------------------------------------------------- L2 (account)

  private async l2<T>(
    auth: L2Signer,
    method: HttpMethod,
    path: string,
    body?: unknown,
    query?: Query,
    accept?: number[],
  ): Promise<HttpResponse<T>> {
    const raw = body === undefined ? undefined : compactJson(body);
    const headers = auth.headers(this.clock.nowSec(), method, path, raw);
    return this.t.request<T>({ method, path, query, body: raw, headers, accept });
  }

  /** `GET /auth/ban-status/closed-only`. */
  async closedOnly(auth: L2Signer): Promise<boolean> {
    const res = await this.l2<unknown>(auth, "GET", "/auth/ban-status/closed-only");
    const v = obj(res.body, "closed-only").closed_only;
    if (typeof v !== "boolean") throw unexpected("closed-only", "closed_only is not a bool");
    return v;
  }

  /** `GET /balance-allowance` for the deposit wallet (`signature_type=3`). */
  async balanceAllowance(
    auth: L2Signer,
    assetType: AssetType,
    tokenId?: string,
    signatureType = 3,
  ): Promise<BalanceAllowance> {
    const res = await this.l2<unknown>(
      auth,
      "GET",
      "/balance-allowance",
      undefined,
      balanceQuery(assetType, tokenId, signatureType),
    );
    return parseBalanceAllowance(res.body);
  }

  /** `GET /balance-allowance/update`: asks the venue to re-read the on-chain balance / allowance. */
  async updateBalanceAllowance(
    auth: L2Signer,
    assetType: AssetType,
    tokenId?: string,
    signatureType = 3,
  ): Promise<void> {
    await this.l2<unknown>(
      auth,
      "GET",
      "/balance-allowance/update",
      undefined,
      balanceQuery(assetType, tokenId, signatureType),
    );
  }

  /**
   * Posts 1–15 signed orders: one → `POST /order`, more → `POST /orders`. Returns a result per order in
   * input order. A response that says the order was not accepted becomes `ok: false` with a normalised
   * error. Only an unknown outcome is thrown (network, timeout, 5xx other than cancel-only / trading disabled, an
   * answer that neither accepts nor rejects): the caller must then reconcile by the local order hash.
   */
  async postOrders(auth: L2Signer, orders: readonly SignedOrder[]): Promise<SubmitResult[]> {
    if (orders.length === 0) return [];
    if (orders.length > MAX_BATCH_ORDERS)
      throw new VenueError("validation", `At most ${MAX_BATCH_ORDERS} orders per batch`, null, null, "too_many_orders");
    const payload = orders.map((o) => orderPayload(o, auth.apiKey));
    let body: unknown;
    try {
      const res =
        orders.length === 1
          ? await this.l2<unknown>(auth, "POST", "/order", payload[0])
          : await this.l2<unknown>(auth, "POST", "/orders", payload);
      body = res.body;
    } catch (err) {
      if (isVenueError(err) && err.kind !== "network") return orders.map(() => rejected(err));
      throw err;
    }
    const items = orders.length === 1 && !Array.isArray(body) ? [body] : body;
    if (!Array.isArray(items) || items.length !== orders.length) {
      throw new VenueError(
        "unknown",
        `POST ${orders.length === 1 ? "/order" : "/orders"}: expected ${orders.length} results`,
        null,
        null,
        null,
        body,
      );
    }
    return matchResults(
      orders,
      items.map((it) => parseSubmitResult(it)),
    );
  }

  /**
   * Cancels by id only: one → `DELETE /order`, more → `DELETE /orders` in chunks of ≤ 1000. Ids the
   * venue could not cancel (already filled / cancelled) land in `notCanceled` with its reason.
   */
  async cancelOrders(auth: L2Signer, ids: readonly string[]): Promise<CancelResult> {
    const unique = [...new Set(ids)];
    for (const id of unique) if (!ORDER_ID_RE.test(id)) throw new VenueError("validation", `Invalid order id: ${id}`);
    const out: CancelResult = { canceled: [], notCanceled: {} };
    if (unique.length === 0) return out;
    // "No matching orders" (none of the ids is live) is an answer, not a failure: every id is not cancelled.
    const send = async (ids: readonly string[], req: () => Promise<{ body: unknown }>) => {
      try {
        merge(out, parseCancel((await req()).body));
      } catch (err) {
        if (!(isVenueError(err) && err.reason === "no_matching_orders")) throw err;
        for (const id of ids) out.notCanceled[id] = err.message;
      }
    };
    if (unique.length === 1) {
      await send(unique, () => this.l2<unknown>(auth, "DELETE", "/order", { orderID: unique[0] }));
      return out;
    }
    for (let i = 0; i < unique.length; i += MAX_CANCEL_IDS) {
      const chunk = unique.slice(i, i + MAX_CANCEL_IDS);
      await send(chunk, () => this.l2<unknown>(auth, "DELETE", "/orders", chunk));
    }
    return out;
  }

  /** `GET /data/order/{id}`; `null` when the venue does not know the id. */
  async order(auth: L2Signer, id: string): Promise<VenueOrder | null> {
    if (!ORDER_ID_RE.test(id)) throw new VenueError("validation", `Invalid order id: ${id}`);
    try {
      const res = await this.l2<unknown>(auth, "GET", `/data/order/${id}`);
      const b = res.body;
      if (b === null || b === "" || (typeof b === "object" && Object.keys(b).length === 0)) return null;
      return parseOrder(b);
    } catch (err) {
      if (isVenueError(err) && err.httpStatus === 404) return null;
      throw err;
    }
  }

  /** All open orders of the API key's wallet (`GET /data/orders`, every page). */
  async openOrders(auth: L2Signer, q: OrdersQuery = {}): Promise<VenueOrder[]> {
    const out: VenueOrder[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await this.l2<unknown>(auth, "GET", "/data/orders", undefined, {
        market: q.market,
        asset_id: q.assetId,
        next_cursor: cursor,
      });
      const { data, next } = parsePage(res.body, "/data/orders");
      for (const o of data) out.push(parseOrder(o));
      if (next === null) return out;
      cursor = next;
    }
    throw new VenueError("unknown", `/data/orders: more than ${MAX_PAGES} pages`);
  }

  /** One page of `GET /data/trades`; `cursor` is `null` after the last page. */
  async tradesPage(auth: L2Signer, q: TradesQuery = {}): Promise<{ trades: VenueTrade[]; cursor: string | null }> {
    const res = await this.l2<unknown>(auth, "GET", "/data/trades", undefined, {
      market: q.market,
      asset_id: q.assetId,
      after: q.after,
      before: q.before,
      next_cursor: q.cursor,
    });
    const { data, next } = parsePage(res.body, "/data/trades");
    return { trades: data.map(parseTrade), cursor: next };
  }

  /** Every page of `GET /data/trades` for the query. */
  async trades(auth: L2Signer, q: Omit<TradesQuery, "cursor"> = {}): Promise<VenueTrade[]> {
    const out: VenueTrade[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await this.tradesPage(auth, { ...q, cursor });
      out.push(...r.trades);
      if (r.cursor === null) return out;
      cursor = r.cursor;
    }
    throw new VenueError("unknown", `/data/trades: more than ${MAX_PAGES} pages`);
  }

  /**
   * `POST /v1/heartbeats` (dead-man switch). A 400 carries the id the venue expects; it is
   * returned with `accepted: false` so the caller retries with it. The loop lives in the account service.
   */
  async heartbeat(auth: L2Signer, heartbeatId: string): Promise<HeartbeatResult> {
    const res = await this.l2<unknown>(auth, "POST", "/v1/heartbeats", { heartbeat_id: heartbeatId }, undefined, [400]);
    const b = res.body && typeof res.body === "object" ? (res.body as Record<string, unknown>) : {};
    const id = b.heartbeat_id;
    if (res.status === 400) {
      if (typeof id === "string" && id !== "") return { accepted: false, heartbeatId: id };
      throw classifyVenueError({
        status: 400,
        message: typeof b.error === "string" ? b.error : res.text.slice(0, 500),
        body: res.body,
      });
    }
    if (typeof id !== "string") throw unexpected("/v1/heartbeats", "heartbeat_id missing");
    return { accepted: true, heartbeatId: id };
  }
}

// -------------------------------------------------------------------- request helpers

function checkToken(tokenId: string): string {
  if (!TOKEN_ID_RE.test(tokenId)) throw new VenueError("validation", `Invalid token id: ${tokenId}`);
  return tokenId;
}

function balanceQuery(assetType: AssetType, tokenId: string | undefined, signatureType: number): Query {
  if (assetType === "CONDITIONAL" && tokenId === undefined)
    throw new VenueError("validation", "CONDITIONAL balance needs a token id");
  return {
    asset_type: assetType,
    token_id: tokenId === undefined ? undefined : checkToken(tokenId),
    signature_type: signatureType,
  };
}

/** The `POST /order` item; key order matches the reference client. */
export function orderPayload(o: SignedOrder, owner: string): Record<string, unknown> {
  if (o.postOnly && o.orderType !== "GTC" && o.orderType !== "GTD")
    throw new VenueError("validation", "postOnly requires GTC or GTD");
  const w = o.order;
  const p: Record<string, unknown> = {
    deferExec: false,
    order: {
      builder: w.builder,
      expiration: w.expiration,
      maker: w.maker,
      makerAmount: w.makerAmount,
      metadata: w.metadata,
      salt: w.salt,
      side: w.side,
      signature: w.signature,
      signatureType: w.signatureType,
      signer: w.signer,
      takerAmount: w.takerAmount,
      timestamp: w.timestamp,
      tokenId: w.tokenId,
    },
    orderType: o.orderType,
    owner,
  };
  if (o.postOnly) p.postOnly = true;
  return p;
}

function merge(into: CancelResult, r: CancelResult): void {
  into.canceled.push(...r.canceled);
  Object.assign(into.notCanceled, r.notCanceled);
}

/** An error thrown while handling API-key responses must never carry the response body. */
function scrub(err: unknown): unknown {
  if (!isVenueError(err)) return err;
  return new VenueError(err.kind, err.message, err.httpStatus, err.retryAfterMs, err.reason);
}

// -------------------------------------------------------------------- response parsing

function unexpected(what: string, why: string, body?: unknown): VenueError {
  return new VenueError("unknown", `${what}: unexpected response (${why})`, null, null, null, body);
}

function obj(v: unknown, what: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw unexpected(what, "not an object");
  return v as Record<string, unknown>;
}

function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

function hexOrNull(v: unknown): Hex | null {
  return typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v) && v.length > 2 ? (v as Hex) : null;
}

function addressOf(v: unknown): Address {
  const s = str(v);
  try {
    return getAddress(s);
  } catch {
    return s as Address;
  }
}

function sideOf(v: unknown): Side {
  const s = str(v).toUpperCase();
  if (s === "BUY" || s === "SELL") return s;
  throw unexpected("side", `unknown side ${s}`);
}

function sideOrNull(v: unknown): Side | null {
  const s = str(v).toUpperCase();
  return s === "BUY" || s === "SELL" ? s : null;
}

function parseTickSize(v: unknown, what: string): TickSize {
  let s = typeof v === "number" ? String(v) : str(v).trim();
  // Normalise "0.010" / ".01" style variants.
  if (/^\.\d+$/.test(s)) s = `0${s}`;
  if (/^0\.\d+$/.test(s)) s = s.replace(/0+$/, "");
  const hit = TICK_SIZES.find((t) => t === s);
  if (!hit) throw unexpected(what, `unsupported tick size ${s}`);
  return hit;
}

function parseCreds(v: unknown): ClobCredentials {
  // Never echo the body: it holds the secret.
  if (!v || typeof v !== "object") throw new VenueError("unknown", "api-key: unexpected response");
  const b = v as Record<string, unknown>;
  const apiKey = b.apiKey ?? b.key;
  if (
    typeof apiKey !== "string" ||
    typeof b.secret !== "string" ||
    typeof b.passphrase !== "string" ||
    !apiKey ||
    !b.secret ||
    !b.passphrase
  ) {
    throw new VenueError("unknown", "api-key: unexpected response");
  }
  return { apiKey, secret: b.secret, passphrase: b.passphrase };
}

export function parseBalanceAllowance(v: unknown): BalanceAllowance {
  const b = obj(v, "/balance-allowance");
  const base = (x: unknown, f: string): bigint => {
    const s = str(x).trim();
    if (!/^\d+$/.test(s)) throw unexpected("/balance-allowance", `${f} is not an integer`);
    return BigInt(s);
  };
  const allowances: Record<string, bigint> = {};
  const raw = b.allowances;
  if (raw && typeof raw === "object")
    for (const [k, a] of Object.entries(raw)) allowances[k] = base(a, `allowances[${k}]`);
  else if (b.allowance !== undefined) allowances[""] = base(b.allowance, "allowance");
  return { balance: base(b.balance, "balance"), allowances };
}

function levels(v: unknown): BookLevel[] {
  if (!Array.isArray(v)) return [];
  return v.map((l) => {
    const r = obj(l, "/book level");
    return { price: decOf(r.price), size: decOf(r.size) };
  });
}

export function parseBook(v: unknown): OrderBookSnapshot {
  const b = obj(v, "/book");
  // The venue sends bids ascending and asks descending (best last); we keep best first.
  const bids = levels(b.bids).sort((x, y) => (x.price === y.price ? 0 : x.price > y.price ? -1 : 1));
  const asks = levels(b.asks).sort((x, y) => (x.price === y.price ? 0 : x.price < y.price ? -1 : 1));
  let tickSize: TickSize | null;
  try {
    tickSize = b.tick_size === undefined ? null : parseTickSize(b.tick_size, "/book");
  } catch {
    tickSize = null;
  }
  return {
    assetId: str(b.asset_id ?? b.token_id),
    market: str(b.market) as Hex,
    bids,
    asks,
    hash: typeof b.hash === "string" ? b.hash : null,
    timestamp: toMs(b.timestamp) ?? 0,
    tickSize,
    minOrderSize: decOrNull(b.min_order_size),
  };
}

export function parseClobMarket(conditionId: Hex, v: unknown): ClobMarketInfo {
  const b = obj(v, "/clob-markets");
  const nr = b.nr ?? false;
  if (typeof nr !== "boolean") throw unexpected("/clob-markets", "nr is not a bool");
  if (!Array.isArray(b.t)) throw unexpected("/clob-markets", "t is not an array");
  const tokenIds = b.t.map((x, i) => {
    const id = obj(x, "/clob-markets token").t;
    if (typeof id !== "string" || !TOKEN_ID_RE.test(id))
      throw unexpected("/clob-markets", `t[${i}].t is not a token id`);
    return id;
  });
  const fd = b.fd === undefined || b.fd === null ? null : obj(b.fd, "/clob-markets fd");
  const feeRate = fd?.r === undefined || fd.r === null ? 0n : decOf(fd.r);
  // A missing exponent with a non-zero rate would mean `shares × rate` — far above the real fee (the live value is 1).
  if (feeRate > 0n && (fd?.e === undefined || fd.e === null)) throw unexpected("/clob-markets", "fd.e is missing");
  const exp = fd?.e === undefined || fd.e === null ? 0 : Number(str(fd.e));
  if (!isFeeExponent(exp)) throw unexpected("/clob-markets", "fd.e is not a small non-negative integer");
  return {
    conditionId,
    negRisk: nr,
    tickSize: parseTickSize(b.mts, "/clob-markets"),
    minOrderSize: decOrNull(b.mos),
    tokenIds,
    feeRate,
    feeExponent: exp,
    takerDelay: takerDelayOf(b.itode, b.sd),
  };
}

/** `itode` wins over `sd`; anything malformed reads as no delay. */
function takerDelayOf(itode: unknown, sd: unknown): ClobTakerDelay | null {
  if (itode === true || itode === "true") return { kind: "itode" };
  const s = typeof sd === "number" ? sd : typeof sd === "string" ? Number(sd) : NaN;
  return Number.isFinite(s) && s > 0 ? { kind: "sports", ms: Math.trunc(s * 1000 + 0.5) } : null;
}

function parsePage(v: unknown, what: string): { data: unknown[]; next: string | null } {
  // Some deployments return a bare array (single page).
  if (Array.isArray(v)) return { data: v, next: null };
  const b = obj(v, what);
  if (!Array.isArray(b.data)) throw unexpected(what, "data is not an array");
  const c = typeof b.next_cursor === "string" ? b.next_cursor : "";
  return { data: b.data, next: c === "" || c === END_CURSOR ? null : c };
}

function rejected(err: VenueError): SubmitResult {
  return {
    ok: false,
    orderId: null,
    status: null,
    makingAmount: null,
    takingAmount: null,
    tradeIds: [],
    transactionHashes: [],
    errorMsg: err.message,
    error: err,
  };
}

/**
 * Normalises one `POST /order(s)` result. Three outcomes:
 *
 * - accepted: `success` is true, `errorMsg` is empty, `orderID` is present and the status is live / matched /
 *   delayed / unmatched. `unmatched` is a successful placement: GTC/GTD rest on the book, FOK/FAK stay pending
 *   until the user channel or `GET /data/order` tells the end (a killed FOK/FAK is an HTTP 400 instead);
 * - rejected (`ok: false`): the venue said no. In a batch during a matching-engine restart it does so with
 *   `success: true` and a non-empty `errorMsg`;
 * - anything else throws `unknown`. The order may rest on the book, so it must be reconciled by its hash and never
 *   be booked as rejected.
 */
export function parseSubmitResult(v: unknown): SubmitResult {
  const b = obj(v, "POST /order");
  const errorMsg = str(b.errorMsg ?? b.error_msg ?? b.error);
  const orderId = hexOrNull(b.orderID ?? b.orderId);
  const rawStatus = str(b.status).toLowerCase();
  const status =
    rawStatus === "live" || rawStatus === "matched" || rawStatus === "delayed" || rawStatus === "unmatched"
      ? rawStatus
      : null;
  const amount = (x: unknown): bigint | null => {
    if (x === "") return 0n;
    try {
      return decOrNull(x);
    } catch {
      // The venue may have accepted the order: the outcome is unknown, reconcile by hash.
      throw new VenueError("unknown", `POST /order: unparseable amount ${JSON.stringify(x)}`, null, null, null, v);
    }
  };
  const refused = b.success === false || errorMsg !== "";
  const ok = !refused && b.success === true && orderId !== null && status !== null;
  if (!ok && !refused) {
    throw new VenueError(
      "unknown",
      `POST /order: neither accepted nor rejected (status ${JSON.stringify(rawStatus)}, order id ${orderId ?? "missing"})`,
      null,
      null,
      null,
      v,
    );
  }
  const error = ok
    ? null
    : classifyVenueError({ status: null, message: errorMsg || "Order was not accepted", body: b });
  return {
    ok,
    orderId,
    status,
    makingAmount: amount(b.makingAmount),
    takingAmount: amount(b.takingAmount),
    tradeIds: Array.isArray(b.tradeIDs) ? b.tradeIDs.map(str) : [],
    transactionHashes: Array.isArray(b.transactionsHashes)
      ? b.transactionsHashes
          .map(str)
          .filter((h) => /^0x[0-9a-fA-F]+$/.test(h))
          .map((h) => h as Hex)
      : [],
    errorMsg,
    error,
  };
}

/**
 * Pairs batch results with the orders by `orderID` (= the local order hash); results without an id (e.g.
 * rejections) fill the remaining slots in order. An id that is not one of ours means the pairing cannot be
 * trusted: outcome unknown.
 */
export function matchResults(orders: readonly SignedOrder[], results: SubmitResult[]): SubmitResult[] {
  if (orders.length === 1) return results;
  const slot = new Map(orders.map((o, i) => [o.orderHash.toLowerCase(), i]));
  const out: (SubmitResult | undefined)[] = new Array(orders.length);
  const rest: SubmitResult[] = [];
  for (const r of results) {
    const i = r.orderId === null ? undefined : slot.get(r.orderId.toLowerCase());
    if (r.orderId !== null && (i === undefined || out[i] !== undefined)) {
      throw new VenueError("unknown", `POST /orders: result for an unexpected order ${r.orderId}`, null, null, null);
    }
    if (i === undefined) rest.push(r);
    else out[i] = r;
  }
  for (let i = 0; i < out.length; i++) out[i] ??= rest.shift();
  return out as SubmitResult[];
}

export function parseCancel(v: unknown): CancelResult {
  const b = obj(v, "DELETE /orders");
  const canceled = Array.isArray(b.canceled) ? b.canceled.map(str) : [];
  const notCanceled: Record<string, string> = {};
  const nc = b.not_canceled;
  if (nc && typeof nc === "object" && !Array.isArray(nc))
    for (const [k, r] of Object.entries(nc)) notCanceled[k] = str(r);
  return { canceled, notCanceled };
}

/** Venue statuses arrive as `LIVE`, `live` or `ORDER_STATUS_LIVE`. */
export function orderStatusOf(raw: string): VenueOrderStatus {
  const s = raw.toUpperCase().replace(/^ORDER_STATUS_/, "");
  switch (s) {
    case "LIVE":
      return "live";
    case "MATCHED":
      return "matched";
    case "DELAYED":
      return "delayed";
    case "UNMATCHED":
      return "unmatched";
    case "CANCELED":
    case "CANCELLED":
    case "CANCELED_MARKET_RESOLVED":
    case "INVALID":
      return "cancelled";
    default:
      return "unknown";
  }
}

const ORDER_TYPES: ReadonlySet<string> = new Set(["GTC", "GTD", "FOK", "FAK"]);

function secondsOf(v: unknown): number {
  const s = str(v).trim();
  if (s === "" || s === "0") return 0;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n > 1e12 ? Math.floor(n / 1000) : n;
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? 0 : Math.floor(t / 1000);
}

export function parseOrder(v: unknown): VenueOrder {
  const b = obj(v, "/data/order");
  const id = hexOrNull(b.id);
  if (id === null) throw unexpected("/data/order", "id missing", b);
  const rawStatus = str(b.status);
  const ot = str(b.order_type).toUpperCase();
  return {
    id,
    status: orderStatusOf(rawStatus),
    rawStatus,
    market: str(b.market) as Hex,
    assetId: str(b.asset_id ?? b.token_id),
    side: sideOf(b.side),
    price: decOf(b.price),
    originalSize: decOf(b.original_size),
    sizeMatched: decOrNull(b.size_matched) ?? 0n,
    orderType: ORDER_TYPES.has(ot) ? (ot as OrderType) : null,
    owner: str(b.owner),
    makerAddress: addressOf(b.maker_address),
    outcome: b.outcome === undefined || b.outcome === null ? null : str(b.outcome),
    createdAt: toMs(b.created_at) ?? 0,
    expiration: secondsOf(b.expiration),
    associateTrades: Array.isArray(b.associate_trades) ? b.associate_trades.map(str) : [],
  };
}

export function tradeStatusOf(raw: string): VenueTradeStatus {
  const s = raw.toUpperCase().replace(/^TRADE_STATUS_/, "");
  switch (s) {
    case "MATCHED":
    case "MATCHED_NOT_BROADCASTED":
      return "MATCHED";
    case "MINED":
    case "CONFIRMED":
    case "RETRYING":
    case "FAILED":
      return s;
    default:
      throw unexpected("trade", `unknown status ${raw}`);
  }
}

function bpsOf(v: unknown): number | null {
  const s = str(v).trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function parseMakerOrder(v: unknown): VenueMakerOrder {
  const m = obj(v, "maker_order");
  return {
    orderId: str(m.order_id) as Hex,
    owner: str(m.owner),
    makerAddress: addressOf(m.maker_address),
    assetId: str(m.asset_id ?? m.token_id),
    matchedAmount: decOf(m.matched_amount),
    price: fillPriceOf(m.price),
    priceRaw: str(m.price),
    side: sideOrNull(m.side),
    outcome: m.outcome === undefined || m.outcome === null ? null : str(m.outcome),
    feeRateBps: bpsOf(m.fee_rate_bps),
  };
}

export function parseTrade(v: unknown): VenueTrade {
  const b = obj(v, "/data/trades");
  const ts = str(b.trader_side).toUpperCase();
  const bucket =
    b.bucket_index === undefined || b.bucket_index === null || b.bucket_index === ""
      ? null
      : Number(str(b.bucket_index));
  return {
    id: str(b.id),
    takerOrderId: str(b.taker_order_id) as Hex,
    market: str(b.market) as Hex,
    assetId: str(b.asset_id ?? b.token_id),
    side: sideOf(b.side),
    size: decOf(b.size),
    price: fillPriceOf(b.price),
    priceRaw: str(b.price),
    feeRateBps: bpsOf(b.fee_rate_bps) ?? 0,
    status: tradeStatusOf(str(b.status)),
    matchTime: toMs(b.match_time) ?? 0,
    lastUpdate: toMs(b.last_update),
    outcome: b.outcome === undefined || b.outcome === null ? null : str(b.outcome),
    owner: str(b.owner),
    makerAddress: addressOf(b.maker_address),
    traderSide: ts === "MAKER" ? "MAKER" : "TAKER",
    makerOrders: Array.isArray(b.maker_orders) ? b.maker_orders.map(parseMakerOrder) : [],
    transactionHash: hexOrNull(b.transaction_hash),
    bucketIndex: bucket !== null && Number.isInteger(bucket) ? bucket : null,
  };
}

/** How often a long-lived client re-reads the venue clock. */
export const TIME_SYNC_INTERVAL_MS = 60_000;

/**
 * Keeps `clob`'s clock in step with the venue (`GET /time` now and every `TIME_SYNC_INTERVAL_MS`); a failed read keeps
 * the last offset. Returns the stop function.
 */
export function keepTimeSynced(
  clob: ClobClient,
  onError: (err: unknown) => void,
  intervalMs = TIME_SYNC_INTERVAL_MS,
): () => void {
  const sync = (): void => void clob.syncTime().catch(onError);
  sync();
  const timer = setInterval(sync, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
