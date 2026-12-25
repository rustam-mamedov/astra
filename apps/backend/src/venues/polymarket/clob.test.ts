import { MockAgent } from "undici";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testKey } from "../../../test/fixtures/polymarket/golden.js";
import { VenueError } from "../errors.js";
import { venueMetrics } from "../metrics.js";
import { HttpTransport, ServerClock } from "../transport.js";
import type { SignedOrder } from "../types.js";
import { decodeSecret, hmacSignature, L2Signer } from "./auth.js";
import {
  ClobClient,
  matchResults,
  orderPayload,
  orderStatusOf,
  parseBook,
  parseClobMarket,
  parseSubmitResult,
  parseTrade,
  tradeStatusOf,
} from "./clob.js";
import { OrderSigner } from "./order-signing.js";

const origin = "https://clob.test";
const SECRET = Buffer.alloc(32, 7).toString("base64url") + "=";
const account = privateKeyToAccount(testKey("clob-test"));
const WALLET = "0x1111111111111111111111111111111111111111";
const TOKEN = "71321045679252212594626385532706912750332728571942532289631379312455583992563";
const ID = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, "0")}`;

type Opts = { headers?: unknown; body?: unknown; method: string; path: string };
function hdr(opts: Opts, name: string): string {
  const h = opts.headers as Record<string, string> | string[] | undefined;
  if (Array.isArray(h)) {
    for (let i = 0; i < h.length; i += 2) if (h[i]!.toLowerCase() === name.toLowerCase()) return h[i + 1]!;
    return "";
  }
  for (const [k, v] of Object.entries(h ?? {})) if (k.toLowerCase() === name.toLowerCase()) return v;
  return "";
}

/** Asserts the request carries a valid L2 signature over exactly the bytes that were sent. */
function assertSigned(opts: Opts): void {
  const body = typeof opts.body === "string" ? opts.body : undefined;
  const path = opts.path.split("?")[0]!;
  const ts = Number(hdr(opts, "POLY_TIMESTAMP"));
  expect(hdr(opts, "POLY_API_KEY")).toBe("key-1");
  expect(hdr(opts, "POLY_ADDRESS")).toBe(account.address);
  expect(hdr(opts, "POLY_SIGNATURE")).toBe(hmacSignature(decodeSecret(SECRET), ts, opts.method, path, body));
}

let agent: MockAgent;
let clob: ClobClient;
const auth = new L2Signer(account.address, { apiKey: "key-1", secret: SECRET, passphrase: "pp" });

beforeEach(() => {
  agent = new MockAgent();
  agent.disableNetConnect();
  clob = new ClobClient({
    transport: new HttpTransport({ origin, service: "clob", dispatcher: agent, metrics: venueMetrics() }),
    clock: new ServerClock(),
  });
});
afterEach(async () => {
  agent.assertNoPendingInterceptors();
  await agent.close();
});

async function signed(n = 1, extra: Partial<Parameters<OrderSigner["sign"]>[0]> = {}): Promise<SignedOrder[]> {
  const s = new OrderSigner({ privateKey: testKey("clob-test"), wallet: WALLET });
  const out: SignedOrder[] = [];
  for (let i = 0; i < n; i++) {
    out.push(
      await s.sign({
        tokenId: TOKEN,
        side: "BUY",
        makerAmount: 5_200_000n,
        takerAmount: 10_000_000n,
        negRisk: false,
        orderType: "GTC",
        timestamp: 1_790_000_000_000 + i,
        ...extra,
      }),
    );
  }
  return out;
}

describe("public endpoints", () => {
  it("syncs the venue clock from /time", async () => {
    const now = Math.floor(Date.now() / 1000) + 3600;
    agent.get(origin).intercept({ path: "/time", method: "GET" }).reply(200, String(now));
    expect(await clob.syncTime()).toBe(now);
    expect(Math.abs(clob.clock.nowSec() - now)).toBeLessThanOrEqual(1);
  });

  it("parses tick size, neg risk and clob-markets", async () => {
    const p = agent.get(origin);
    p.intercept({ path: `/tick-size?token_id=${TOKEN}`, method: "GET" }).reply(200, '{"minimum_tick_size":0.01}');
    p.intercept({ path: `/neg-risk?token_id=${TOKEN}`, method: "GET" }).reply(200, { neg_risk: true });
    expect(await clob.tickSize(TOKEN)).toBe("0.01");
    expect(await clob.negRisk(TOKEN)).toBe(true);
    const cid = ID(0xabc);
    p.intercept({ path: `/clob-markets/${cid}`, method: "GET" }).reply(
      200,
      '{"nr":false,"mts":0.001,"mos":5,"t":[{"t":"1","o":"Up"},{"t":"2","o":"Down"}],"fd":{"r":0.07,"e":1}}',
    );
    expect(await clob.clobMarket(cid)).toEqual({
      conditionId: cid,
      negRisk: false,
      tickSize: "0.001",
      minOrderSize: 5_000_000n,
      tokenIds: ["1", "2"],
      feeRate: 70_000n,
      feeExponent: 1,
      takerDelay: null,
    });
    // `itode` wins over `sd` (seconds); anything malformed reads as no delay.
    const base = { mts: "0.01", t: [], fd: { r: 0 } };
    expect(parseClobMarket(cid, { ...base, itode: true, sd: 3 }).takerDelay).toEqual({ kind: "itode" });
    expect(parseClobMarket(cid, { ...base, sd: 3 }).takerDelay).toEqual({ kind: "sports", ms: 3000 });
    expect(parseClobMarket(cid, { ...base, sd: "0.5" }).takerDelay).toEqual({ kind: "sports", ms: 500 });
    expect(parseClobMarket(cid, { ...base, sd: 0, itode: false }).takerDelay).toBeNull();
    expect(parseClobMarket(cid, { ...base, sd: "x" }).takerDelay).toBeNull();
    expect(() => parseClobMarket(cid, { mts: "0.02", t: [] })).toThrow(VenueError);
    // A fee rate without its exponent would price the fee as `shares × rate`; fractional exponents are refused.
    expect(() => parseClobMarket(cid, { mts: "0.01", t: [], fd: { r: 0.07 } })).toThrow(/fd.e is missing/);
    expect(() => parseClobMarket(cid, { mts: "0.01", t: [], fd: { r: 0.07, e: 1.5 } })).toThrow(/fd.e/);
    expect(parseClobMarket(cid, { mts: "0.01", t: [], fd: { r: 0 } })).toMatchObject({ feeRate: 0n, feeExponent: 0 });
    await expect(clob.tickSize("abc")).rejects.toThrow(/Invalid token id/);
  });

  it("parses a book best-first", () => {
    const b = parseBook(
      JSON.parse(
        '{"market":"0xab","asset_id":"1","timestamp":"1790000000123","hash":"h","bids":[{"price":"0.40","size":"10"},{"price":"0.48","size":"2.5"}],"asks":[{"price":"0.60","size":"1"},{"price":"0.52","size":"3"}],"min_order_size":"5","tick_size":"0.01","neg_risk":false}',
      ),
    );
    expect(b.bids.map((l) => l.price)).toEqual([480_000n, 400_000n]);
    expect(b.asks.map((l) => l.price)).toEqual([520_000n, 600_000n]);
    expect(b.bids[0]!.size).toBe(2_500_000n);
    expect(b.timestamp).toBe(1_790_000_000_123);
    expect(b.tickSize).toBe("0.01");
    expect(b.minOrderSize).toBe(5_000_000n);
  });
});

describe("API keys (L1)", () => {
  it("creates, and derives on 400", async () => {
    const p = agent.get(origin);
    p.intercept({ path: "/auth/api-key", method: "POST" }).reply(400, { error: "Could not create api key" });
    p.intercept({ path: "/auth/derive-api-key", method: "GET" }).reply(200, (opts) => {
      expect(hdr(opts as Opts, "POLY_ADDRESS")).toBe(account.address);
      expect(hdr(opts as Opts, "POLY_NONCE")).toBe("0");
      return { apiKey: "k", secret: "s", passphrase: "p" };
    });
    expect(await clob.createOrDeriveApiKey(account)).toEqual({ apiKey: "k", secret: "s", passphrase: "p" });
  });

  it("never leaks a response body in errors", async () => {
    agent
      .get(origin)
      .intercept({ path: "/auth/api-key", method: "POST" })
      .reply(200, { apiKey: "k", secret: "TOPSECRET" });
    const err = await clob.createOrDeriveApiKey(account).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VenueError);
    expect(JSON.stringify(err)).not.toContain("TOPSECRET");
    expect((err as VenueError).body).toBeUndefined();
  });
});

describe("orders (L2)", () => {
  it("posts one order with the reference body and a valid signature", async () => {
    const [o] = await signed(1, { orderType: "GTD", expiration: 1_790_000_600, postOnly: true });
    agent
      .get(origin)
      .intercept({ path: "/order", method: "POST" })
      .reply(200, (opts) => {
        assertSigned(opts as Opts);
        const body = String((opts as Opts).body);
        expect(body).toBe(JSON.stringify(orderPayload(o!, "key-1")));
        expect(Object.keys(JSON.parse(body) as object)).toEqual([
          "deferExec",
          "order",
          "orderType",
          "owner",
          "postOnly",
        ]);
        expect(body).toContain(`"salt":${o!.order.salt},`);
        return {
          success: true,
          errorMsg: "",
          orderID: o!.orderHash,
          status: "live",
          makingAmount: "",
          takingAmount: "",
          tradeIDs: [],
          transactionsHashes: [],
        };
      });
    const [r] = await clob.postOrders(auth, [o!]);
    expect(r).toMatchObject({
      ok: true,
      orderId: o!.orderHash,
      status: "live",
      makingAmount: 0n,
      takingAmount: 0n,
      error: null,
    });
  });

  it("posts a batch and treats success:true with errorMsg as a rejection", async () => {
    const os = await signed(3);
    agent
      .get(origin)
      .intercept({ path: "/orders", method: "POST" })
      .reply(200, (opts) => {
        assertSigned(opts as Opts);
        const body = JSON.parse(String((opts as Opts).body)) as unknown[];
        expect(body).toHaveLength(3);
        return JSON.stringify([
          {
            success: true,
            errorMsg: "",
            orderID: os[0]!.orderHash,
            status: "matched",
            makingAmount: "5.2",
            takingAmount: "10",
            tradeIDs: ["t1"],
            transactionsHashes: ["0xdead"],
          },
          { success: true, errorMsg: "the market is not yet ready to process new orders", orderID: "", status: "" },
          { success: false, errorMsg: "not enough balance / allowance", orderID: "", status: "" },
        ]);
      });
    const rs = await clob.postOrders(auth, os);
    expect(rs[0]).toMatchObject({
      ok: true,
      status: "matched",
      makingAmount: 5_200_000n,
      takingAmount: 10_000_000n,
      tradeIds: ["t1"],
      transactionHashes: ["0xdead"],
    });
    expect(rs[1]!.ok).toBe(false);
    expect(rs[1]!.error).toMatchObject({ kind: "market_closed", reason: "not_ready" });
    expect(rs[2]!.error?.kind).toBe("balance");
  });

  it("maps HTTP rejections to results and throws only outcome-unknown errors", async () => {
    const [o] = await signed(1, { orderType: "FOK" });
    const p = agent.get(origin);
    p.intercept({ path: "/order", method: "POST" }).reply(400, {
      error: "order couldn't be fully filled. FOK orders are fully filled or killed.",
    });
    expect((await clob.postOrders(auth, [o!]))[0]!.error?.kind).toBe("fok_killed");
    p.intercept({ path: "/order", method: "POST" }).reply(503, { code: "post_only_mode", retry_after_seconds: 30 });
    const [r] = await clob.postOrders(auth, [o!]);
    expect(r!.error).toMatchObject({ kind: "post_only_mode", retryAfterMs: 30_000 });
    p.intercept({ path: "/order", method: "POST" }).reply(500, { error: "order timed out" });
    await expect(clob.postOrders(auth, [o!])).rejects.toMatchObject({ kind: "network", reason: "order_timed_out" });
    await expect(clob.postOrders(auth, await signed(16))).rejects.toMatchObject({ reason: "too_many_orders" });
  });

  it("treats `unmatched` as a successful placement", () => {
    expect(parseSubmitResult({ success: true, errorMsg: "", orderID: ID(1), status: "unmatched" })).toMatchObject({
      ok: true,
      status: "unmatched",
      error: null,
    });
  });

  it.each([
    ["an unfamiliar status", { success: true, errorMsg: "", orderID: ID(1), status: "queued" }],
    ["no order id", { success: true, errorMsg: "", orderID: "", status: "live" }],
    ["no `success` flag", { errorMsg: "", orderID: ID(1), status: "live" }],
  ])("neither accepted nor rejected (%s) is outcome-unknown, never a rejection", async (_n, body) => {
    // A rejection is final for the engine, while this order may be resting on the book.
    const [o] = await signed(1);
    agent.get(origin).intercept({ path: "/order", method: "POST" }).reply(200, body);
    await expect(clob.postOrders(auth, [o!])).rejects.toMatchObject({ kind: "unknown" });
  });

  it("an explicit refusal is a rejection whatever the other fields say", () => {
    expect(parseSubmitResult({ success: false, errorMsg: "", orderID: ID(1), status: "live" }).ok).toBe(false);
    expect(parseSubmitResult({ success: true, errorMsg: "no", orderID: ID(1), status: "live" }).ok).toBe(false);
  });

  it("an unparseable amount on an accepted order is outcome-unknown, not a TypeError", () => {
    expect(() =>
      parseSubmitResult({ success: true, errorMsg: "", orderID: ID(1), status: "matched", makingAmount: "1.2.3" }),
    ).toThrow(expect.objectContaining({ kind: "unknown" }) as unknown as Error);
  });

  it("pairs batch results with orders by order hash, rejections without an id fill the rest in order", () => {
    const orders = [ID(1), ID(2), ID(3)].map((h) => ({ orderHash: h }) as unknown as SignedOrder);
    const ok = (n: number) => parseSubmitResult({ success: true, errorMsg: "", orderID: ID(n), status: "live" });
    const bad = parseSubmitResult({
      success: false,
      errorMsg: "not enough balance / allowance",
      orderID: "",
      status: "",
    });
    const r = matchResults(orders, [ok(3), bad, ok(1)]);
    expect(r.map((x) => x.orderId)).toEqual([ID(1), null, ID(3)]);
    expect(r[1]!.ok).toBe(false);
    expect(() => matchResults(orders, [ok(9), ok(1), ok(2)])).toThrow(/unexpected order/);
    expect(() => matchResults(orders, [ok(1), ok(1), ok(2)])).toThrow(/unexpected order/);
  });

  it("cancels by id only, in chunks of 1000", async () => {
    const p = agent.get(origin);
    p.intercept({ path: "/order", method: "DELETE" }).reply(200, (opts) => {
      assertSigned(opts as Opts);
      expect(String((opts as Opts).body)).toBe(`{"orderID":"${ID(1)}"}`);
      return { canceled: [ID(1)], not_canceled: {} };
    });
    expect(await clob.cancelOrders(auth, [ID(1), ID(1)])).toEqual({ canceled: [ID(1)], notCanceled: {} });

    p.intercept({ path: "/order", method: "DELETE" }).reply(500, { error: "there are no matching orders" });
    expect(await clob.cancelOrders(auth, [ID(2)])).toEqual({
      canceled: [],
      notCanceled: { [ID(2)]: "there are no matching orders" },
    });
    p.intercept({ path: "/orders", method: "DELETE" }).reply(500, { error: "there are no matching orders" });
    expect(await clob.cancelOrders(auth, [ID(3), ID(4)])).toEqual({
      canceled: [],
      notCanceled: { [ID(3)]: "there are no matching orders", [ID(4)]: "there are no matching orders" },
    });

    const ids = Array.from({ length: 1500 }, (_, i) => ID(i + 10));
    const sizes: number[] = [];
    p.intercept({ path: "/orders", method: "DELETE" })
      .reply(200, (opts) => {
        assertSigned(opts as Opts);
        const b = JSON.parse(String((opts as Opts).body)) as string[];
        sizes.push(b.length);
        return { canceled: b.slice(1), not_canceled: { [b[0]!]: "already matched" } };
      })
      .times(2);
    const r = await clob.cancelOrders(auth, ids);
    expect(sizes).toEqual([1000, 500]);
    expect(r.canceled).toHaveLength(1498);
    expect(Object.keys(r.notCanceled)).toEqual([ID(10), ID(1010)]);
    await expect(clob.cancelOrders(auth, ["abc"])).rejects.toThrow(/Invalid order id/);
  });

  it("has no bulk-cancel methods", () => {
    const names = Object.getOwnPropertyNames(ClobClient.prototype).join(" ");
    expect(names).not.toMatch(/cancelAll|cancelMarket/i);
  });
});

describe("reads (L2)", () => {
  const order = {
    id: ID(5),
    status: "LIVE",
    market: ID(9),
    asset_id: TOKEN,
    side: "BUY",
    price: "0.52",
    original_size: "10",
    size_matched: "2.5",
    order_type: "GTC",
    owner: "key-1",
    maker_address: WALLET,
    outcome: "Up",
    created_at: 1790000000,
    expiration: "0",
    associate_trades: ["t1"],
  };

  it("pages open orders until LTE=", async () => {
    const p = agent.get(origin);
    p.intercept({ path: `/data/orders?market=${ID(9)}`, method: "GET" }).reply(200, (opts) => {
      assertSigned(opts as Opts);
      return { data: [order], next_cursor: "MTAw" };
    });
    p.intercept({ path: `/data/orders?market=${ID(9)}&next_cursor=MTAw`, method: "GET" }).reply(200, {
      data: [{ ...order, id: ID(6), status: "ORDER_STATUS_MATCHED" }],
      next_cursor: "LTE=",
    });
    const os = await clob.openOrders(auth, { market: ID(9) });
    expect(os.map((o) => [o.id, o.status])).toEqual([
      [ID(5), "live"],
      [ID(6), "matched"],
    ]);
    expect(os[0]).toMatchObject({
      price: 520_000n,
      originalSize: 10_000_000n,
      sizeMatched: 2_500_000n,
      orderType: "GTC",
      createdAt: 1_790_000_000_000,
      expiration: 0,
    });
  });

  it("returns null for an unknown order", async () => {
    const p = agent.get(origin);
    p.intercept({ path: `/data/order/${ID(5)}`, method: "GET" }).reply(200, "null", {
      headers: { "content-type": "application/json" },
    });
    expect(await clob.order(auth, ID(5))).toBeNull();
    p.intercept({ path: `/data/order/${ID(5)}`, method: "GET" }).reply(200, order);
    expect((await clob.order(auth, ID(5)))?.status).toBe("live");
  });

  it("parses trades and pages them", async () => {
    const t = {
      id: "t1",
      taker_order_id: ID(5),
      market: ID(9),
      asset_id: TOKEN,
      side: "BUY",
      size: "10",
      price: "0.52",
      fee_rate_bps: "0",
      status: "TRADE_STATUS_CONFIRMED",
      match_time: "1790000000",
      last_update: "1790000005",
      outcome: "Up",
      owner: "key-1",
      maker_address: WALLET,
      trader_side: "TAKER",
      bucket_index: 0,
      transaction_hash: "0xbeef",
      maker_orders: [
        {
          order_id: ID(7),
          owner: "x",
          maker_address: WALLET,
          asset_id: TOKEN,
          matched_amount: "10",
          price: "0.52",
          side: "SELL",
          outcome: "Up",
          fee_rate_bps: "",
        },
      ],
    };
    const p = agent.get(origin);
    p.intercept({ path: "/data/trades?after=1790000000", method: "GET" }).reply(200, {
      data: [t],
      next_cursor: "Mg==",
    });
    p.intercept({ path: "/data/trades?after=1790000000&next_cursor=Mg%3D%3D", method: "GET" }).reply(200, {
      data: [],
      next_cursor: "LTE=",
    });
    const ts = await clob.trades(auth, { after: 1_790_000_000 });
    expect(ts).toHaveLength(1);
    expect(ts[0]).toMatchObject({
      status: "CONFIRMED",
      size: 10_000_000n,
      matchTime: 1_790_000_000_000,
      transactionHash: "0xbeef",
      bucketIndex: 0,
    });
    expect(ts[0]!.makerOrders[0]).toMatchObject({ matchedAmount: 10_000_000n, feeRateBps: null, side: "SELL" });
    expect(parseTrade({ ...t, status: "MATCHED_NOT_BROADCASTED" }).status).toBe("MATCHED");
    // As /data/trades really answers: the maker's price is a ratio of its amounts, not a tick price.
    const odd = parseTrade({
      ...t,
      size: "23.255814",
      price: "0.043",
      maker_orders: [{ ...t.maker_orders[0], matched_amount: "23.255814", price: "0.042999999914" }],
    });
    expect(odd).toMatchObject({ price: 43_000n, priceRaw: "0.043" });
    expect(odd.makerOrders[0]).toMatchObject({
      price: 43_000n,
      priceRaw: "0.042999999914",
      matchedAmount: 23_255_814n,
    });
  });

  it("maps statuses", () => {
    expect(orderStatusOf("CANCELED")).toBe("cancelled");
    expect(orderStatusOf("delayed")).toBe("delayed");
    expect(orderStatusOf("weird")).toBe("unknown");
    expect(() => tradeStatusOf("weird")).toThrow(VenueError);
  });

  it("reads balance / allowance for the deposit wallet", async () => {
    const p = agent.get(origin);
    p.intercept({ path: "/balance-allowance?asset_type=COLLATERAL&signature_type=3", method: "GET" }).reply(
      200,
      (opts) => {
        assertSigned(opts as Opts);
        return {
          balance: "19870000",
          allowances: {
            "0xE111180000d2663C0091e4f400237545B87B996B":
              "115792089237316195423570985008687907853269984665640564039457584007913129639935",
          },
        };
      },
    );
    const b = await clob.balanceAllowance(auth, "COLLATERAL");
    expect(b.balance).toBe(19_870_000n);
    expect(b.allowances["0xE111180000d2663C0091e4f400237545B87B996B"]).toBe((1n << 256n) - 1n);
    p.intercept({
      path: `/balance-allowance/update?asset_type=CONDITIONAL&token_id=${TOKEN}&signature_type=3`,
      method: "GET",
    }).reply(200, "");
    await clob.updateBalanceAllowance(auth, "CONDITIONAL", TOKEN);
    p.intercept({ path: "/auth/ban-status/closed-only", method: "GET" }).reply(200, { closed_only: false });
    expect(await clob.closedOnly(auth)).toBe(false);
  });

  it("heartbeats and recovers the expected id from a 400", async () => {
    const p = agent.get(origin);
    p.intercept({ path: "/v1/heartbeats", method: "POST" }).reply(200, (opts) => {
      assertSigned(opts as Opts);
      expect(String((opts as Opts).body)).toBe('{"heartbeat_id":""}');
      return { heartbeat_id: "hb-1" };
    });
    expect(await clob.heartbeat(auth, "")).toEqual({ accepted: true, heartbeatId: "hb-1" });
    p.intercept({ path: "/v1/heartbeats", method: "POST" }).reply(400, {
      heartbeat_id: "hb-2",
      error: "Invalid Heartbeat ID",
    });
    expect(await clob.heartbeat(auth, "stale")).toEqual({ accepted: false, heartbeatId: "hb-2" });
    p.intercept({ path: "/v1/heartbeats", method: "POST" }).reply(401, { error: "Unauthorized/Invalid api key" });
    await expect(clob.heartbeat(auth, "hb-2")).rejects.toMatchObject({ kind: "auth" });
  });
});
