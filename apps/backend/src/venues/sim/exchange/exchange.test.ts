import { ONE, parseDec } from "@astra/shared";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";
import { venueMetrics } from "../../metrics.js";
import { L2Signer } from "../../polymarket/auth.js";
import { ClobClient } from "../../polymarket/clob.js";
import { OrderSigner, type BuildOrderInput } from "../../polymarket/order-signing.js";
import { UserWs, type UserOrderEvent, type UserTradeEvent } from "../../polymarket/user-ws.js";
import { HttpTransport, ServerClock, type RateLimitInfo } from "../../transport.js";
import type { Address, AccountHandle, Hex, VenueMarket } from "../../types.js";
import { sleep, waitFor } from "../../ws/test-server.js";
import { SimAccounts } from "../accounts.js";
import { SimWallets } from "../wallets.js";
import { ManualMarketData } from "./market-data.js";
import { startSimExchange, type SimExchange, type SimExchangeOptions } from "./server.js";

/**
 * Sim exchange through the real `ClobClient`, `OrderSigner`, `L2Signer` and `UserWs`
 * with throwaway keys; market data is driven by hand. Fully offline (loopback only).
 */

const COND = `0x${"cd".repeat(32)}` as Hex;
const UP = "71321045679252212594626385532706912750332728571942532289631379312455583992563";
const DOWN = "52114319501245915516055106046884209969926127482827954674443846427813813222426";
const d = (s: string) => parseDec(s);
const lv = (price: string, size: string) => ({ price: d(price), size: d(size) });

const MARKET: VenueMarket = {
  conditionId: COND,
  question: "Bitcoin Up or Down?",
  slug: "btc-updown-15m-1",
  eventSlug: "btc-updown-15m-1",
  seriesSlug: "btc-up-or-down-15m",
  tokens: [
    { tokenId: UP, outcome: "Up" },
    { tokenId: DOWN, outcome: "Down" },
  ],
  negRisk: false,
  tickSize: "0.01",
  minOrderSize: 5n * ONE,
  acceptingOrders: true,
  closed: false,
  startDate: null,
  endDate: null,
  feesEnabled: true,
  feeSchedule: { rate: 70_000n, exponent: 1, takerOnly: true, rebateRate: 0n },
  secondsDelay: 0,
};

interface Trader {
  handle: AccountHandle;
  auth: L2Signer;
  signer: OrderSigner;
  wallet: Address;
  orders: UserOrderEvent[];
  trades: UserTradeEvent[];
  ws: UserWs;
}

let ex: SimExchange | null = null;
let md: ManualMarketData;
let sim: SimAccounts;
let clob: ClobClient;
let transport: HttpTransport;
let limits: RateLimitInfo[];
const sockets: UserWs[] = [];

async function setup(extra: Partial<SimExchangeOptions> = {}): Promise<SimExchange> {
  const wallets = new SimWallets(1000n * ONE);
  sim = new SimAccounts({ initialCash: 1000n * ONE, wallets });
  md = new ManualMarketData();
  // Books first: the exchange subscribes on the first order and finds them there.
  md.setBook(COND, UP, [lv("0.48", "100"), lv("0.50", "20")], [lv("0.52", "10"), lv("0.55", "30")]);
  md.setBook(COND, DOWN, [lv("0.40", "50")], [lv("0.60", "50")]);
  ex = await startSimExchange({
    wallets,
    marketData: md.factory,
    markets: [structuredClone(MARKET)],
    takerDelay: null,
    mineMs: 100,
    confirmMs: 200,
    ...extra,
  });
  limits = [];
  transport = new HttpTransport({
    origin: ex.clobUrl,
    service: "clob",
    metrics: venueMetrics(),
    onRateLimit: (i) => limits.push(i),
  });
  clob = new ClobClient({ transport, clock: new ServerClock() });
  await clob.syncTime();
  return ex;
}

async function trader(name: string): Promise<Trader> {
  const pk = generatePrivateKey();
  const wallet = privateKeyToAccount(generatePrivateKey()).address;
  const v = await sim.verifyAccount({ walletAddress: wallet, privateKey: pk, relayerApiKey: "rk" }, () => {});
  if (!v.ok) throw new Error(v.error);
  const handle = sim.open(name, { ...v.account, privateKey: pk, relayerApiKey: "rk" }, { approvalsOk: true });
  const t: Trader = {
    handle,
    auth: new L2Signer(v.account.signerAddress, v.account.clobCreds),
    signer: new OrderSigner({ privateKey: pk, wallet }),
    wallet,
    orders: [],
    trades: [],
    ws: null as unknown as UserWs,
  };
  t.ws = new UserWs({
    url: ex!.userWsUrl,
    credentials: v.account.clobCreds,
    markets: [COND],
    onOrder: (e) => t.orders.push(e),
    onTrade: (e) => t.trades.push(e),
  });
  sockets.push(t.ws);
  t.ws.start();
  await waitFor(() => t.ws.state === "open", 2_000, "user ws open");
  await sleep(20); // the auth frame
  return t;
}

/** A limit order of `size` shares at `price`. */
function limit(
  side: "BUY" | "SELL",
  price: string,
  size: string,
  extra: Partial<BuildOrderInput> = {},
): BuildOrderInput {
  const shares = d(size);
  const usd = (shares * d(price)) / ONE;
  return {
    tokenId: UP,
    side,
    makerAmount: side === "BUY" ? usd : shares,
    takerAmount: side === "BUY" ? shares : usd,
    negRisk: false,
    orderType: "GTC",
    timestamp: clob.clock.now(),
    ...extra,
  };
}

/** A market BUY spending `usd` with a worst price `price` (SDK rule: shares rounded down to 5 dp). */
function marketBuy(usd: string, price: string, orderType: "FOK" | "FAK" = "FOK"): BuildOrderInput {
  const amount = d(usd);
  const shares = ((amount * ONE) / d(price) / 10n) * 10n;
  return {
    tokenId: UP,
    side: "BUY",
    makerAmount: amount,
    takerAmount: shares,
    negRisk: false,
    orderType,
    timestamp: clob.clock.now(),
  };
}

const place = async (t: Trader, ...inputs: BuildOrderInput[]) =>
  clob.postOrders(t.auth, await Promise.all(inputs.map((i) => t.signer.sign(i))));
/** On-chain view (`balances()`): unconfirmed trade cash excluded. */
const cash = async (t: Trader) => (await sim.balances(t.handle)).cash;
/** Exchange view: fills move it at once. */
const exCash = (t: Trader) => ex!.wallets.wallet(t.wallet).cash;
const confirmed = (t: Trader, n = 1) =>
  waitFor(() => t.trades.filter((e) => e.status === "CONFIRMED").length >= n, 2_000, "CONFIRMED");

afterEach(async () => {
  await Promise.all(sockets.splice(0).map((s) => s.close()));
  await transport?.close();
  await ex?.close();
  ex = null;
});

describe("sim exchange: placement and cancel", () => {
  it("rests a non-marketable order, reports it over REST and the user channel, and cancels it by id", async () => {
    await setup();
    const a = await trader("a");
    const [r] = await place(a, limit("BUY", "0.50", "10"));
    expect(r).toMatchObject({ ok: true, status: "live" });
    const id = r!.orderId!;
    expect(await clob.order(a.auth, id)).toMatchObject({
      id,
      status: "live",
      price: d("0.50"),
      originalSize: d("10"),
      sizeMatched: 0n,
      orderType: "GTC",
      owner: a.handle.apiKey,
    });
    expect((await clob.openOrders(a.auth, { market: COND })).map((o) => o.id)).toEqual([id]);
    await waitFor(() => a.orders.some((e) => e.type === "PLACEMENT"), 2_000, "PLACEMENT");
    expect((await clob.cancelOrders(a.auth, [id])).canceled).toEqual([id]);
    await waitFor(() => a.orders.some((e) => e.type === "CANCELLATION" && e.id === id), 2_000, "CANCELLATION");
    expect(await clob.openOrders(a.auth)).toEqual([]);
    expect((await clob.cancelOrders(a.auth, [id])).notCanceled[id]).toMatch(/no matching orders/);
    // Balances: the resting BUY reserves nothing on the wallet itself, cash is unchanged.
    expect((await clob.balanceAllowance(a.auth, "COLLATERAL")).balance).toBe(1000n * ONE);
  });

  it("validates like the venue: tick, min size, post-only, FOK / FAK kill, $1 marketable minimum, cents", async () => {
    await setup();
    const a = await trader("a");
    const results = await place(
      a,
      limit("BUY", "0.515", "10"),
      limit("BUY", "0.50", "4.99"),
      limit("BUY", "0.52", "10", { postOnly: true }),
      marketBuy("5", "0.50", "FAK"),
      marketBuy("100", "0.60", "FOK"),
      marketBuy("0.50", "0.60", "FOK"),
      { ...marketBuy("2", "0.60"), makerAmount: 2_001_000n },
    );
    expect(results.map((r) => r.ok)).toEqual([false, false, false, false, false, false, false]);
    expect(results[0]!.error).toMatchObject({ kind: "validation", reason: "tick_size" });
    expect(results[1]!.errorMsg).toMatch(/Size \(4\.99\) lower than the minimum: 5$/);
    expect(results[2]!.error).toMatchObject({ kind: "validation", reason: "post_only_crosses" });
    expect(results[3]!.error?.kind).toBe("fok_killed");
    expect(results[3]!.errorMsg).toMatch(/FAK orders are partially filled or killed/);
    expect(results[4]!.errorMsg).toBe("order couldn't be fully filled. FOK orders are fully filled or killed.");
    expect(results[5]!.errorMsg).toBe("invalid amount for a marketable BUY order ($0.5), min size: 1");
    expect(results[6]!.errorMsg).toMatch(/max accuracy of 2 decimals/);
    expect(await cash(a)).toBe(1000n * ONE);
  });

  it("rejects an order signed for another wallet and an unknown token", async () => {
    await setup();
    const a = await trader("a");
    const b = await trader("b");
    const forged = await b.signer.sign(limit("BUY", "0.50", "10"));
    const [r1] = await clob.postOrders(a.auth, [forged]);
    expect(r1!.ok).toBe(false);
    const [r2] = await place(a, limit("BUY", "0.50", "10", { tokenId: "1234567890123456789012345678901234567890" }));
    expect(r2!.error?.kind).toBe("market_closed");
  });
});

describe("sim exchange: matching", () => {
  it("matches against the book with the taker fee; the trade goes MATCHED → MINED → CONFIRMED", async () => {
    await setup();
    const a = await trader("a");
    const [r] = await place(a, limit("BUY", "0.52", "10"));
    expect(r).toMatchObject({ ok: true, status: "matched", makingAmount: d("5.2"), takingAmount: d("10") });
    // fee = 10 × 0.07 × 0.52 × 0.48 = 0.17472; the on-chain view moves at CONFIRMED
    expect(exCash(a)).toBe(1000n * ONE - d("5.2") - d("0.17472"));
    expect(await cash(a)).toBe(1000n * ONE);
    await confirmed(a);
    expect(await cash(a)).toBe(1000n * ONE - d("5.2") - d("0.17472"));
    expect(a.trades.map((t) => t.status)).toEqual(["MATCHED", "MINED", "CONFIRMED"]);
    const t = a.trades[0]!;
    expect(t).toMatchObject({
      takerOrderId: r!.orderId,
      side: "BUY",
      size: d("10"),
      price: d("0.52"),
      traderSide: "TAKER",
      feeRateBps: 0,
      bucketIndex: 0,
      assetId: UP,
    });
    expect(t.makerOrders).toHaveLength(1);
    expect(t.makerOrders[0]).toMatchObject({ matchedAmount: d("10"), price: d("0.52"), assetId: UP, side: "SELL" });
    expect(t.makerOrders[0]!.owner).toBeTruthy();
    const [rest] = await clob.trades(a.auth, { market: COND });
    expect(rest).toMatchObject({ id: t.id, status: "CONFIRMED", size: d("10"), traderSide: "TAKER" });
    expect(await sim.positions(a.handle)).toMatchObject([{ assetId: UP, size: d("10"), avgPrice: d("0.52") }]);
    expect((await clob.balanceAllowance(a.auth, "CONDITIONAL", UP)).balance).toBe(d("10"));
  });

  it("partially fills, rests the remainder; taken liquidity stays claimed per wallet until the level grows past it", async () => {
    await setup();
    const a = await trader("a");
    const b = await trader("b");
    const [r] = await place(a, limit("BUY", "0.55", "50"));
    // 10 @ 0.52 + 30 @ 0.55 = 21.7; fee at the VWAP 0.5425: 40·0.07·0.5425·0.4575 = 0.6949425 → 0.69494
    expect(r).toMatchObject({ ok: true, status: "live", makingAmount: d("21.7"), takingAmount: d("40") });
    expect(await clob.order(a.auth, r!.orderId!)).toMatchObject({
      status: "live",
      sizeMatched: d("40"),
      originalSize: d("50"),
    });
    expect(exCash(a)).toBe(1000n * ONE - d("21.7") - d("0.69494"));
    // A's own FOK finds nothing: the book still shows 0.52 × 10 and 0.55 × 30, but A claimed both.
    const [k] = await place(a, marketBuy("2.75", "0.55"));
    expect(k!.error?.kind).toBe("fok_killed");
    // Claims are per wallet: B still sees the displayed book (2.75 USD at 0.52).
    const [kb] = await place(b, marketBuy("2.75", "0.55"));
    expect(kb).toMatchObject({ ok: true, status: "matched", makingAmount: d("2.75"), takingAmount: d("5.288462") });
    // An update to the same size keeps A's claim; growth past it frees the difference only.
    md.setLevel(UP, "SELL", d("0.55"), d("30"));
    expect((await place(a, marketBuy("2.75", "0.55")))[0]!.error?.kind).toBe("fok_killed");
    // Growth to 35 frees 5, which the crossing ask fills into A's resting BUY at its own price (a maker, no fee).
    md.setLevel(UP, "SELL", d("0.55"), d("35"));
    expect(await clob.order(a.auth, r!.orderId!)).toMatchObject({ status: "live", sizeMatched: d("45") });
    await waitFor(() => a.trades.some((t) => t.traderSide === "MAKER"), 2_000, "crossing fill");
    expect(a.trades.find((t) => t.traderSide === "MAKER")).toMatchObject({
      size: d("5"),
      price: d("0.55"),
      side: "SELL",
    });
    expect((await place(a, marketBuy("2.75", "0.55")))[0]!.error?.kind).toBe("fok_killed");
  });

  it("walks a market BUY by USD", async () => {
    await setup();
    const a = await trader("a");
    const [r] = await place(a, marketBuy("10", "0.55", "FAK"));
    // 5.2 USD buys 10 @ 0.52, the other 4.8 buys 8.727273 @ 0.55.
    expect(r).toMatchObject({ ok: true, status: "matched", makingAmount: d("10"), takingAmount: d("18.727273") });
  });

  it("takes market orders of either side below the minimum size, which binds resting orders only", async () => {
    await setup();
    const a = await trader("a");
    const [buy] = await place(a, marketBuy("1", "0.52", "FAK"));
    expect(buy).toMatchObject({ ok: true, status: "matched", makingAmount: d("1"), takingAmount: d("1.923077") });
    const sell: BuildOrderInput = {
      tokenId: UP,
      side: "SELL",
      makerAmount: d("1.92"),
      takerAmount: d("0.96"),
      negRisk: false,
      orderType: "FAK",
      timestamp: clob.clock.now(),
    };
    // The bought shares are sellable once the trade is MINED.
    const [early] = await place(a, sell);
    expect(early!.errorMsg).toMatch(/^not enough balance/);
    await waitFor(() => a.trades.some((e) => e.status === "MINED"), 2_000, "MINED");
    const [r] = await place(a, { ...sell, timestamp: clob.clock.now() + 1 });
    expect(r).toMatchObject({ ok: true, status: "matched", makingAmount: d("1.92"), takingAmount: d("0.96") });
    const [rest] = await place(a, limit("BUY", "0.40", "1.92"));
    expect(rest!.errorMsg).toMatch(/Size \(1\.92\) lower than the minimum: 5$/);
  });

  it("matches another wallet's resting order on the complement; the maker sees a MAKER trade without a fee", async () => {
    await setup();
    const a = await trader("a");
    const b = await trader("b");
    const [rest] = await place(a, limit("BUY", "0.50", "10"));
    // Buying DOWN at 0.50 mints against A's UP bid at 0.50 (DOWN's own book asks 0.60).
    const [r] = await place(b, limit("BUY", "0.50", "10", { tokenId: DOWN }));
    expect(r).toMatchObject({ ok: true, status: "matched", takingAmount: d("10") });
    await waitFor(() => a.trades.length > 0 && b.trades.length > 0, 2_000, "trade events");
    expect(a.trades[0]).toMatchObject({ traderSide: "MAKER", takerOrderId: r!.orderId });
    expect(a.trades[0]!.makerOrders[0]).toMatchObject({
      orderId: rest!.orderId,
      assetId: UP,
      price: d("0.50"),
      matchedAmount: d("10"),
      owner: a.handle.apiKey,
    });
    expect(b.trades[0]).toMatchObject({ traderSide: "TAKER", assetId: DOWN });
    await Promise.all([confirmed(a), confirmed(b)]);
    expect(await cash(a)).toBe(1000n * ONE - d("5"));
    expect(await cash(b)).toBe(1000n * ONE - d("5") - d("0.175"));
    await waitFor(
      () => a.orders.some((e) => e.id === rest!.orderId && e.rawStatus === "MATCHED"),
      2_000,
      "maker UPDATE",
    );
  });

  it("rejects a self-cross whole and keeps the resting order live", async () => {
    await setup();
    const a = await trader("a");
    const [rest] = await place(a, limit("BUY", "0.50", "10"));
    const [r] = await place(a, limit("BUY", "0.50", "10", { tokenId: DOWN }));
    expect(r!.ok).toBe(false);
    expect(r!.errorMsg).toMatch(/^order 0x[0-9a-f]{64} crosses the book$/);
    expect(await clob.order(a.auth, rest!.orderId!)).toMatchObject({ status: "live", sizeMatched: 0n });
    expect(await cash(a)).toBe(1000n * ONE);
  });

  it("answers delayed on a taker-delay market, refuses the cancel meanwhile, then matches", async () => {
    await setup({ takerDelay: { kind: "sports", ms: 150 } });
    const a = await trader("a");
    const [r] = await place(a, limit("BUY", "0.52", "10"));
    expect(r).toMatchObject({ ok: true, status: "delayed" });
    const c = await clob.cancelOrders(a.auth, [r!.orderId!]);
    expect(c.notCanceled[r!.orderId!]).toMatch(/matching delay/);
    await waitFor(() => a.trades.length > 0, 2_000, "delayed match");
    expect(await clob.order(a.auth, r!.orderId!)).toMatchObject({ status: "matched", sizeMatched: d("10") });
    // A post-only order does not cross, so it is not delayed.
    const [p] = await place(a, limit("BUY", "0.40", "10", { postOnly: true }));
    expect(p!.status).toBe("live");
  });
});

describe("sim exchange: resting fills from market trades", () => {
  it("fills a resting BUY by queue position: size ahead first, then trades through the price", async () => {
    await setup();
    const a = await trader("a");
    const [r] = await place(a, limit("BUY", "0.50", "10")); // 20 ahead at 0.50
    const id = r!.orderId!;
    md.trade(UP, "BUY", d("0.50"), d("50")); // a BUY taker does not hit bids
    md.trade(UP, "SELL", d("0.50"), d("15")); // 15 of the 20 ahead
    expect(await clob.order(a.auth, id)).toMatchObject({ sizeMatched: 0n });
    md.trade(UP, "SELL", d("0.50"), d("12")); // 5 ahead, 7 to us
    expect(await clob.order(a.auth, id)).toMatchObject({ status: "live", sizeMatched: d("7") });
    md.setLevel(UP, "BUY", d("0.50"), d("40")); // joiners behind us do not push us back
    md.trade(DOWN, "BUY", d("0.51"), d("100")); // UP SELL at 0.49 through the complement
    expect(await clob.order(a.auth, id)).toMatchObject({ status: "matched", sizeMatched: d("10") });
    await confirmed(a, 2);
    expect(await cash(a)).toBe(1000n * ONE - d("5")); // maker: no fee
    expect(a.trades.filter((t) => t.status === "MATCHED").map((t) => [t.traderSide, t.size])).toEqual([
      ["MAKER", d("7")],
      ["MAKER", d("3")],
    ]);
    expect(a.trades[0]!.makerOrders[0]).toMatchObject({ orderId: id, feeRateBps: null });
  });
});

describe("sim exchange: faults, limits, heartbeat, resolution", () => {
  it("answers 429 with Retry-After past the order bucket and sends Poly-RateLimit headers", async () => {
    await setup({
      rateLimits: { order: { rate: 1, burst: 2 }, cancel: { rate: 1, burst: 2 }, read: { rate: 100, burst: 100 } },
    });
    const a = await trader("a");
    const one = await place(a, limit("BUY", "0.40", "10"), limit("BUY", "0.41", "10"));
    expect(one.map((r) => r.ok)).toEqual([true, true]);
    const [r] = await place(a, limit("BUY", "0.42", "10"));
    expect(r!.error).toMatchObject({ kind: "rate_limit" });
    expect(r!.error?.retryAfterMs).toBeGreaterThan(0);
    expect(limits.some((l) => l.remaining === 0)).toBe(true);
  });

  it("fails trades (reversing the wallet) and HTTP requests at the configured rates", async () => {
    await setup({ failRate: 1, httpFailRate: 0 });
    const a = await trader("a");
    await place(a, limit("BUY", "0.52", "10"));
    await waitFor(() => a.trades.some((t) => t.status === "FAILED"), 2_000, "FAILED");
    expect(a.trades.map((t) => t.status)).toEqual(["MATCHED", "RETRYING", "FAILED"]);
    expect(await cash(a)).toBe(1000n * ONE);
    expect(await sim.positions(a.handle)).toEqual([]);
    await ex!.close();

    await setup({ httpFailRate: 1, random: () => 0.1, hangMs: 100 }); // 503 before processing
    const b = await trader("b");
    await expect(place(b, limit("BUY", "0.40", "10"))).rejects.toMatchObject({ kind: "network" });
    expect(ex!.core.orders.size).toBe(0);
  });

  it("chains heartbeats and cancels the key's orders when they stop", async () => {
    await setup({ heartbeatWindowMs: 300 });
    const a = await trader("a");
    const first = await clob.heartbeat(a.auth, "");
    expect(first.accepted).toBe(true);
    const wrong = await clob.heartbeat(a.auth, "nope");
    expect(wrong).toMatchObject({ accepted: false, heartbeatId: first.heartbeatId });
    const [r] = await place(a, limit("BUY", "0.40", "10"));
    await waitFor(() => a.orders.some((e) => e.type === "CANCELLATION"), 3_000, "dead-man cancel");
    expect(await clob.order(a.auth, r!.orderId!)).toMatchObject({ status: "cancelled" });
  });

  it("resolves from market data, cancels open orders and redeems $1 per winning share", async () => {
    await setup();
    const a = await trader("a");
    await place(a, limit("BUY", "0.52", "10"));
    await confirmed(a);
    const [open] = await place(a, limit("BUY", "0.40", "10"));
    md.resolve(COND, [UP, DOWN], UP, "Up");
    expect(await clob.order(a.auth, open!.orderId!)).toMatchObject({ rawStatus: "CANCELED_MARKET_RESOLVED" });
    expect(await sim.positions(a.handle)).toMatchObject([{ assetId: UP, redeemable: true, curPrice: ONE }]);
    const [late] = await place(a, limit("BUY", "0.40", "10"));
    expect(late!.error?.kind).toBe("market_closed");
    const before = await cash(a);
    const path = "/sim/redeem";
    const body = JSON.stringify({ conditionId: COND });
    const res = await fetch(`${ex!.clobUrl}${path}`, {
      method: "POST",
      body,
      headers: a.auth.headers(Math.floor(Date.now() / 1000), "POST", path, body),
    });
    expect(await res.json()).toEqual({ payout: "10" });
    expect(await cash(a)).toBe(before + 10n * ONE);
    expect(await sim.positions(a.handle)).toEqual([]);
  });

  it("bench mode: fixed latency, every order accepted live without matching", async () => {
    await setup({ bench: { latencyMs: 60 } });
    const a = await trader("a");
    const t0 = Date.now();
    const [r] = await place(a, limit("BUY", "0.99", "10"));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
    expect(r).toMatchObject({ ok: true, status: "live" });
    expect(await cash(a)).toBe(1000n * ONE);
    expect((await clob.cancelOrders(a.auth, [r!.orderId!])).canceled).toEqual([r!.orderId]);
  });

  it("bench mode: fillEvery fills every n-th order in full after the delay", async () => {
    await setup({ bench: { latencyMs: 0, fillEvery: 2, fillDelayMs: 20 } });
    const a = await trader("a");
    const [r1] = await place(a, limit("BUY", "0.40", "10"));
    const [r2] = await place(a, limit("BUY", "0.40", "10"));
    await waitFor(() => a.trades.some((t) => t.status === "MATCHED"), 2_000, "bench fill");
    const filled = [r1!, r2!].map((r) => r.orderId!);
    const orders = await Promise.all(filled.map((id) => clob.order(a.auth, id)));
    expect(orders.map((o) => o!.sizeMatched)).toEqual(expect.arrayContaining([0n, d("10")]));
    expect(a.trades.filter((t) => t.status === "MATCHED")).toHaveLength(1);
  });
});
