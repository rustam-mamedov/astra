import { privateKeyToAccount } from "viem/accounts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeClob, type FakeCreds } from "../../../test/fakes/fake-clob.js";
import { testKey } from "../../../test/fixtures/polymarket/golden.js";
import { venueMetrics } from "../metrics.js";
import { HttpTransport, ServerClock } from "../transport.js";
import type { SignedOrder } from "../types.js";
import { L2Signer } from "./auth.js";
import { ClobClient } from "./clob.js";
import { OrderSigner, type BuildOrderInput } from "./order-signing.js";
import { deriveDepositWallet } from "./wallet.js";

/**
 * Contract tests: the real client, signer and transport against a local fake CLOB that verifies
 * HMAC headers, bodies and signatures independently (viem recover), and replays venue failures.
 */

const account = privateKeyToAccount(testKey("contract-owner"));
const intruder = privateKeyToAccount(testKey("contract-intruder"));
const WALLET = deriveDepositWallet(account.address, "beacon");
const CONDITION = `0x${"ab".repeat(32)}` as const;
const UP = "71321045679252212594626385532706912750332728571942532289631379312455583992563";
const DOWN = "52114319501245915516055106046884209969926127482827954674443846427813813222426";

let fake: FakeClob;
let transport: HttpTransport;
let clob: ClobClient;
let creds: FakeCreds;
let auth: L2Signer;
const signer = new OrderSigner({ privateKey: testKey("contract-owner"), wallet: WALLET });

beforeAll(async () => {
  fake = new FakeClob({ pageSize: 2 });
  await fake.start();
});
afterAll(async () => {
  await fake.stop();
});

beforeEach(async () => {
  fake.orders.clear();
  fake.trades.length = 0;
  fake.requests.length = 0;
  fake.addMarket({
    conditionId: CONDITION,
    tokens: [UP, DOWN],
    tickSize: "0.01",
    minOrderSize: "5",
    negRisk: false,
    bids: [
      { price: "0.48", size: "100" },
      { price: "0.50", size: "20" },
    ],
    asks: [
      { price: "0.55", size: "30" },
      { price: "0.52", size: "10" },
    ],
  });
  transport = new HttpTransport({ origin: fake.url, service: "clob", metrics: venueMetrics() });
  clob = new ClobClient({ transport, clock: new ServerClock() });
  await clob.syncTime();
  creds = await clob.createOrDeriveApiKey(account);
  auth = new L2Signer(account.address, creds);
  fake.registerAccount(account.address, WALLET); // binds the deposit wallet; keeps the nonce-0 key issued above
  fake.requests.length = 0;
});
afterEach(async () => {
  expect(fake.forbiddenCalls).toEqual([]);
  expect(fake.requests.filter((r) => r.rejected?.startsWith("Unauthorized"))).toEqual([]);
  await transport.close();
});

function input(extra: Partial<BuildOrderInput> = {}): BuildOrderInput {
  return {
    tokenId: UP,
    side: "BUY",
    makerAmount: 5_200_000n,
    takerAmount: 10_000_000n,
    negRisk: false,
    orderType: "GTC",
    timestamp: clob.clock.now(),
    ...extra,
  };
}
const sign = (extra: Partial<BuildOrderInput> = {}, s: OrderSigner = signer): Promise<SignedOrder> =>
  s.sign(input(extra));

describe("contract: auth", () => {
  it("creates, then derives the same API key over L1 (ClobAuth recovered by the fake)", async () => {
    const other = privateKeyToAccount(testKey("contract-fresh"));
    const fresh = await clob.createOrDeriveApiKey(other);
    expect(await clob.createOrDeriveApiKey(other)).toEqual(fresh);
    fake.requests.length = 0;
    const again = await clob.createOrDeriveApiKey(account);
    expect(again).toEqual(creds);
    const paths = fake.requests.map((r) => `${r.method} ${r.path}`);
    expect(paths).toEqual(["POST /auth/api-key", "GET /auth/derive-api-key"]);
    expect(fake.requests[0]!.rejected).toBe("Could not create api key");
    expect(fake.requests.every((r) => r.headers.POLY_PASSPHRASE === undefined)).toBe(true);
  });

  it("signs L2 requests over the exact bytes (GET with query, POST, DELETE)", async () => {
    expect(await clob.closedOnly(auth)).toBe(false);
    fake.balances.set(`${WALLET}:COLLATERAL:`, 12_345_678n);
    expect((await clob.balanceAllowance(auth, "COLLATERAL")).balance).toBe(12_345_678n);
    const [r] = await clob.postOrders(auth, [await sign()]);
    expect(r!.ok).toBe(true);
    expect((await clob.cancelOrders(auth, [r!.orderId!])).canceled).toEqual([r!.orderId]);
    expect(fake.requests.every((x) => !x.rejected)).toBe(true);
  });

  it("the fake rejects a wrong HMAC secret and a wrong passphrase", async () => {
    const badSecret = new L2Signer(account.address, {
      ...creds,
      secret: Buffer.alloc(32, 1).toString("base64url") + "=",
    });
    await expect(clob.closedOnly(badSecret)).rejects.toMatchObject({ kind: "auth", httpStatus: 401 });
    const badPass = new L2Signer(account.address, { ...creds, passphrase: "nope" });
    await expect(clob.closedOnly(badPass)).rejects.toMatchObject({ kind: "auth", httpStatus: 401 });
    fake.requests.length = 0; // expected rejections
  });
});

describe("contract: public", () => {
  it("reads tick size, neg risk, clob-markets and a best-first book", async () => {
    expect(await clob.tickSize(UP)).toBe("0.01");
    expect(await clob.negRisk(UP)).toBe(false);
    const m = await clob.clobMarket(CONDITION);
    expect(m).toMatchObject({
      conditionId: CONDITION,
      tickSize: "0.01",
      minOrderSize: 5_000_000n,
      tokenIds: [UP, DOWN],
    });
    const book = await clob.book(UP);
    expect(book.bids[0]).toMatchObject({ price: 500_000n, size: 20_000_000n });
    expect(book.asks[0]).toMatchObject({ price: 520_000n, size: 10_000_000n });
  });
});

describe("contract: orders", () => {
  it("places a signed order; the venue orderID equals the locally known hash", async () => {
    const o = await sign();
    const [r] = await clob.postOrders(auth, [o]);
    expect(r).toMatchObject({ ok: true, orderId: o.orderHash, status: "live", error: null });
    const stored = fake.orders.get(o.orderHash.toLowerCase())!;
    expect(stored).toMatchObject({
      maker: WALLET,
      price: "0.52",
      originalSize: "10",
      orderType: "GTC",
      postOnly: false,
    });
    const venue = await clob.order(auth, o.orderHash);
    expect(venue).toMatchObject({ id: o.orderHash, status: "live" });
  });

  it("batches GTC, post-only GTD and a SELL; pages open orders; cancels by id", async () => {
    const exp = clob.clock.nowSec() + 600;
    const batch = [
      await sign(),
      await sign({ orderType: "GTD", postOnly: true, expiration: exp, makerAmount: 4_800_000n }),
      await sign({ tokenId: DOWN, side: "SELL", makerAmount: 10_000_000n, takerAmount: 4_700_000n }),
    ];
    const res = await clob.postOrders(auth, batch);
    expect(res.map((r) => r.ok)).toEqual([true, true, true]);
    expect(res.map((r) => r.orderId)).toEqual(batch.map((b) => b.orderHash));
    const body = JSON.parse(fake.requests.find((r) => r.path === "/orders")!.body!) as { postOnly?: boolean }[];
    expect(body.map((b) => b.postOnly)).toEqual([undefined, true, undefined]);

    const open = await clob.openOrders(auth);
    expect(open.map((o) => o.id).sort()).toEqual(batch.map((b) => b.orderHash).sort());
    expect(fake.requests.filter((r) => r.path === "/data/orders")).toHaveLength(2); // pageSize 2 → 2 pages

    const c1 = await clob.cancelOrders(auth, [batch[0]!.orderHash]);
    expect(c1.canceled).toEqual([batch[0]!.orderHash]);
    const c2 = await clob.cancelOrders(auth, [batch[1]!.orderHash, batch[2]!.orderHash, batch[0]!.orderHash]);
    expect(c2.canceled.sort()).toEqual([batch[1]!.orderHash, batch[2]!.orderHash].sort());
    expect(Object.keys(c2.notCanceled)).toEqual([batch[0]!.orderHash]);
    expect(await clob.openOrders(auth)).toEqual([]);
  });

  it("an order signed by another key for our wallet is rejected (signature recovered by the fake)", async () => {
    const forged = new OrderSigner({ privateKey: testKey("contract-intruder"), wallet: WALLET });
    expect(forged.address).toBe(intruder.address);
    const [r] = await clob.postOrders(auth, [await sign({}, forged)]);
    expect(r).toMatchObject({ ok: false, errorMsg: "invalid signature" });
    expect(fake.orders.size).toBe(0);
    fake.requests.length = 0;
  });

  it("a duplicate is rejected with reason duplicated; a killed FOK is fok_killed; `unmatched` is placed", async () => {
    const o = await sign();
    await clob.postOrders(auth, [o]);
    const [dup] = await clob.postOrders(auth, [o]);
    expect(dup!.error).toMatchObject({ reason: "duplicated" });
    fake.nextStatuses.push("killed");
    const [fok] = await clob.postOrders(auth, [await sign({ orderType: "FOK" })]);
    expect(fok).toMatchObject({ ok: false, orderId: null });
    expect(fok!.error).toMatchObject({ kind: "fok_killed", httpStatus: 400 });
    fake.nextStatuses.push("unmatched");
    const fak = await sign({ orderType: "FAK" });
    const [placed] = await clob.postOrders(auth, [fak]);
    expect(placed).toMatchObject({ ok: true, status: "unmatched", orderId: fak.orderHash, error: null });
    fake.requests.length = 0;
  });
});

describe("contract: venue failures", () => {
  it("425 restart, 429 rate limit, 503 post-only mode → per-order rejections with retry hints", async () => {
    fake.fail("POST /order", { status: 425, body: { error: "service not ready" } });
    fake.fail("POST /order", { status: 429, body: { error: "Too Many Requests" }, headers: { "retry-after": "2" } });
    fake.fail("POST /order", {
      status: 503,
      body: { code: "post_only_mode", error: "Trading is currently post-only", retry_after_seconds: 30 },
    });
    const o = await sign();
    expect((await clob.postOrders(auth, [o]))[0]!.error).toMatchObject({ kind: "restart", httpStatus: 425 });
    expect((await clob.postOrders(auth, [o]))[0]!.error).toMatchObject({ kind: "rate_limit", retryAfterMs: 2_000 });
    expect((await clob.postOrders(auth, [o]))[0]!.error).toMatchObject({
      kind: "post_only_mode",
      retryAfterMs: 30_000,
    });
    expect(fake.orders.size).toBe(0);
    // Nothing was accepted, so the same signed order goes through afterwards.
    expect((await clob.postOrders(auth, [o]))[0]!.ok).toBe(true);
  });

  it("`order timed out` is thrown as outcome-unknown", async () => {
    fake.fail("POST /order", { status: 500, body: { error: "order timed out" }, accept: true });
    const o = await sign();
    await expect(clob.postOrders(auth, [o])).rejects.toMatchObject({ kind: "network", reason: "order_timed_out" });
    // The venue did take it: reconciliation by the local hash finds it.
    expect(await clob.order(auth, o.orderHash)).toMatchObject({ id: o.orderHash, status: "live" });
  });

  it("a lost response (connection dropped after accept) throws network; the order is found by hash", async () => {
    fake.fail("POST /order", { accept: true, destroy: true });
    const o = await sign();
    await expect(clob.postOrders(auth, [o])).rejects.toMatchObject({ kind: "network" });
    expect(await clob.order(auth, o.orderHash)).toMatchObject({ id: o.orderHash });
    const unknown = `0x${"cd".repeat(32)}`;
    expect(await clob.order(auth, unknown)).toBeNull();
  });
});

describe("contract: trades and heartbeats", () => {
  it("reads every page of trades", async () => {
    const o = await sign({ makerAmount: 15_600_000n, takerAmount: 30_000_000n });
    await clob.postOrders(auth, [o]);
    for (let i = 0; i < 3; i++) fake.fill(o.orderHash, "10");
    const trades = await clob.trades(auth, { market: CONDITION });
    expect(trades).toHaveLength(3);
    expect(trades[0]).toMatchObject({ takerOrderId: o.orderHash, status: "CONFIRMED" });
    expect((await clob.order(auth, o.orderHash))!.status).toBe("matched");
  });

  it("chains heartbeat ids and recovers the expected id from a 400; the dead-man switch cancels", async () => {
    const [r] = await clob.postOrders(auth, [await sign()]);
    const h1 = await clob.heartbeat(auth, "");
    expect(h1.accepted).toBe(true);
    const h2 = await clob.heartbeat(auth, h1.heartbeatId);
    expect(h2.accepted).toBe(true);
    const stale = await clob.heartbeat(auth, h1.heartbeatId);
    expect(stale).toEqual({ accepted: false, heartbeatId: h2.heartbeatId });
    expect(fake.runDeadManSwitch(10_000)).toEqual([]);
    expect(fake.runDeadManSwitch(-1)).toEqual([r!.orderId]);
    fake.requests.length = 0;
  });
});
