import { createHmac, randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { getAddress, hashTypedData, recoverAddress, verifyTypedData, type Address, type Hex } from "viem";

/**
 * Local fake of the Polymarket CLOB for contract tests and probe dry-runs.
 *
 * It re-implements the venue's checks **independently** of `src/venues/polymarket` (viem `hashTypedData` /
 * `recoverAddress`, `node:crypto` HMAC), so a bug in the client cannot be mirrored here:
 * - L1: `ClobAuth` EIP-712 signature of `POLY_ADDRESS`;
 * - L2: `POLY_API_KEY` / `POLY_PASSPHRASE` / `POLY_ADDRESS` and the HMAC over `ts + METHOD + path + body`;
 * - orders: body shape and key order, `owner`, deposit-wallet maker / signer, the ERC-7739 wrapped signature
 *   (recovered to the owner EOA) and the order hash (= `orderID`).
 *
 * Recorded answers and failures (425, 429, 503 post-only, `order timed out`, dropped connections) are injected with
 * `fail()`. Bulk cancels (`/cancel-all`, `/cancel-market-orders`) are recorded in `forbiddenCalls`.
 *
 * Opt-in venue rules (`FakeClobOptions.rules`, used by the probe dry-runs): min order size, post-only
 * crossing, max age of the signed timestamp, a lazy dead-man switch and a small matching engine (resting orders,
 * complementary-token mints, static book levels) that writes taker trades with `maker_orders[]`, taker fees by the
 * market's fee schedule and balances. The rules are *models* for dry-runs, not verified venue behaviour; error texts
 * that the venue has not been seen to send are marked `[fake]`. Without `rules` the fake behaves as before.
 */

const CHAIN_ID = 137;
const EXCHANGE: Address = "0xE111180000d2663C0091e4f400237545B87B996B";
const NEG_RISK_EXCHANGE: Address = "0xe2222d279d744050d28e00520010520000310F59";
const ZERO32 = `0x${"0".repeat(64)}` as Hex;
const ORDER_TYPE = [
  { name: "salt", type: "uint256" },
  { name: "maker", type: "address" },
  { name: "signer", type: "address" },
  { name: "tokenId", type: "uint256" },
  { name: "makerAmount", type: "uint256" },
  { name: "takerAmount", type: "uint256" },
  { name: "side", type: "uint8" },
  { name: "signatureType", type: "uint8" },
  { name: "timestamp", type: "uint256" },
  { name: "metadata", type: "bytes32" },
  { name: "builder", type: "bytes32" },
] as const;
const ORDER_TYPE_STRING =
  "Order(uint256 salt,address maker,address signer,uint256 tokenId,uint256 makerAmount,uint256 takerAmount,uint8 side,uint8 signatureType,uint256 timestamp,bytes32 metadata,bytes32 builder)";
const ORDER_KEYS = [
  "builder",
  "expiration",
  "maker",
  "makerAmount",
  "metadata",
  "salt",
  "side",
  "signature",
  "signatureType",
  "signer",
  "takerAmount",
  "timestamp",
  "tokenId",
];
export const END_CURSOR = "LTE=";

/** Maker address of static book levels (someone else). */
export const EXTERNAL_MAKER = "0x00000000000000000000000000000000000E7e21";

type Liquidity =
  | { kind: "order"; order: FakeOrder; price: bigint; makerPrice: bigint; left: bigint; token: string }
  | {
      kind: "level";
      level: { price: string; size: string };
      price: bigint;
      makerPrice: bigint;
      left: bigint;
      token: string;
    };

export interface FakeCreds {
  apiKey: string;
  secret: string;
  passphrase: string;
}

interface Account {
  signer: Address;
  wallet: Address;
  keys: Map<number, FakeCreds>;
}

export interface FakeMarket {
  conditionId: Hex;
  /** [Yes/Up, No/Down]. */
  tokens: [string, string];
  tickSize: string;
  minOrderSize: string;
  negRisk: boolean;
  bids?: { price: string; size: string }[];
  asks?: { price: string; size: string }[];
  /** Per-token static levels (override `bids` / `asks` for that token); consumed by matching. */
  books?: Record<string, { bids?: { price: string; size: string }[]; asks?: { price: string; size: string }[] }>;
  /** Taker fee schedule (`/clob-markets` `fd`), default rate 0.07, exponent 1. */
  fee?: { rate: string; exponent: number };
}

/** Opt-in venue behaviour for probe dry-runs (all off by default). */
export interface FakeVenueRules {
  /** Reject orders below the market's `minOrderSize`, read as shares or as USD. */
  minSize?: "shares" | "usd";
  /** `minSize` applies only to orders that would rest (not to marketable ones). */
  minSizeRestingOnly?: boolean;
  /** Reject a crossing (marketable) BUY under this many USD micros, like the venue's $1. */
  minMarketableBuyUsd?: bigint;
  /** Reject a FOK / FAK BUY whose USD amount has more than 2 decimals or shares more than 5. */
  marketBuyDecimals?: boolean;
  /** Reject post-only orders that would cross the book (implied by `matching`). */
  postOnlyCross?: boolean;
  /** Match crossing orders against resting orders, complementary BUYs and static levels. */
  matching?: boolean;
  /** What happens when an order would match a resting order of the same wallet (default `match`). */
  selfTrade?: "match" | "reject" | "reject-cancel-maker" | "cancel-maker";
  /** Check and move balances when matching (`balances` map). */
  balances?: boolean;
  /** Reject orders whose signed `timestamp` is older than this, seconds. */
  maxOrderAgeSec?: number;
  /** Run the dead-man switch with this window before every request. */
  deadManWindowMs?: number;
  /** Which orders a missed heartbeat cancels: the API key's (default) or the whole wallet's. */
  deadManScope?: "apiKey" | "wallet";
  /** The switch disarms after it fires, until the next heartbeat (default: stays armed). */
  deadManOneShot?: boolean;
}

export interface FakeOrder {
  id: Hex;
  owner: string;
  maker: Address;
  market: Hex;
  assetId: string;
  side: "BUY" | "SELL";
  /** 6-decimal integers as signed. */
  makerAmount: bigint;
  takerAmount: bigint;
  price: string;
  originalSize: string;
  sizeMatched: string;
  orderType: string;
  postOnly: boolean;
  expiration: string;
  status: "LIVE" | "MATCHED" | "CANCELED" | "DELAYED" | "UNMATCHED";
  createdAt: number;
  timestamp: number;
  associateTrades: string[];
}

export interface FakeTrade {
  id: string;
  taker_order_id: string;
  market: string;
  asset_id: string;
  side: string;
  size: string;
  price: string;
  fee_rate_bps: string;
  status: string;
  match_time: string;
  last_update: string;
  outcome: string;
  owner: string;
  maker_address: string;
  trader_side: "TAKER" | "MAKER";
  bucket_index: number;
  transaction_hash: string;
  maker_orders: unknown[];
}

export interface Fault {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** Drop the connection without answering. With `accept`, the order is stored first (lost response). */
  destroy?: boolean;
  /** Process the request normally (orders are stored) and then apply the fault. */
  accept?: boolean;
  delayMs?: number;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  /** POLY_* headers; the passphrase is redacted. */
  headers: Record<string, string>;
  body: string | undefined;
  /** Error the fake answered with, when it rejected the request itself. */
  rejected?: string;
}

export interface FakeClobOptions {
  /** Page size of `/data/*` listings (small by default so pagination is exercised). */
  pageSize?: number;
  /** Max |POLY_TIMESTAMP − now|, seconds. */
  maxSkewSec?: number;
  now?: () => number;
  rules?: FakeVenueRules;
}

class HttpFail extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: unknown = { error: message },
  ) {
    super(message);
  }
}

const b64urlPad = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_");

export class FakeClob {
  readonly app: FastifyInstance;
  url = "";
  readonly requests: RecordedRequest[] = [];
  readonly forbiddenCalls: string[] = [];
  readonly orders = new Map<string, FakeOrder>();
  readonly trades: FakeTrade[] = [];
  readonly markets = new Map<string, FakeMarket>();
  /**
   * Outcome queue for the next valid orders (default `live`). `killed` answers a FOK / FAK like the venue:
   * HTTP 400 `order couldn't be fully filled…` / `no orders found to match with FAK order…`, nothing stored.
   */
  readonly nextStatuses: ("live" | "matched" | "delayed" | "unmatched" | "killed")[] = [];
  readonly balances = new Map<string, bigint>();
  closedOnly = false;
  private readonly accounts = new Map<string, Account>();
  private readonly byApiKey = new Map<string, { account: Account; creds: FakeCreds }>();
  private readonly faults = new Map<string, Fault[]>();
  private readonly heartbeats = new Map<string, { id: string; at: number }>();
  private readonly pageSize: number;
  private readonly maxSkewSec: number;
  private readonly now: () => number;
  readonly rules: FakeVenueRules;
  private seq = 0;

  constructor(opts: FakeClobOptions = {}) {
    this.pageSize = opts.pageSize ?? 2;
    this.maxSkewSec = opts.maxSkewSec ?? 30;
    this.now = opts.now ?? Date.now;
    this.rules = opts.rules ?? {};
    this.app = Fastify({ logger: false });
    this.app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => done(null, body));
    this.routes();
  }

  async start(): Promise<string> {
    const addr = await this.app.listen({ host: "127.0.0.1", port: 0 });
    this.url = addr;
    return addr;
  }

  async stop(): Promise<void> {
    await this.app.close();
  }

  /** Binds the owner EOA to its deposit wallet; returns its nonce-0 API key (issued if missing). */
  registerAccount(signer: Address, wallet: Address): FakeCreds {
    const acc = this.account(signer, wallet);
    return acc.keys.get(0) ?? this.issueKey(acc, 0);
  }

  addMarket(m: FakeMarket): void {
    this.markets.set(m.conditionId.toLowerCase(), m);
  }

  /** The next `times` requests to `METHOD /path` (path without query) get `fault`. */
  fail(route: string, fault: Fault, times = 1): void {
    const q = this.faults.get(route) ?? [];
    for (let i = 0; i < times; i++) q.push(fault);
    this.faults.set(route, q);
  }

  /** Fills `size` shares (decimal string) of a resting order and records the trade. */
  fill(
    orderId: string,
    size: string,
    opts: { traderSide?: "TAKER" | "MAKER"; feeRateBps?: string; status?: string } = {},
  ): FakeTrade {
    const o = this.orders.get(orderId.toLowerCase());
    if (!o) throw new Error(`unknown order ${orderId}`);
    const matched = decAdd(o.sizeMatched, size);
    o.sizeMatched = matched;
    if (decCmp(matched, o.originalSize) >= 0) o.status = "MATCHED";
    const t: FakeTrade = {
      id: `trade-${++this.seq}`,
      taker_order_id: o.id,
      market: o.market,
      asset_id: o.assetId,
      side: o.side,
      size,
      price: o.price,
      fee_rate_bps: opts.feeRateBps ?? "0",
      status: opts.status ?? "TRADE_STATUS_CONFIRMED",
      match_time: String(Math.floor(this.now() / 1000)),
      last_update: String(Math.floor(this.now() / 1000)),
      outcome: "Up",
      owner: o.owner,
      maker_address: o.maker,
      trader_side: opts.traderSide ?? "MAKER",
      bucket_index: 0,
      transaction_hash: `0x${randomBytes(32).toString("hex")}`,
      maker_orders: [],
    };
    o.associateTrades.push(t.id);
    this.trades.push(t);
    return t;
  }

  /** Dead-man switch: cancels live orders of API keys whose last heartbeat is older than `windowMs`. */
  runDeadManSwitch(windowMs = 10_000): string[] {
    const cancelled: string[] = [];
    for (const [key, hb] of this.heartbeats) {
      if (this.now() - hb.at <= windowMs) continue;
      const wallet = this.byApiKey.get(key)?.account.wallet;
      for (const o of this.orders.values()) {
        const hit = this.rules.deadManScope === "wallet" ? o.maker === wallet : o.owner === key;
        if (hit && o.status === "LIVE") {
          o.status = "CANCELED";
          cancelled.push(o.id);
        }
      }
      if (this.rules.deadManOneShot) this.heartbeats.delete(key);
    }
    return cancelled;
  }

  // ------------------------------------------------------------------ internals

  private account(signer: Address, wallet?: Address): Account {
    const k = signer.toLowerCase();
    let acc = this.accounts.get(k);
    if (!acc) {
      acc = { signer: getAddress(signer), wallet: getAddress(wallet ?? signer), keys: new Map() };
      this.accounts.set(k, acc);
    } else if (wallet) acc.wallet = getAddress(wallet);
    return acc;
  }

  private issueKey(acc: Account, nonce: number): FakeCreds {
    const creds: FakeCreds = {
      apiKey: `${randomBytes(4).toString("hex")}-${randomBytes(2).toString("hex")}-${randomBytes(2).toString("hex")}-${randomBytes(6).toString("hex")}`,
      secret: b64urlPad(randomBytes(32)),
      passphrase: randomBytes(32).toString("hex"),
    };
    acc.keys.set(nonce, creds);
    this.byApiKey.set(creds.apiKey, { account: acc, creds });
    return creds;
  }

  private record(req: FastifyRequest): RecordedRequest {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!k.toLowerCase().startsWith("poly_") && !k.toLowerCase().startsWith("poly-")) continue;
      headers[k.toUpperCase()] = k.toLowerCase() === "poly_passphrase" ? "<redacted>" : String(v);
    }
    const r: RecordedRequest = {
      method: req.method,
      path: req.url.split("?")[0]!,
      query: req.query as Record<string, string>,
      headers,
      body: typeof req.body === "string" ? req.body : undefined,
    };
    this.requests.push(r);
    return r;
  }

  private hdr(req: FastifyRequest, name: string): string {
    const v = req.headers[name.toLowerCase()];
    return typeof v === "string" ? v : "";
  }

  private checkSkew(req: FastifyRequest): number {
    const ts = Number(this.hdr(req, "POLY_TIMESTAMP"));
    if (!Number.isSafeInteger(ts)) throw new HttpFail(401, "Unauthorized/Invalid api key");
    if (Math.abs(ts - Math.floor(this.now() / 1000)) > this.maxSkewSec)
      throw new HttpFail(401, "Unauthorized/Invalid api key");
    return ts;
  }

  /** L2 check, independent of the client: HMAC over the exact bytes received. */
  private l2(req: FastifyRequest): { account: Account; creds: FakeCreds } {
    const key = this.hdr(req, "POLY_API_KEY");
    const hit = this.byApiKey.get(key);
    if (!hit) throw new HttpFail(401, "Unauthorized/Invalid api key");
    if (this.hdr(req, "POLY_PASSPHRASE") !== hit.creds.passphrase)
      throw new HttpFail(401, "Unauthorized/Invalid api key");
    if (this.hdr(req, "POLY_ADDRESS").toLowerCase() !== hit.account.signer.toLowerCase())
      throw new HttpFail(401, "Unauthorized/Invalid api key");
    const ts = this.checkSkew(req);
    const path = req.url.split("?")[0]!;
    const body = typeof req.body === "string" ? req.body : "";
    const h = createHmac("sha256", Buffer.from(hit.creds.secret, "base64"));
    h.update(`${ts}${req.method}${path}${body}`);
    if (this.hdr(req, "POLY_SIGNATURE") !== b64urlPad(h.digest()))
      throw new HttpFail(401, "Unauthorized/Invalid api key");
    return hit;
  }

  private async l1(req: FastifyRequest): Promise<{ account: Account; nonce: number }> {
    const address = this.hdr(req, "POLY_ADDRESS");
    const nonce = Number(this.hdr(req, "POLY_NONCE") || "0");
    const ts = this.checkSkew(req);
    let ok: boolean;
    try {
      ok = await verifyTypedData({
        address: address as Address,
        domain: { name: "ClobAuthDomain", version: "1", chainId: CHAIN_ID },
        types: {
          ClobAuth: [
            { name: "address", type: "address" },
            { name: "timestamp", type: "string" },
            { name: "nonce", type: "uint256" },
            { name: "message", type: "string" },
          ],
        },
        primaryType: "ClobAuth",
        message: {
          address: address as Address,
          timestamp: String(ts),
          nonce: BigInt(nonce),
          message: "This message attests that I control the given wallet",
        },
        signature: this.hdr(req, "POLY_SIGNATURE") as Hex,
      });
    } catch {
      ok = false;
    }
    if (!ok) throw new HttpFail(401, "Invalid L1 Request headers");
    return { account: this.account(address as Address), nonce };
  }

  private json(req: FastifyRequest): unknown {
    if (typeof req.body !== "string" || req.body === "") throw new HttpFail(400, "Invalid order payload");
    try {
      return JSON.parse(req.body);
    } catch {
      throw new HttpFail(400, "Invalid order payload");
    }
  }

  /** Validates and stores one order; returns the venue's per-order result. */
  private async placeOrder(
    item: unknown,
    auth: { account: Account; creds: FakeCreds },
  ): Promise<Record<string, unknown>> {
    const reject = (msg: string) => ({
      success: false,
      errorMsg: msg,
      orderID: "",
      status: "",
      makingAmount: "",
      takingAmount: "",
      transactionsHashes: [],
      tradeIDs: [],
    });
    if (!item || typeof item !== "object") return reject("Invalid order payload");
    const p = item as Record<string, unknown>;
    const top = Object.keys(p);
    const expectedTop =
      p.postOnly === true
        ? ["deferExec", "order", "orderType", "owner", "postOnly"]
        : ["deferExec", "order", "orderType", "owner"];
    if (top.join() !== expectedTop.join()) return reject(`Invalid order payload: keys ${top.join()}`);
    if (p.owner !== auth.creds.apiKey) return reject("the order owner has to be the owner of the API KEY");
    const ot = String(p.orderType);
    if (!["GTC", "GTD", "FOK", "FAK"].includes(ot)) return reject("Invalid order payload: orderType");
    if (p.postOnly === true && ot !== "GTC" && ot !== "GTD")
      return reject("invalid post-only order: only GTC and GTD are supported");
    const o = p.order as Record<string, unknown>;
    if (!o || Object.keys(o).join() !== ORDER_KEYS.join()) return reject("Invalid order payload: order keys");
    if (typeof o.salt !== "number" || !Number.isSafeInteger(o.salt)) return reject("Invalid order payload: salt");
    if (o.signatureType !== 3) return reject("invalid signature type");
    const wallet = auth.account.wallet;
    if (getAddress(String(o.maker)) !== wallet || getAddress(String(o.signer)) !== wallet)
      return reject("invalid signer: maker/signer must be the deposit wallet");
    const tokenId = String(o.tokenId);
    const market = [...this.markets.values()].find((m) => m.tokens.includes(tokenId));
    if (!market) return reject(`the orderbook ${tokenId} does not exist`);
    const expiration = Number(o.expiration);
    if (ot === "GTD") {
      // The venue executes GTD until `expiration − 60 s` and wants at least now + 3 min.
      if (!(expiration >= Math.floor(this.now() / 1000) + 180)) return reject("invalid expiration");
    } else if (o.expiration !== "0") return reject("invalid expiration");
    for (const k of ["makerAmount", "takerAmount", "timestamp"])
      if (!/^\d+$/.test(String(o[k]))) return reject(`Invalid order payload: ${k}`);
    const makerAmount = BigInt(String(o.makerAmount));
    const takerAmount = BigInt(String(o.takerAmount));
    if (makerAmount <= 0n || takerAmount <= 0n) return reject("Invalid order payload: amounts");

    const exchange = market.negRisk ? NEG_RISK_EXCHANGE : EXCHANGE;
    const domain = {
      name: "Polymarket CTF Exchange",
      version: "2",
      chainId: CHAIN_ID,
      verifyingContract: exchange,
    } as const;
    const message = {
      salt: BigInt(o.salt),
      maker: wallet,
      signer: wallet,
      tokenId: BigInt(tokenId),
      makerAmount,
      takerAmount,
      side: o.side === "BUY" ? 0 : o.side === "SELL" ? 1 : 99,
      signatureType: 3,
      timestamp: BigInt(String(o.timestamp)),
      metadata: String(o.metadata) as Hex,
      builder: String(o.builder) as Hex,
    };
    if (message.side === 99) return reject("Invalid order payload: side");
    const orderId = hashTypedData({ domain, types: { Order: ORDER_TYPE }, primaryType: "Order", message });

    // ERC-7739: inner(65) ‖ domainSeparator(32) ‖ contentsHash(32) ‖ contentsType ‖ uint16(len).
    const sig = Buffer.from(String(o.signature).slice(2), "hex");
    const typeLen = ORDER_TYPE_STRING.length;
    if (sig.length !== 65 + 64 + typeLen + 2 || sig.readUInt16BE(sig.length - 2) !== typeLen)
      return reject("invalid signature");
    if (sig.subarray(129, 129 + typeLen).toString("utf8") !== ORDER_TYPE_STRING) return reject("invalid signature");
    const digest = hashTypedData({
      domain,
      types: {
        TypedDataSign: [
          { name: "contents", type: "Order" },
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
          { name: "salt", type: "bytes32" },
        ],
        Order: ORDER_TYPE,
      },
      primaryType: "TypedDataSign",
      message: {
        contents: message,
        name: "DepositWallet",
        version: "1",
        chainId: BigInt(CHAIN_ID),
        verifyingContract: wallet,
        salt: ZERO32,
      },
    });
    let recovered: Address;
    try {
      recovered = await recoverAddress({ hash: digest, signature: `0x${sig.subarray(0, 65).toString("hex")}` });
    } catch {
      return reject("invalid signature");
    }
    if (recovered !== auth.account.signer) return reject("invalid signature");

    const id = orderId.toLowerCase() as Hex;
    if (this.orders.has(id)) return reject("Duplicated");
    const side = o.side as "BUY" | "SELL";
    const shares = side === "BUY" ? takerAmount : makerAmount;
    const usd = side === "BUY" ? makerAmount : takerAmount;
    if (
      this.rules.maxOrderAgeSec !== undefined &&
      this.now() - Number(o.timestamp) > this.rules.maxOrderAgeSec * 1000
    ) {
      return reject("[fake] invalid order: timestamp is too old");
    }
    if (
      this.rules.marketBuyDecimals &&
      side === "BUY" &&
      (ot === "FOK" || ot === "FAK") &&
      (makerAmount % 10_000n !== 0n || takerAmount % 10n !== 0n)
    ) {
      return reject(
        "invalid amounts, the market buy orders maker amount supports a max accuracy of 2 decimals, taker amount a max of 5 decimals",
      );
    }
    const marketable = () =>
      this.liquidity(
        market,
        tokenId,
        side,
        side === "BUY" ? (usd * 1_000_000n) / shares : (usd * 1_000_000n + shares - 1n) / shares,
      ).length > 0;
    if (this.rules.minSize && !(this.rules.minSizeRestingOnly && marketable())) {
      const min = toMicros(market.minOrderSize);
      const have = this.rules.minSize === "shares" ? shares : usd;
      if (have < min) return reject(`Size (${units(have)}) lower than the minimum: ${market.minOrderSize}`);
    }
    if (this.nextStatuses.length === 0 && (this.rules.matching || this.rules.postOnlyCross)) {
      // Integer prices p: p ≤ usd/shares ⇔ p ≤ floor(…) (BUY); p ≥ usd/shares ⇔ p ≥ ceil(…) (SELL).
      const limit = side === "BUY" ? (usd * 1_000_000n) / shares : (usd * 1_000_000n + shares - 1n) / shares;
      const plan = this.liquidity(market, tokenId, side, limit);
      if (p.postOnly === true && plan.length > 0) return reject("invalid post-only order: order crosses book");
      if (this.rules.matching && plan.length > 0) {
        if (side === "BUY" && this.rules.minMarketableBuyUsd !== undefined && usd < this.rules.minMarketableBuyUsd) {
          return reject(
            `invalid amount for a marketable BUY order ($${units(usd)}), min size: ${units(this.rules.minMarketableBuyUsd)}`,
          );
        }
        return this.execute({
          id: orderId,
          auth,
          market: market,
          tokenId,
          side,
          shares,
          usd,
          orderType: ot,
          expiration: String(o.expiration),
          timestamp: Number(o.timestamp),
          plan,
          reject,
        });
      }
    }
    const status = this.nextStatuses.shift() ?? "live";
    if (status === "killed") {
      if (ot === "FOK") return reject("order couldn't be fully filled. FOK orders are fully filled or killed.");
      if (ot === "FAK")
        return reject("no orders found to match with FAK order. FAK orders are partially filled or killed.");
      return reject("killed is only valid for FOK / FAK");
    }
    const order: FakeOrder = {
      id: orderId,
      owner: auth.creds.apiKey,
      maker: wallet,
      market: market.conditionId,
      assetId: tokenId,
      side,
      makerAmount,
      takerAmount,
      price: ratio(usd, shares),
      originalSize: units(shares),
      sizeMatched: status === "matched" ? units(shares) : "0",
      orderType: ot,
      postOnly: p.postOnly === true,
      expiration: String(o.expiration),
      status:
        status === "live" ? "LIVE" : status === "matched" ? "MATCHED" : status === "delayed" ? "DELAYED" : "UNMATCHED",
      createdAt: Math.floor(this.now() / 1000),
      timestamp: Number(o.timestamp),
      associateTrades: [],
    };
    this.orders.set(id, order);
    return {
      success: true,
      errorMsg: "",
      orderID: orderId,
      status,
      makingAmount: status === "matched" ? units(makerAmount) : "",
      takingAmount: status === "matched" ? units(takerAmount) : "",
      transactionsHashes: [],
      tradeIDs: [],
    };
  }

  // ------------------------------------------------------------------ matching (opt-in, `rules.matching`)

  private levels(
    m: FakeMarket,
    token: string,
  ): { bids: { price: string; size: string }[]; asks: { price: string; size: string }[] } {
    const b = m.books?.[token];
    if (b) return { bids: (b.bids ??= []), asks: (b.asks ??= []) };
    return { bids: (m.bids ??= []), asks: (m.asks ??= []) };
  }

  private balanceKey(wallet: string, token: string | null): string {
    return token === null ? `${wallet}:COLLATERAL:` : `${wallet}:CONDITIONAL:${token}`;
  }

  private addBalance(wallet: string, token: string | null, delta: bigint): void {
    if (![...this.accounts.values()].some((a) => a.wallet === wallet)) return;
    const k = this.balanceKey(wallet, token);
    this.balances.set(k, (this.balances.get(k) ?? 0n) + delta);
  }

  /**
   * Liquidity an order at `limit` (micros per share of `token`) would take, best first: resting orders on the
   * token, complementary orders (BUY T′ at q ↔ ask on T at 1 − q; SELL T′ at q ↔ bid on T at 1 − q) and
   * static levels. `price` is on the taker's token.
   */
  private liquidity(m: FakeMarket, token: string, side: "BUY" | "SELL", limit: bigint): Liquidity[] {
    const comp = m.tokens[0] === token ? m.tokens[1] : m.tokens[0];
    const out: Liquidity[] = [];
    const ok = (p: bigint) => (side === "BUY" ? p <= limit : p >= limit);
    for (const o of this.orders.values()) {
      if (o.status !== "LIVE") continue;
      const left = toMicros(o.originalSize) - toMicros(o.sizeMatched);
      if (left <= 0n) continue;
      const op = toMicros(o.price);
      if (o.assetId === token && o.side !== side && ok(op))
        out.push({ kind: "order", order: o, price: op, makerPrice: op, left, token });
      if (o.assetId === comp && o.side === side && ok(1_000_000n - op))
        out.push({ kind: "order", order: o, price: 1_000_000n - op, makerPrice: op, left, token: comp });
    }
    const lv = this.levels(m, token);
    for (const l of side === "BUY" ? lv.asks : lv.bids) {
      const lp = toMicros(l.price);
      if (ok(lp) && toMicros(l.size) > 0n)
        out.push({ kind: "level", level: l, price: lp, makerPrice: lp, left: toMicros(l.size), token });
    }
    return out.sort((a, b) =>
      a.price === b.price ? 0 : (side === "BUY" ? a.price < b.price : a.price > b.price) ? -1 : 1,
    );
  }

  private execute(x: {
    id: Hex;
    auth: { account: Account; creds: FakeCreds };
    market: FakeMarket;
    tokenId: string;
    side: "BUY" | "SELL";
    shares: bigint;
    usd: bigint;
    orderType: string;
    expiration: string;
    timestamp: number;
    plan: Liquidity[];
    reject: (msg: string) => Record<string, unknown>;
  }): Record<string, unknown> {
    const wallet = x.auth.account.wallet;
    const selfTrade = this.rules.selfTrade ?? "match";
    const fills: { liq: Liquidity; take: bigint }[] = [];
    const cancelMakers: FakeOrder[] = [];
    let left = x.shares;
    for (const liq of x.plan) {
      if (left === 0n) break;
      if (liq.kind === "order" && liq.order.maker === wallet) {
        if (selfTrade === "reject") return x.reject("[fake] order couldn't be matched: self-trade");
        if (selfTrade === "reject-cancel-maker") {
          liq.order.status = "CANCELED";
          return x.reject(`order ${x.id} crosses the book`);
        }
        if (selfTrade === "cancel-maker") {
          cancelMakers.push(liq.order);
          continue;
        }
      }
      const take = liq.left < left ? liq.left : left;
      fills.push({ liq, take });
      left -= take;
    }
    for (const o of cancelMakers) o.status = "CANCELED";
    const filled = x.shares - left;
    if (x.orderType === "FOK" && left > 0n)
      return x.reject("order couldn't be fully filled. FOK orders are fully filled or killed.");
    if (x.orderType === "FAK" && filled === 0n)
      return x.reject("no orders found to match with FAK order. FAK orders are partially filled or killed.");

    // Notional at the fill prices (exact in micros: shares ≤ 2 dp × price ≤ 4 dp) and the taker fee: once for the
    // whole fill at its VWAP p̄ = Σ take·price / Σ take, truncated to 5 dp, as the venue charges it.
    const fee = x.market.fee ?? { rate: "0.07", exponent: 1 };
    const rate = toMicros(fee.rate);
    let notional = 0n;
    let usd12 = 0n; // Σ take × price, 1e12
    for (const f of fills) {
      notional += (f.take * f.liq.price) / 1_000_000n;
      usd12 += f.take * f.liq.price;
    }
    const den = filled * 1_000_000n; // p̄ = usd12 / den
    const e = BigInt(fee.exponent);
    const feeMicros =
      filled > 0n
        ? ((filled * rate * (usd12 * (den - usd12)) ** e * 100_000n) / (10n ** 12n * den ** (2n * e))) * 10n
        : 0n;
    if (this.rules.balances && filled > 0n) {
      const cash = this.balances.get(this.balanceKey(wallet, null)) ?? 0n;
      const held = this.balances.get(this.balanceKey(wallet, x.tokenId)) ?? 0n;
      if (x.side === "BUY" ? cash < notional + feeMicros : held < filled)
        return x.reject("not enough balance / allowance");
    }

    const now = Math.floor(this.now() / 1000);
    const tradeId = `trade-${++this.seq}`;
    const txHash = `0x${randomBytes(32).toString("hex")}`;
    const outcome = (token: string) => (x.market.tokens[0] === token ? "Up" : "Down");
    const makerOrders: Record<string, unknown>[] = [];
    for (const f of fills) {
      const l = f.liq;
      if (l.kind === "level") {
        l.level.size = units(toMicros(l.level.size) - f.take);
        makerOrders.push({
          order_id: `0x${randomBytes(32).toString("hex")}`,
          owner: "external",
          maker_address: EXTERNAL_MAKER,
          matched_amount: units(f.take),
          price: units(l.makerPrice),
          fee_rate_bps: "0",
          asset_id: l.token,
          outcome: outcome(l.token),
          side: x.side === "BUY" ? "SELL" : "BUY",
        });
        continue;
      }
      const mo = l.order;
      mo.sizeMatched = units(toMicros(mo.sizeMatched) + f.take);
      if (toMicros(mo.sizeMatched) >= toMicros(mo.originalSize)) mo.status = "MATCHED";
      mo.associateTrades.push(tradeId);
      const cost = (f.take * l.makerPrice) / 1_000_000n;
      this.addBalance(mo.maker, null, mo.side === "BUY" ? -cost : cost);
      this.addBalance(mo.maker, mo.assetId, mo.side === "BUY" ? f.take : -f.take);
      makerOrders.push({
        order_id: mo.id,
        owner: mo.owner,
        maker_address: mo.maker,
        matched_amount: units(f.take),
        price: mo.price,
        fee_rate_bps: "0",
        asset_id: mo.assetId,
        outcome: outcome(mo.assetId),
        side: mo.side,
      });
    }
    if (filled > 0n) {
      this.addBalance(wallet, null, x.side === "BUY" ? -(notional + feeMicros) : notional - feeMicros);
      this.addBalance(wallet, x.tokenId, x.side === "BUY" ? filled : -filled);
      const t: FakeTrade = {
        id: tradeId,
        taker_order_id: x.id,
        market: x.market.conditionId,
        asset_id: x.tokenId,
        side: x.side,
        size: units(filled),
        price: units(fills[0]!.liq.price),
        fee_rate_bps: (rate / 100n).toString(),
        status: "TRADE_STATUS_MATCHED",
        match_time: String(now),
        last_update: String(now),
        outcome: outcome(x.tokenId),
        owner: x.auth.creds.apiKey,
        maker_address: wallet,
        trader_side: "TAKER",
        bucket_index: 0,
        transaction_hash: txHash,
        maker_orders: makerOrders,
      };
      this.trades.push(t);
    }
    const full = left === 0n;
    const rests = !full && (x.orderType === "GTC" || x.orderType === "GTD");
    const order: FakeOrder = {
      id: x.id,
      owner: x.auth.creds.apiKey,
      maker: wallet,
      market: x.market.conditionId,
      assetId: x.tokenId,
      side: x.side,
      makerAmount: x.side === "BUY" ? x.usd : x.shares,
      takerAmount: x.side === "BUY" ? x.shares : x.usd,
      price: ratio(x.usd, x.shares),
      originalSize: units(x.shares),
      sizeMatched: units(filled),
      orderType: x.orderType,
      postOnly: false,
      expiration: x.expiration,
      status: full ? "MATCHED" : rests ? "LIVE" : "CANCELED",
      createdAt: now,
      timestamp: x.timestamp,
      associateTrades: filled > 0n ? [tradeId] : [],
    };
    this.orders.set(x.id.toLowerCase(), order);
    const status = filled > 0n && !rests ? "matched" : "live";
    return {
      success: true,
      errorMsg: "",
      orderID: x.id,
      status,
      makingAmount: filled === 0n ? "" : units(x.side === "BUY" ? notional : filled),
      takingAmount: filled === 0n ? "" : units(x.side === "BUY" ? filled : notional),
      transactionsHashes: filled > 0n ? [txHash] : [],
      tradeIDs: filled > 0n ? [tradeId] : [],
    };
  }

  private orderJson(o: FakeOrder): Record<string, unknown> {
    return {
      id: o.id,
      status: o.status,
      owner: o.owner,
      maker_address: o.maker,
      market: o.market,
      asset_id: o.assetId,
      side: o.side,
      original_size: o.originalSize,
      size_matched: o.sizeMatched,
      price: o.price,
      associate_trades: o.associateTrades,
      outcome: "Up",
      created_at: o.createdAt,
      expiration: o.expiration,
      order_type: o.orderType,
    };
  }

  private page<T>(
    items: T[],
    cursor: string | undefined,
  ): { data: T[]; next_cursor: string; limit: number; count: number } {
    const offset = cursor && cursor !== END_CURSOR ? Number(Buffer.from(cursor, "base64").toString()) : 0;
    const data = items.slice(offset, offset + this.pageSize);
    const end = offset + this.pageSize >= items.length;
    return {
      data,
      next_cursor: end ? END_CURSOR : Buffer.from(String(offset + this.pageSize)).toString("base64"),
      limit: this.pageSize,
      count: data.length,
    };
  }

  private cancelOne(
    id: string,
    auth: { creds: FakeCreds; account: Account },
    out: { canceled: string[]; not_canceled: Record<string, string> },
  ): void {
    const o = this.orders.get(id.toLowerCase());
    if (!o || o.maker !== auth.account.wallet) out.not_canceled[id] = "order not found";
    else if (o.status !== "LIVE") out.not_canceled[id] = "order can't be canceled, already matched or canceled";
    else {
      o.status = "CANCELED";
      out.canceled.push(id);
    }
  }

  private routes(): void {
    const app = this.app;
    type H = (req: FastifyRequest, rec: RecordedRequest) => Promise<unknown> | unknown;
    const route = (method: "GET" | "POST" | "DELETE", url: string, h: H, key = `${method} ${url}`) => {
      app.route({
        method,
        url,
        handler: async (req: FastifyRequest, reply: FastifyReply) => {
          const rec = this.record(req);
          if (this.rules.deadManWindowMs !== undefined) this.runDeadManSwitch(this.rules.deadManWindowMs);
          const fault = this.faults.get(key)?.shift();
          if (fault?.delayMs) await new Promise((r) => setTimeout(r, fault.delayMs));
          let result: unknown;
          try {
            if (!fault || fault.accept) result = await h(req, rec);
          } catch (err) {
            if (!(err instanceof HttpFail)) throw err;
            rec.rejected = err.message;
            return reply.code(err.status).send(err.body);
          }
          if (fault) {
            if (fault.destroy) {
              reply.hijack();
              req.raw.socket.destroy();
              return;
            }
            if (fault.headers) void reply.headers(fault.headers);
            return reply.code(fault.status ?? 500).send(fault.body ?? { error: "fault" });
          }
          if (typeof result === "string") return reply.type("text/plain").send(result);
          return reply.send(result);
        },
      });
    };

    for (const forbidden of ["/cancel-all", "/cancel-market-orders"]) {
      app.delete(forbidden, async (req) => {
        this.record(req);
        this.forbiddenCalls.push(`DELETE ${forbidden}`);
        return { canceled: [], not_canceled: {} };
      });
    }

    // Public.
    route("GET", "/time", () => String(Math.floor(this.now() / 1000)));
    const marketOfToken = (req: FastifyRequest) => {
      const token = (req.query as Record<string, string>).token_id ?? "";
      const m = [...this.markets.values()].find((x) => x.tokens.includes(token));
      if (!m) throw new HttpFail(404, "No orderbook exists for the requested token id");
      return { m, token };
    };
    route("GET", "/tick-size", (req) => ({ minimum_tick_size: Number(marketOfToken(req).m.tickSize) }));
    route("GET", "/neg-risk", (req) => ({ neg_risk: marketOfToken(req).m.negRisk }));
    route("GET", "/book", (req) => {
      const { m, token } = marketOfToken(req);
      const lv = this.levels(m, token);
      const resting = (side: "BUY" | "SELL") =>
        this.rules.matching
          ? [...this.orders.values()]
              .filter((o) => o.assetId === token && o.status === "LIVE" && o.side === side)
              .map((o) => ({ price: o.price, size: units(toMicros(o.originalSize) - toMicros(o.sizeMatched)) }))
          : [];
      return {
        market: m.conditionId,
        asset_id: token,
        timestamp: String(this.now()),
        hash: randomBytes(20).toString("hex"),
        bids: [...lv.bids, ...resting("BUY")].sort((a, b) => decCmp(a.price, b.price)),
        asks: [...lv.asks, ...resting("SELL")].sort((a, b) => decCmp(b.price, a.price)),
        min_order_size: m.minOrderSize,
        tick_size: m.tickSize,
        neg_risk: m.negRisk,
        last_trade_price: "",
      };
    });
    route(
      "GET",
      "/clob-markets/:id",
      (req) => {
        const m = this.markets.get((req.params as { id: string }).id.toLowerCase());
        if (!m) throw new HttpFail(404, "market not found");
        return {
          nr: m.negRisk,
          mts: Number(m.tickSize),
          mos: Number(m.minOrderSize),
          t: m.tokens.map((t, i) => ({ t, o: i === 0 ? "Up" : "Down" })),
          fd: { r: Number(m.fee?.rate ?? "0.07"), e: m.fee?.exponent ?? 1, to: true },
        };
      },
      "GET /clob-markets",
    );

    // L1.
    route("POST", "/auth/api-key", async (req) => {
      const { account, nonce } = await this.l1(req);
      if (account.keys.has(nonce)) throw new HttpFail(400, "Could not create api key");
      return this.issueKey(account, nonce);
    });
    route("GET", "/auth/derive-api-key", async (req) => {
      const { account, nonce } = await this.l1(req);
      const k = account.keys.get(nonce);
      if (!k) throw new HttpFail(400, "Could not derive api key!");
      return k;
    });

    // L2.
    route("GET", "/auth/ban-status/closed-only", (req) => {
      this.l2(req);
      return { closed_only: this.closedOnly };
    });
    route("GET", "/balance-allowance", (req) => {
      const { account } = this.l2(req);
      const q = req.query as Record<string, string>;
      if (q.signature_type !== "3") throw new HttpFail(400, "invalid signature_type");
      const bal = this.balances.get(`${account.wallet}:${q.asset_type}:${q.token_id ?? ""}`) ?? 0n;
      return {
        balance: bal.toString(),
        allowances: { [EXCHANGE]: ((1n << 256n) - 1n).toString(), [NEG_RISK_EXCHANGE]: ((1n << 256n) - 1n).toString() },
      };
    });
    route("GET", "/balance-allowance/update", (req) => {
      this.l2(req);
      return "";
    });
    route("POST", "/order", async (req) => {
      const auth = this.l2(req);
      const r = await this.placeOrder(this.json(req), auth);
      if (r.success !== true) throw new HttpFail(400, String(r.errorMsg), r);
      return r;
    });
    route("POST", "/orders", async (req) => {
      const auth = this.l2(req);
      const items = this.json(req);
      if (!Array.isArray(items) || items.length === 0) throw new HttpFail(400, "Invalid order payload");
      if (items.length > 15) throw new HttpFail(400, "Too many orders in payload, max allowed: 15");
      const out: unknown[] = [];
      for (const it of items) out.push(await this.placeOrder(it, auth));
      return out;
    });
    route("DELETE", "/order", (req) => {
      const auth = this.l2(req);
      const b = this.json(req) as { orderID?: unknown };
      if (typeof b?.orderID !== "string") throw new HttpFail(400, "Invalid order payload");
      const o = this.orders.get(b.orderID.toLowerCase());
      if (!o || o.status !== "LIVE" || o.maker !== auth.account.wallet)
        throw new HttpFail(500, "there are no matching orders");
      const out = { canceled: [] as string[], not_canceled: {} as Record<string, string> };
      this.cancelOne(b.orderID, auth, out);
      return out;
    });
    route("DELETE", "/orders", (req) => {
      const auth = this.l2(req);
      const ids = this.json(req);
      if (!Array.isArray(ids)) throw new HttpFail(400, "Invalid order payload");
      if (ids.length > 1000) throw new HttpFail(400, "Too many orders in payload, max allowed: 1000");
      const out = { canceled: [] as string[], not_canceled: {} as Record<string, string> };
      for (const id of ids) this.cancelOne(String(id), auth, out);
      return out;
    });
    route(
      "GET",
      "/data/order/:id",
      (req) => {
        const auth = this.l2(req);
        const o = this.orders.get((req.params as { id: string }).id.toLowerCase());
        return o && o.maker === auth.account.wallet ? this.orderJson(o) : null;
      },
      "GET /data/order",
    );
    route("GET", "/data/orders", (req) => {
      const auth = this.l2(req);
      const q = req.query as Record<string, string>;
      // Scoped to the API key, as the venue does.
      const live = [...this.orders.values()].filter(
        (o) =>
          o.maker === auth.account.wallet &&
          o.owner === auth.creds.apiKey &&
          o.status === "LIVE" &&
          (!q.market || o.market === q.market) &&
          (!q.asset_id || o.assetId === q.asset_id) &&
          (!q.id || o.id === q.id),
      );
      return this.page(
        live.map((o) => this.orderJson(o)),
        q.next_cursor,
      );
    });
    route("GET", "/data/trades", (req) => {
      const auth = this.l2(req);
      const q = req.query as Record<string, string>;
      const wallet = auth.account.wallet;
      const mine = (t: FakeTrade) =>
        t.maker_address === wallet ||
        t.maker_orders.some((m) => (m as { maker_address?: string }).maker_address === wallet);
      const list = this.trades.filter(
        (t) =>
          mine(t) &&
          (!q.market || t.market === q.market) &&
          (!q.asset_id || t.asset_id === q.asset_id) &&
          (!q.after || Number(t.match_time) >= Number(q.after)) &&
          (!q.before || Number(t.match_time) <= Number(q.before)),
      );
      // `trader_side` is relative to the caller: a trade where only one of our resting orders was hit reads MAKER.
      return this.page(
        list.map((t) => (t.maker_address === wallet ? t : { ...t, trader_side: "MAKER" as const })),
        q.next_cursor,
      );
    });
    route("POST", "/v1/heartbeats", (req) => {
      const { creds } = this.l2(req);
      const b = this.json(req) as { heartbeat_id?: unknown };
      const cur = this.heartbeats.get(creds.apiKey);
      const sent = typeof b?.heartbeat_id === "string" ? b.heartbeat_id : null;
      if (sent === null || (cur ? sent !== cur.id : sent !== "")) {
        throw new HttpFail(400, "Invalid Heartbeat ID", { error: "Invalid Heartbeat ID", heartbeat_id: cur?.id ?? "" });
      }
      const next = { id: randomBytes(8).toString("hex"), at: this.now() };
      this.heartbeats.set(creds.apiKey, next);
      return { heartbeat_id: next.id };
    });
  }
}

// Small exact decimal helpers for the fake (strings in, strings out; never floats).
function toMicros(s: string): bigint {
  const [i, f = ""] = s.split(".");
  return BigInt(i || "0") * 1_000_000n + BigInt((f + "000000").slice(0, 6));
}
function units(m: bigint): string {
  const s = m.toString().padStart(7, "0");
  const frac = s.slice(-6).replace(/0+$/, "");
  return frac ? `${s.slice(0, -6)}.${frac}` : s.slice(0, -6);
}
function decAdd(a: string, b: string): string {
  return units(toMicros(a) + toMicros(b));
}
function decCmp(a: string, b: string): number {
  const x = toMicros(a);
  const y = toMicros(b);
  return x === y ? 0 : x < y ? -1 : 1;
}
/** usd / shares as a price with 6 decimals (floored). */
function ratio(usd: bigint, shares: bigint): string {
  return units((usd * 1_000_000n) / shares);
}
