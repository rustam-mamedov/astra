import { afterEach, describe, expect, it } from "vitest";
import { Scheduler } from "../core/clock.js";
import { PaperLane } from "../core/paper-lane.js";
import type { MarketRuntime } from "../model.js";
import type {
  AccountRateLimiter,
  CancelOutcome,
  ExecutionPool,
  PersistRecord,
  RateRequest,
  SubmitCallbacks,
  SubmitIntent,
} from "../ports.js";
import {
  M,
  NOW,
  RISK,
  account,
  bot,
  env,
  limitBuy,
  limitSell,
  market,
  marketBuy,
  order,
  position,
} from "../risk/__fixtures__/state.js";
import { compileRiskLimits } from "../risk/gate.js";
import type { FillEvent, OrderUpdate, StrategyContext, StrategyDefinition } from "../strategy-sdk/types.js";
import type { UserTradeEvent } from "../../venues/polymarket/user-ws.js";
import type { SubmitResult, VenueOrder } from "../../venues/types.js";
import { classifyVenueError, VenueError } from "../../venues/errors.js";
import {
  DEFAULT_ROUTER_CONFIG,
  OrderRouter,
  CONFIRM_DELAYS_MS,
  FINAL_CHECK_RETRIES,
  POLL_DELAYS_MS,
  REASON_SELF_TRADE,
  type RouterHost,
} from "./orders.js";
import { rttOpOf } from "./order-record.js";
import type { UiPublisher } from "./publisher.js";
import { BotRuntime, type RuntimeHost } from "./runtime.js";

const HASH = "0xAA00000000000000000000000000000000000000000000000000000000000001";
const H = HASH.toLowerCase();
const KEY = "api-key";
const WALLET = "0xwallet";
const T = { tSignedNs: 1n, tSentNs: 2n, tRespNs: 3n };

class FakePool {
  submits: { intents: SubmitIntent[]; cb: SubmitCallbacks }[] = [];
  cancels: { ids: string[]; cb: (o: CancelOutcome) => void }[] = [];
  resends: { id: string; cb: SubmitCallbacks }[] = [];
  lost: ((ids: string[]) => void) | null = null;
  setAccount() {}
  removeAccount() {}
  submit(intents: readonly SubmitIntent[], cb: SubmitCallbacks) {
    this.submits.push({ intents: [...intents], cb });
  }
  cancel(_a: string, _b: string, ids: readonly string[], cb: (o: CancelOutcome) => void) {
    this.cancels.push({ ids: [...ids], cb });
  }
  resend(_a: string, _b: string, id: string, cb: SubmitCallbacks) {
    this.resends.push({ id, cb });
  }
  prepare() {}
  submitPrepared() {
    return false;
  }
  onWorkerLost(cb: (ids: string[]) => void) {
    this.lost = cb;
  }
  inFlight() {
    return 0;
  }
  async close() {}
}

class FakeLimiter implements AccountRateLimiter {
  hold = false;
  held: RateRequest[] = [];
  observed: string[] = [];
  request(r: RateRequest) {
    if (this.hold) this.held.push(r);
    else r.run();
  }
  tryAcquire() {
    return true;
  }
  observe(bucket: string) {
    this.observed.push(bucket);
  }
  retryAfter() {}
  removeBot() {}
  queued() {
    return this.held.length;
  }
  stop() {}
}

interface Logged {
  level: string;
  category: string;
  message: string;
}

interface StrategyHooks {
  onOrderUpdate?: (ctx: StrategyContext<unknown>, ev: OrderUpdate) => void;
  onTimer?: (ctx: StrategyContext<unknown>, id: string) => void;
}

function setup(opts: { market?: MarketRuntime; host?: Partial<RouterHost>; strategy?: StrategyHooks } = {}) {
  const clock = { t: NOW, ns: 1_000_000_000n };
  const scheduler = new Scheduler({ now: () => clock.t, mono: () => clock.ns });
  const pool = new FakePool();
  const limiter = new FakeLimiter();
  const records: PersistRecord[] = [];
  const logs: Logged[] = [];
  /** The strategy's own `ctx.log` lines (the runtime host). */
  const slogs: Logged[] = [];
  const venueOrders = new Map<string, VenueOrder | null>();
  const events: (OrderUpdate | (FillEvent & { kind: "fill" }))[] = [];
  const e = env(opts.market ? { market: opts.market } : {});
  const state = bot();
  e.bot = state;
  let ids = 0;
  const errors: string[] = [];
  const notices: string[] = [];
  const counted: string[] = [];
  const waits: number[] = [];
  const warned: string[] = [];
  const uiCalls: string[] = [];
  const ui = new Proxy(
    {},
    { get: (_t, k) => (botId: string) => void uiCalls.push(`${String(k)}:${botId}`) },
  ) as UiPublisher;

  // eslint-disable-next-line prefer-const
  let router: OrderRouter;
  const rtHost: RuntimeHost = {
    scheduler,
    now: () => clock.t,
    mono: () => clock.ns,
    book: () => undefined,
    feed: () => undefined,
    place: (rt, intent) => router.place(rt, intent),
    cancel: (rt, id) => router.cancel(rt, id),
    cancelAll: (rt, tokenId) => router.cancelAll(rt, tokenId),
    prepare: (rt, intent) => router.prepare(rt, intent),
    submit: (rt, h) => router.submit(rt, h),
    log: (_b, level, category, message) => void slogs.push({ level, category, message }),
    fail: (rt, message) => {
      rt.state.halted = true;
      errors.push(message);
    },
    slow: () => {},
    afterCallback: (rt) => router.flush(rt),
  };
  const rt = new BotRuntime(state, rtHost);
  const host: RouterHost = {
    scheduler,
    persist: {
      enqueue: (r) => void records.push(r),
      waitGroup: async () => "committed",
      criticalBacklog: () => 0,
      flush: async () => {},
      close: async () => {},
    },
    ui,
    pool: pool as unknown as ExecutionPool,
    venue: { order: async (_a, id) => venueOrders.get(id) ?? null },
    config: DEFAULT_ROUTER_CONFIG,
    now: () => clock.t,
    mono: () => clock.ns,
    newId: () => `id${++ids}`,
    limiter: () => limiter,
    market: (t) => e.markets.get(t),
    gateEnv: () => e,
    runtime: () => rt,
    accountApiKey: () => KEY,
    accountWallet: () => WALLET,
    warn: (_a, message) => void warned.push(message),
    log: (_b, level, category, message) => void logs.push({ level, category, message }),
    afterFill: () => {},
    botError: (_rt, msg) => void errors.push(msg),
    notify: (n) => void notices.push(n.title),
    metrics: {
      order: (st) => void counted.push(st),
      rateLimitWait: (ms) => void waits.push(ms),
      invariantViolation: (k) => void counted.push(`invariant:${k}`),
    },
    ...opts.host,
  };
  router = new OrderRouter(host);
  const def = {
    manifest: {} as never,
    create: (ctx: StrategyContext<unknown>) => ({
      onOrderUpdate: (ev: OrderUpdate) => {
        events.push(ev);
        opts.strategy?.onOrderUpdate?.(ctx, ev);
      },
      onFill: (ev: FillEvent) => void events.push({ ...ev, kind: "fill" }),
      onTimer: (id: string) => opts.strategy?.onTimer?.(ctx, id),
    }),
  } as unknown as StrategyDefinition;
  rt.start(def, {});

  const advance = async (ms: number) => {
    clock.t += ms;
    clock.ns += BigInt(ms) * 1_000_000n;
    scheduler.runDue();
    await Promise.resolve();
    await Promise.resolve();
  };
  /** Places + flushes like a callback would. */
  const place = (intent = limitBuy()) => {
    const id = router.place(rt, intent);
    router.flush(rt);
    return id;
  };
  const sign = (i = 0, hash = HASH) => {
    const s = pool.submits[i]!;
    for (const it of s.intents) {
      s.cb.onSigned({
        clientOrderId: it.clientOrderId,
        orderHash: hash as never,
        salt: 7,
        signedTs: NOW,
        makerAmount: 0n,
        takerAmount: 0n,
      });
    }
  };
  const result = (id: string, r: Partial<SubmitResult>, i = 0) =>
    pool.submits[i]!.cb.onResult(
      [
        {
          clientOrderId: id,
          ok: true,
          result: {
            ok: true,
            orderId: HASH as never,
            status: "live",
            makingAmount: null,
            takingAmount: null,
            tradeIds: [],
            transactionHashes: [],
            errorMsg: "",
            error: null,
            ...r,
          },
        },
      ],
      T,
      null,
    );
  const kinds = (k: PersistRecord["kind"]) => records.filter((r) => r.kind === k);
  return {
    clock,
    scheduler,
    pool,
    limiter,
    records,
    logs,
    slogs,
    venueOrders,
    events,
    e,
    state,
    rt,
    router,
    errors,
    notices,
    counted,
    waits,
    warned,
    uiCalls,
    advance,
    place,
    sign,
    result,
    kinds,
  };
}

function trade(
  over: Partial<UserTradeEvent> & { maker?: Partial<UserTradeEvent["makerOrders"][number]>[] } = {},
): UserTradeEvent {
  const { maker, ...rest } = over;
  return {
    id: "tr1",
    takerOrderId: HASH as never,
    market: "0xm" as never,
    assetId: "t-up",
    side: "BUY",
    size: 10n * M,
    price: 500_000n,
    priceRaw: "0.5",
    feeRateBps: 0,
    status: "MATCHED",
    rawStatus: "MATCHED",
    matchTime: NOW,
    lastUpdate: NOW,
    outcome: "Up",
    owner: KEY,
    makerAddress: null,
    traderSide: "TAKER",
    transactionHash: null,
    bucketIndex: 0,
    timestamp: NOW,
    ...rest,
    makerOrders: (maker ?? [{}]).map((m) => ({
      orderId: "0xother" as never,
      owner: "someone",
      makerAddress: null,
      assetId: "t-up",
      matchedAmount: 10n * M,
      price: 500_000n,
      priceRaw: "0.5",
      side: "SELL",
      outcome: "Up",
      outcomeIndex: 0,
      feeRateBps: 0,
      ...m,
    })),
  };
}

/** The venue accepted the cancel of `ids`; it does not say how much of them had matched. */
const accepted = (...ids: string[]): CancelOutcome =>
  ({ ok: true, result: { canceled: ids, notCanceled: {} }, error: null, rateLimit: null, timings: T }) as CancelOutcome;

/** The user channel's CANCELLATION event: the final word on an order, with the size matched before the cancel. */
const cancellation = (sizeMatched: bigint) =>
  ({ id: HASH, type: "CANCELLATION", status: "cancelled", rawStatus: "CANCELED", sizeMatched }) as never;

let current: ReturnType<typeof setup> | null = null;
afterEach(() => {
  current?.scheduler.stop();
  current = null;
});
const init = (opts?: Parameters<typeof setup>[0]) => (current = setup(opts));

describe("OrderRouter — placing", () => {
  it("reserves, persists and sends a passing intent; the ack emits accepted + Placed", () => {
    const s = init();
    const id = s.place();
    const o = s.state.orders.get(id)!;
    expect(o).toMatchObject({ status: "pending_submit", clientSeq: 1, price: 500_000n, size: 10n * M });
    expect(s.state.reservedCash).toBe(5n * M);
    expect(s.pool.submits[0]!.intents[0]).toMatchObject({
      clientOrderId: id,
      kind: "limit",
      priceMicros: 500_000n,
      sizeMicros: 10n * M,
    });
    expect(s.kinds("order").at(-1)!).toMatchObject({ row: { id, status: "pending_submit" } });

    s.sign();
    expect(o.exchangeOrderId).toBe(H);
    s.result(id, { status: "live" });
    expect(o.status).toBe("open");
    expect(o.ackedAt).toBe(NOW);
    expect(s.events).toEqual([expect.objectContaining({ clientOrderId: id, status: "accepted", remaining: 10n * M })]);
    expect(s.logs.at(-1)).toEqual({
      level: "INFO",
      category: "ORDER",
      message: "Placed LIMIT BUY 10 shares Up @ 50¢ (order 0xaa…01)",
    });
  });

  it("republishes the bot metrics when an order changes its reserve and open-order count", () => {
    const s = init();
    s.place();
    // `reserved` / `openOrders` are metrics: the live snapshot must not keep the pre-order values.
    expect(s.uiCalls).toContain(`metrics:${s.state.id}`);
  });

  it("rejects at the gate: rejected row, RISK warning, deferred onOrderUpdate, nothing reserved", () => {
    const s = init();
    s.e.bot.status = "paused";
    const id = s.place();
    expect(s.pool.submits).toHaveLength(0);
    expect(s.state.orders.has(id)).toBe(false);
    expect(s.state.reservedCash).toBe(0n);
    expect(s.kinds("order").at(-1)).toMatchObject({
      row: { id, status: "rejected", rejectReason: "Bot is not running" },
    });
    expect(s.logs).toContainEqual({ level: "WARN", category: "RISK", message: "Order rejected: bot is not running" });
    expect(s.events).toEqual([
      expect.objectContaining({ clientOrderId: id, status: "rejected", reason: "Bot is not running" }),
    ]);
  });

  it("batches ≤ 15 per request and puts closing SELLs in the priority lane", () => {
    const s = init();
    s.limiter.hold = true;
    s.state.acct.cash = 10_000n * M;
    s.e.limits = { ...s.e.limits, maxOpenPositions: 100, exposureValue: 10_000n * M };
    for (let i = 0; i < 17; i++) s.router.place(s.rt, limitBuy({ size: (5n * M) as never }));
    s.state.positions.set("t-down", position({ tokenId: "t-down", outcome: "Down" }));
    s.router.place(s.rt, limitSell({ tokenId: "t-down" }), "close_position");
    s.router.flush(s.rt);
    expect(s.limiter.held.map((r) => [r.lane, r.cost])).toEqual([
      ["priority", 1],
      ["normal", 15],
      ["normal", 2],
    ]);
  });

  it("expires a request that waited too long: rejected `Rate limited`, reserve released", () => {
    const s = init();
    s.limiter.hold = true;
    const id = s.place();
    s.limiter.held[0]!.expire();
    expect(s.state.orders.has(id)).toBe(false);
    expect(s.state.reservedCash).toBe(0n);
    expect(s.events.at(-1)).toMatchObject({ status: "rejected", reason: "Rate limited" });
  });

  it("drops intents of a bot halted before the flush", () => {
    const s = init();
    const id = s.router.place(s.rt, limitBuy());
    s.state.halted = true;
    s.router.flush(s.rt);
    expect(s.pool.submits).toHaveLength(0);
    expect(s.router.order(id)?.status).toBe("rejected");
  });

  it("an exchange rejection is final with the venue text; FOK kill is a cancel", () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.pool.submits[0]!.cb.onResult(
      [
        {
          clientOrderId: id,
          ok: false,
          error: new VenueError("balance", "not enough balance / allowance", 400),
          lost: false,
        },
      ],
      T,
      null,
    );
    expect(s.router.order(id)?.status).toBe("rejected");
    expect(s.logs.at(-1)).toMatchObject({
      level: "WARN",
      category: "ORDER",
      message: "Order rejected by exchange: not enough balance / allowance",
    });

    const id2 = s.place(marketBuy());
    s.pool.submits[1]!.cb.onResult(
      [
        {
          clientOrderId: id2,
          ok: false,
          error: new VenueError("fok_killed", "order couldn't be fully filled", 400),
          lost: false,
        },
      ],
      T,
      null,
    );
    expect(s.router.order(id2)?.status).toBe("cancelled");
    expect(s.events.at(-1)).toMatchObject({ clientOrderId: id2, status: "cancelled", reason: "not filled" });
    expect(s.state.reservedCash).toBe(0n);
  });

  it("names a cross against another bot's resting order of the account a self-trade", () => {
    const s = init();
    const id = s.place();
    s.sign();
    const err = classifyVenueError({ status: 400, message: `order ${HASH} crosses the book` });
    s.pool.submits[0]!.cb.onResult([{ clientOrderId: id, ok: false, error: err, lost: false }], T, null);
    expect(s.router.order(id)).toMatchObject({ status: "rejected", rejectReason: REASON_SELF_TRADE });
    expect(s.logs.at(-1)).toMatchObject({
      level: "WARN",
      category: "ORDER",
      message: `Order rejected by exchange: ${REASON_SELF_TRADE}`,
    });
    expect(s.state.reservedCash).toBe(0n);
  });
});

describe("OrderRouter — fills", () => {
  it("books a matched taker BUY: onFill before the final filled, reserve released, order leaves the bot", () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "matched", takingAmount: 10n * M, makingAmount: 5n * M });
    const o = s.router.order(id)!;
    expect(o.status).toBe("filled");
    // Matched but not booked: the reserve stays, no final update yet.
    expect(s.state.reservedCash).toBe(5n * M);
    expect(s.events.map((e) => ("kind" in e ? "fill" : e.status))).toEqual(["accepted"]);

    s.router.onTrade("a1", trade());
    const pos = s.state.positions.get("t-up")!;
    expect(pos).toMatchObject({ shares: 10n * M, costBasis: 5n * M });
    expect(s.state.acct.cash).toBe(95n * M);
    expect(s.state.reservedCash).toBe(0n);
    expect(s.state.orders.has(id)).toBe(false);
    expect(s.events.map((e) => ("kind" in e ? "fill" : e.status))).toEqual(["accepted", "fill", "filled"]);
    expect(s.kinds("trade").at(-1)).toMatchObject({
      row: {
        exchangeTradeId: "tr1",
        exchangeOrderId: H,
        liquidityRole: "taker",
        sharesMicros: 10n * M,
        amountMicros: 5n * M,
        settlementStatus: "matched",
      },
    });
    expect(s.logs.at(-1)).toMatchObject({ category: "TRADE", message: "Filled 10 shares Up @ 50¢, fee $0.00" });

    // The same trade again is not booked twice; MINED only moves the settlement status.
    s.router.onTrade("a1", trade());
    s.router.onTrade("a1", trade({ status: "MINED", transactionHash: "0xtx" as never }));
    expect(s.state.acct.cash).toBe(95n * M);
    expect(s.kinds("trade")).toHaveLength(2);
    expect(s.kinds("trade").at(-1)).toMatchObject({ row: { settlementStatus: "mined", txHash: "0xtx" } });
  });

  it("books a partial maker fill with its own leg only", () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    s.router.onTrade(
      "a1",
      trade({
        takerOrderId: "0xtaker" as never,
        owner: "other",
        traderSide: "MAKER",
        maker: [
          { orderId: HASH as never, owner: KEY, matchedAmount: 4n * M, priceRaw: "0.5" },
          { orderId: "0xz" as never, matchedAmount: 1n * M },
        ],
      }),
    );
    const o = s.router.order(id)!;
    expect(o).toMatchObject({ status: "partially_filled", filled: 4n * M });
    expect(s.state.positions.get("t-up")!.shares).toBe(4n * M);
    expect(s.state.reservedCash).toBe(3n * M);
    expect(s.events.at(-1)).toMatchObject({ status: "partially_filled", filled: 4n * M, remaining: 6n * M });
  });

  it("a trade ahead of the HTTP answer acks the order first: accepted and Placed before the fill", () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.router.onTrade("a1", trade());
    expect(s.events.map((e) => ("kind" in e ? "fill" : e.status))).toEqual(["accepted", "fill", "filled"]);
    expect(s.logs.map((l) => l.category)).toEqual(["ORDER", "TRADE"]);
    expect(s.logs[0]!.message).toMatch(/^Placed /);
    s.result(id, { status: "matched", takingAmount: 10n * M, makingAmount: 5n * M });
    expect(s.logs.filter((l) => l.message.startsWith("Placed"))).toHaveLength(1);
    expect(s.events.map((e) => ("kind" in e ? "fill" : e.status))).toEqual(["accepted", "fill", "filled"]);
  });

  it("a trade ahead of the HTTP answer of a MARKET FAK: accepted, fill, filled — no partially_filled", () => {
    const s = init();
    const id = s.place(marketBuy());
    s.sign();
    s.router.onTrade("a1", trade());
    const kinds = () => s.events.map((e) => ("kind" in e ? "fill" : e.status));
    expect(kinds()).toEqual(["accepted", "fill"]);
    expect(s.router.order(id)!.status).toBe("pending_submit");
    s.result(id, { status: "matched", takingAmount: 10n * M, makingAmount: 5n * M });
    expect(kinds()).toEqual(["accepted", "fill", "filled"]);
    expect(s.state.reservedCash).toBe(0n);
  });

  it("holds a trade of our key until its order is signed", () => {
    const s = init();
    const id = s.place();
    s.router.onTrade("a1", trade());
    expect(s.state.positions.size).toBe(0);
    s.sign();
    expect(s.state.positions.get("t-up")!.shares).toBe(10n * M);
    expect(s.router.order(id)!.filled).toBe(10n * M);
  });

  it.each(["MINED", "FAILED"] as const)(
    "a trade that settles as %s after a long delay is still the booked one",
    async (status) => {
      const s = init();
      const id = s.place(limitBuy({ size: (20n * M) as never }));
      s.sign();
      s.result(id, { status: "live" });
      s.router.onTrade("a1", trade());
      await s.advance(3_600_000);
      s.router.onTrade("a1", trade({ status }));
      expect(s.router.order(id)!.filled).toBe(10n * M);
      expect(s.state.positions.get("t-up")?.shares ?? 0n).toBe(status === "FAILED" ? 0n : 10n * M);
      expect(s.kinds("trade").at(-1)).toMatchObject({ row: { settlementStatus: status.toLowerCase() } });
    },
  );

  it("reverses a FAILED fill exactly", () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "matched", takingAmount: 10n * M });
    s.router.onTrade("a1", trade());
    s.router.onTrade("a1", trade({ status: "FAILED" }));
    expect(s.state.acct.cash).toBe(100n * M);
    expect(s.state.acct.tradesCount).toBe(0);
    expect(s.state.positions.size).toBe(0);
    expect(s.kinds("trade").at(-1)).toMatchObject({ row: { settlementStatus: "failed" } });
    expect(s.logs.at(-1)).toMatchObject({ level: "ERROR", category: "TRADE" });
  });

  it("tells the operator when a fill fails after its market was resolved: the payout is booked already", () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "matched", takingAmount: 10n * M });
    s.router.onTrade("a1", trade());
    const pos = s.state.positions.get("t-up")!;
    pos.status = "resolved";
    const { cash } = s.state.acct;
    s.router.onTrade("a1", trade({ status: "FAILED" }));
    expect(s.state.acct.cash).toBe(cash);
    expect(s.kinds("trade").at(-1)).toMatchObject({ row: { settlementStatus: "failed" } });
    expect(s.logs.at(-1)!.message).toContain("Cannot reverse failed trade");
    expect(s.notices).toEqual([`${s.state.name}: a failed trade is still in the books`]);
  });

  it("closes a position with a SELL fill and reports realized PnL", () => {
    const s = init();
    s.state.positions.set("t-up", position({ shares: 10n * M, costBasis: 4n * M }));
    const id = s.place(limitSell({ price: 600_000n as never }));
    s.sign();
    s.result(id, { status: "matched", makingAmount: 10n * M });
    s.router.onTrade("a1", trade({ side: "SELL", maker: [{ side: "BUY", priceRaw: "0.6" }] }));
    expect(s.state.positions.size).toBe(0);
    expect(s.state.acct).toMatchObject({ cash: 106n * M, realizedPnl: 2n * M, closedPositionsCount: 1, winsCount: 1 });
    expect(s.logs.at(-1)!.message).toBe("Sold 10 shares Up @ 60¢, fee $0.00 (realized +$2.00)");
  });
});

describe("OrderRouter — paper venue", () => {
  it("classifies a post by what the venue did and the market's taker delay", () => {
    const limit = { type: "LIMIT" as const };
    const mkt = { type: "MARKET" as const };
    expect(rttOpOf(limit, "live", { takerDelayMode: "sync" })).toBe("post_resting");
    expect(rttOpOf(limit, "matched", { takerDelayMode: null })).toBe("post_marketable");
    expect(rttOpOf(limit, "matched", { takerDelayMode: "sync" })).toBe("post_marketable_itode");
    expect(rttOpOf(limit, "matched", { takerDelayMode: "async" })).toBe("post_marketable_sports");
    expect(rttOpOf(limit, "delayed", undefined)).toBe("post_marketable_sports");
    expect(rttOpOf(mkt, "unmatched", undefined)).toBe("post_marketable");
    expect(rttOpOf(limit, "unmatched", undefined)).toBe("post_resting");
    expect(rttOpOf(limit, null, undefined)).toBe("post_resting");
  });

  it("observes one venue RTT per request; the live exchange RTT only for a live account", () => {
    const rtts: string[] = [];
    const exchange: bigint[] = [];
    const latency = {
      record: () => {},
      strategyCallback: () => {},
      exchangeRtt: (_e: string, ns: bigint) => void exchange.push(ns),
    };
    let kind: "live" | "paper" = "paper";
    const s = init({
      host: {
        latency,
        accountKind: () => kind,
        venueRtt: (accountId, op, ns) => void rtts.push(`${accountId}:${op}:${ns}`),
      },
    });
    const id = s.place();
    s.sign();
    s.result(id, { status: "matched", takingAmount: 10n * M });
    expect(rtts).toEqual(["a1:post_marketable:1"]);
    expect(exchange).toEqual([]);
    kind = "live";
    const id2 = s.place();
    s.result(id2, { status: "live" }, 1);
    expect(rtts).toEqual(["a1:post_marketable:1", "a1:post_resting:1"]);
    expect(exchange).toEqual([1n]);
  });

  it("while the venue restarts a cancel waits; after the recovery it goes out unless the order is final", () => {
    let suspended = true;
    const rtts: string[] = [];
    const s = init({ host: { suspended: () => suspended, venueRtt: (_a, op) => void rtts.push(op) } });
    suspended = false;
    const a = s.place();
    const b = s.place();
    s.sign(0, HASH);
    s.sign(1, HASH.replace(/1$/, "2"));
    s.result(a, { status: "live" }, 0);
    s.result(b, { status: "live", orderId: HASH.replace(/1$/, "2") as never }, 1);
    expect(s.router.inFlight("a1")).toBe(0);
    suspended = true;
    s.router.cancel(s.rt, a);
    s.router.cancel(s.rt, b);
    expect(s.router.order(a)!.status).toBe("pending_cancel");
    expect(s.pool.cancels).toHaveLength(0);
    // The recovery run finalized `b` (the venue cancelled it); only `a` is sent again.
    s.router.reconcile(b, null);
    suspended = false;
    s.router.resumed("a1");
    expect(s.pool.cancels).toHaveLength(1);
    expect(s.pool.cancels[0]!.ids).toEqual([H]);
    s.pool.cancels[0]!.cb(accepted(HASH));
    s.router.onOrder("a1", cancellation(0n));
    expect(s.router.order(a)!.status).toBe("cancelled");
    expect(rtts).toContain("cancel");
  });

  it("counts the orders handed to the venue and not answered (drained before the recovery run)", () => {
    const s = init();
    const id = s.place();
    expect(s.router.inFlight("a1")).toBe(1);
    s.sign();
    s.result(id, { status: "live" });
    expect(s.router.inFlight("a1")).toBe(0);
  });
});

describe("OrderRouter — paper lane", () => {
  /** One lane slice (the lanes here have a frozen clock: a slice drains the whole queue, however slow the runner). */
  const tick = () => new Promise<void>((r) => setImmediate(r));
  const withLane = (kind: "live" | "paper") => {
    const lane = new PaperLane({
      mono: () => 0n,
      onError: (err) => {
        throw err;
      },
    });
    return { lane, s: init({ host: { paperLane: lane, accountKind: () => kind } }) };
  };

  it("a paper account's execution and cancel callbacks run after the pending I/O, in order", async () => {
    const { lane, s } = withLane("paper");
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    expect(s.router.order(id)!.status).toBe("pending_submit");
    expect(lane.size).toBe(2);
    await tick();
    expect(s.router.order(id)!.status).toBe("open");
    expect(s.router.order(id)!.exchangeOrderId).toBe(H);
    s.router.cancel(s.rt, id);
    s.pool.cancels[0]!.cb({
      ok: true,
      result: { canceled: [], notCanceled: { [HASH]: "not now" } },
      error: null,
      rateLimit: null,
      timings: T,
    });
    expect(s.router.order(id)!.status).toBe("pending_cancel");
    await tick();
    expect(s.router.order(id)!.status).toBe("open");
  });

  it("a lost paper worker's order goes unknown after its signature queued before the loss", async () => {
    const { s } = withLane("paper");
    const id = s.place();
    s.sign();
    s.pool.lost!([id]);
    expect(s.router.order(id)!.status).toBe("pending_submit");
    await tick();
    const o = s.router.order(id)!;
    expect(o.status).toBe("unknown");
    // Signed first: the unknown procedure re-sends the signed order.
    expect(o.exchangeOrderId).toBe(H);
    expect(s.pool.resends.map((r) => r.id)).toEqual([id]);
  });

  it("a live account's callbacks run at once", () => {
    const { lane, s } = withLane("live");
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    expect(s.router.order(id)!.status).toBe("open");
    expect(lane.size).toBe(0);
  });
});

describe("OrderRouter — trading schedule", () => {
  /** Blocks Mondays 14:00–15:00 UTC: `NOW` (Mon 14:13 UTC) is inside. */
  const block = (s: ReturnType<typeof setup>) => {
    s.e.limits = compileRiskLimits({
      ...RISK,
      schedule: { mode: "block", timezone: "UTC", windows: [{ days: [1], start: "14:00", end: "15:00" }] },
    });
  };

  it("an off-hours BUY is a quiet reject: no row, no RISK log, the strategy is told, counted apart", () => {
    const s = init();
    block(s);
    const id = s.place();
    expect(id).toMatch(/^id\d+$/);
    expect(s.pool.submits).toHaveLength(0);
    expect(s.state.orders.size).toBe(0);
    expect(s.state.reservedCash).toBe(0n);
    expect(s.kinds("order")).toHaveLength(0);
    expect(s.logs).toEqual([]);
    expect(s.counted).toEqual(["rejected_schedule"]);
    expect(s.rt.scheduleBlocked).toBe(1);
    expect(s.events).toEqual([
      expect.objectContaining({
        clientOrderId: id,
        status: "rejected",
        reason: "Outside trading schedule",
        remaining: 10n * M,
      }),
    ]);
  });

  it("an invalid schedule rejects loudly (row + RISK warning)", () => {
    const s = init();
    s.e.limits = compileRiskLimits({
      ...RISK,
      schedule: { mode: "block", timezone: "Nowhere/City", windows: [] } as never,
    });
    const id = s.place();
    expect(s.kinds("order").at(-1)).toMatchObject({
      row: { id, status: "rejected", rejectReason: "Trading schedule invalid" },
    });
    expect(s.logs).toContainEqual({
      level: "WARN",
      category: "RISK",
      message: "Order rejected: trading schedule invalid",
    });
    expect(s.counted).toEqual(["rejected"]);
  });

  it("demotes the strategy's INFO / WARN to DEBUG after a quiet reject, in that callback and the rejection delivery only", () => {
    const s = init({
      strategy: {
        onTimer: (ctx, id) => {
          ctx.log("INFO", "STRATEGY", `${id}: before`);
          if (id === "entry") ctx.place(limitBuy());
          ctx.log("INFO", "STRATEGY", `${id}: after`);
          ctx.log("ERROR", "STRATEGY", `${id}: error`);
        },
        onOrderUpdate: (ctx, ev) => ctx.log("WARN", "STRATEGY", `rejected: ${ev.reason}`),
      },
    });
    block(s);
    s.rt.deliver("onTimer", (i) => i.onTimer?.("entry"));
    s.rt.deliver("onTimer", (i) => i.onTimer?.("next"));
    expect(s.slogs.map((l) => `${l.level} ${l.message}`)).toEqual([
      "INFO entry: before",
      "DEBUG entry: after",
      "ERROR entry: error",
      "DEBUG rejected: Outside trading schedule",
      "INFO next: before",
      "INFO next: after",
      "ERROR next: error",
    ]);
    expect(s.rt.quiet).toBe(false);
  });

  it("cancelBuys cancels the bot's live BUYs only", () => {
    const s = init();
    s.limiter.hold = true;
    s.state.positions.set("t-down", position({ tokenId: "t-down", outcome: "Down" }));
    const buy = s.place();
    const sell = s.place(limitSell({ tokenId: "t-down" }));
    s.router.cancelBuys(s.rt, "trading schedule");
    expect(s.router.order(buy)!.status).toBe("cancelled");
    expect(s.router.order(sell)!.status).toBe("pending_submit");
  });
});

describe("OrderRouter — cancels", () => {
  it("cancels by id: pending_cancel, then cancelled with the reason", () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    s.router.cancel(s.rt, id);
    expect(s.router.order(id)!.status).toBe("pending_cancel");
    expect(s.pool.cancels[0]!.ids).toEqual([H]);
    s.pool.cancels[0]!.cb(accepted(HASH));
    expect(s.router.order(id)!.status).toBe("pending_cancel");
    s.router.onOrder("a1", cancellation(0n));
    expect(s.router.order(id)!.status).toBe("cancelled");
    expect(s.state.reservedCash).toBe(0n);
    expect(s.events.at(-1)).toMatchObject({ status: "cancelled", reason: "cancelled by strategy" });
    expect(s.logs.at(-1)!.message).toBe("Cancelled order 0xaa…01 (cancelled by strategy)");
  });

  it("keeps the reserve of an accepted cancel until the matched size is known: a late trade is not spent twice", () => {
    const s = init();
    s.state.acct.cash = 5n * M;
    const id = s.place(); // BUY 10 @ 0.50: all of the cash.
    s.sign();
    s.result(id, { status: "live" });
    expect(s.state.reservedCash).toBe(5n * M);
    s.router.cancel(s.rt, id);
    // 8 shares matched before the cancel; its answer overtakes both the trade and the order's event.
    s.pool.cancels[0]!.cb(accepted(HASH));
    expect(s.state.reservedCash).toBe(5n * M);
    const again = s.place();
    expect(s.router.order(again)!.status).toBe("rejected");
    // The event frees the 2 unmatched shares; the matched 8 stay reserved until their trade is booked.
    s.router.onOrder("a1", cancellation(8n * M));
    expect(s.router.order(id)!.status).toBe("cancelled");
    expect(s.state.reservedCash).toBe(4n * M);
    s.router.onTrade("a1", trade({ size: 8n * M, maker: [{ matchedAmount: 8n * M }] }));
    expect(s.state.acct.cash).toBe(1n * M);
    expect(s.state.reservedCash).toBe(0n);
  });

  it("asks for the order's record when the event of an accepted cancel does not come", async () => {
    let down = true;
    const s = init({
      host: {
        venue: {
          order: async (_a, id) =>
            down ? Promise.reject(new VenueError("network", "fetch failed", 0)) : (s.venueOrders.get(id) ?? null),
        },
      },
    });
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    const reserved = s.state.reservedCash;
    s.router.cancel(s.rt, id);
    s.pool.cancels[0]!.cb(accepted(HASH));
    // The venue cannot be reached: nothing is known, so nothing is released.
    for (let i = 0; i < 20; i++) await s.advance(8_000);
    expect(s.router.order(id)!.status).toBe("pending_cancel");
    expect(s.state.reservedCash).toBe(reserved);
    down = false;
    s.venueOrders.set(H, { status: "cancelled", sizeMatched: 8n * M } as VenueOrder);
    await s.advance(8_000);
    await s.advance(0);
    expect(s.router.order(id)!.status).toBe("cancelled");
    expect(s.state.reservedCash).toBe(4n * M);
    expect(s.pool.cancels).toHaveLength(1);
  });

  it("cancels again when the order stays on the book after an accepted cancel", async () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    s.router.cancel(s.rt, id);
    s.venueOrders.set(H, { status: "live", sizeMatched: 0n } as VenueOrder);
    s.pool.cancels[0]!.cb(accepted(HASH));
    for (const ms of CONFIRM_DELAYS_MS) {
      expect(s.pool.cancels).toHaveLength(1);
      await s.advance(ms);
      await s.advance(0);
    }
    expect(s.pool.cancels.map((c) => c.ids)).toEqual([[H], [H]]);
    expect(s.router.order(id)!.status).toBe("pending_cancel");
  });

  it("restores the status when the venue refuses", () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    s.router.cancel(s.rt, id);
    s.pool.cancels[0]!.cb({
      ok: true,
      result: { canceled: [], notCanceled: { [HASH]: "matched" } },
      error: null,
      rateLimit: null,
      timings: T,
    });
    expect(s.router.order(id)!.status).toBe("open");
    expect(s.logs.at(-1)).toMatchObject({ level: "WARN", message: "Cancel of order 0xaa…01 failed: matched" });
  });

  it("a refusal saying the order is gone asks the venue: MATCHED short of the size by dust is filled", async () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    s.router.cancel(s.rt, id);
    // The venue matched 9.995556 of 10 (6-dp taker amounts) and counts the order as done.
    s.venueOrders.set(H, { status: "matched", sizeMatched: 9_995_556n } as VenueOrder);
    const gone = "order can't be found - already canceled or matched";
    s.pool.cancels[0]!.cb({
      ok: true,
      result: { canceled: [], notCanceled: { [HASH]: gone } },
      error: null,
      rateLimit: null,
      timings: T,
    });
    expect(s.logs.at(-1)).toMatchObject({ level: "WARN", message: `Cancel of order 0xaa…01 failed: ${gone}` });
    await s.advance(0);
    expect(s.router.order(id)!.status).toBe("filled");
    // Only the matched shares not booked yet (no trade in this test) stay reserved: 9.995556 × 0.50.
    expect(s.state.reservedCash).toBe(4_997_778n);
  });

  it("a refusal saying the order is gone, unknown to the venue, ends it cancelled", async () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    s.router.cancel(s.rt, id);
    s.pool.cancels[0]!.cb({
      ok: true,
      result: { canceled: [], notCanceled: { [HASH]: "order can't be found - already canceled or matched" } },
      error: null,
      rateLimit: null,
      timings: T,
    });
    await s.advance(0);
    expect(s.router.order(id)!.status).toBe("cancelled");
  });

  it("reconciliation: a venue record MATCHED ends a LIMIT order even when size_matched falls short by dust", () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    s.router.reconcile(id, { status: "live", sizeMatched: 9_995_556n } as VenueOrder);
    expect(s.router.order(id)!.status).toBe("partially_filled");
    s.router.reconcile(id, { status: "matched", sizeMatched: 9_995_556n } as VenueOrder);
    expect(s.router.order(id)!.status).toBe("filled");
    expect(s.state.reservedCash).toBe(4_997_778n);
  });

  it("retries a failed cancel request with backoff", async () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    s.router.cancel(s.rt, id);
    s.pool.cancels[0]!.cb({
      ok: false,
      result: null,
      error: new VenueError("network", "reset", 0),
      rateLimit: null,
      timings: T,
    });
    expect(s.pool.cancels).toHaveLength(1);
    await s.advance(250);
    expect(s.pool.cancels).toHaveLength(2);
  });

  it.each([
    ["a running bot gets its order back after the retries", false],
    ["a halted bot's cancel is repeated until the venue answers", true],
  ])("cancel during an outage: %s", async (_, halted) => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    s.state.halted = halted;
    s.router.cancel(s.rt, id);
    for (let i = 0; i < 20; i++) {
      for (const c of s.pool.cancels.splice(0))
        c.cb({ ok: false, result: null, error: new VenueError("network", "reset", 0), rateLimit: null, timings: T });
      await s.advance(8_000);
    }
    expect(s.pool.cancels).toHaveLength(halted ? 1 : 0);
    expect(s.router.order(id)!.status).toBe(halted ? "pending_cancel" : "open");
    expect(s.logs.filter((l) => l.message.startsWith("Cancel of order"))).toHaveLength(1);
    if (!halted) return;
    s.pool.cancels[0]!.cb(accepted(H));
    s.router.onOrder("a1", cancellation(0n));
    expect(s.router.order(id)!.status).toBe("cancelled");
    expect(s.state.reservedCash).toBe(0n);
  });

  it("cancels an unsent order locally and queues one that is not acked yet", () => {
    const s = init();
    s.limiter.hold = true;
    const a = s.place();
    s.router.cancel(s.rt, a);
    expect(s.router.order(a)!.status).toBe("cancelled");
    s.limiter.held[0]!.run();
    expect(s.pool.submits).toHaveLength(0);

    s.limiter.hold = false;
    const b = s.place();
    s.router.cancel(s.rt, b);
    expect(s.pool.cancels).toHaveLength(0);
    s.sign();
    s.result(b, { status: "live" });
    expect(s.pool.cancels[0]!.ids).toEqual([H]);
  });

  it("applies a CANCELLATION from the user channel", () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    s.router.onOrder("a1", {
      id: HASH as never,
      type: "CANCELLATION",
      status: "cancelled",
      rawStatus: "CANCELED",
      sizeMatched: 0n,
    } as never);
    expect(s.router.order(id)!.status).toBe("cancelled");
    expect(s.events.at(-1)).toMatchObject({ status: "cancelled", reason: "cancelled by exchange" });
    // Not asked by us: WARN; our own cancels stay INFO.
    expect(s.logs).toContainEqual({
      level: "WARN",
      category: "ORDER",
      message: expect.stringContaining("(cancelled by exchange)"),
    });
  });
});

describe("OrderRouter — unknown outcome (DEC-025)", () => {
  const lost = (s: ReturnType<typeof setup>, id: string, i = 0) =>
    (i === 0 ? s.pool.submits[0]!.cb : s.pool.resends[i - 1]!.cb).onResult(
      [{ clientOrderId: id, ok: false, error: new VenueError("network", "socket hang up", 0), lost: true }],
      T,
      null,
    );

  it("resends once while young, then polls and adopts the venue state", async () => {
    const s = init();
    const id = s.place();
    s.sign();
    lost(s, id);
    expect(s.router.order(id)!.status).toBe("unknown");
    expect(s.pool.resends.map((r) => r.id)).toEqual([id]);
    lost(s, id, 1);
    expect(s.pool.resends).toHaveLength(1);
    s.venueOrders.set(H, { status: "live", sizeMatched: 0n } as VenueOrder);
    await s.advance(POLL_DELAYS_MS[0]);
    expect(s.router.order(id)!.status).toBe("open");
    expect(s.events.at(-1)).toMatchObject({ status: "accepted" });
  });

  it("rejects with `Network error` when the venue never learns of the order", async () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.clock.ns += 2_000_000_000n; // older than the resend window
    lost(s, id);
    expect(s.pool.resends).toHaveLength(0);
    for (let i = 0; i < 10 && s.pool.cancels.length === 0; i++) await s.advance(8_000);
    expect(s.pool.cancels[0]!.ids).toEqual([H]);
    s.pool.cancels[0]!.cb({
      ok: true,
      result: { canceled: [], notCanceled: {} },
      error: null,
      rateLimit: null,
      timings: T,
    });
    await s.advance(0);
    expect(s.router.order(id)!.status).toBe("rejected");
    expect(s.events.at(-1)).toMatchObject({ status: "rejected", reason: "Network error" });
    expect(s.state.reservedCash).toBe(0n);
  });

  it("a trade of an `unknown` MARKET order acks it but keeps the poll going until the venue says matched", async () => {
    const s = init();
    const id = s.place(marketBuy());
    s.sign();
    s.clock.ns += 2_000_000_000n; // older than the resend window
    lost(s, id);
    s.router.onTrade("a1", trade());
    expect(s.router.order(id)!.status).toBe("unknown");
    expect(s.events.map((e) => ("kind" in e ? "fill" : e.status))).toEqual(["accepted", "fill"]);
    s.venueOrders.set(H, { status: "matched", sizeMatched: 10n * M } as VenueOrder);
    await s.advance(POLL_DELAYS_MS[0]);
    expect(s.router.order(id)!.status).toBe("filled");
    expect(s.state.reservedCash).toBe(0n);
    expect(s.logs.filter((l) => l.message.startsWith("Placed"))).toHaveLength(1);
  });

  it.each([
    ["unmatched", 0n],
    ["matched", 0n],
    ["matched", null],
  ] as const)("asks how a MARKET order ended when the answer is `%s` with amount %s", async (status, takingAmount) => {
    const s = init();
    const id = s.place(marketBuy());
    s.sign();
    s.result(id, { status, takingAmount });
    expect(s.events.map((e) => ("kind" in e ? "fill" : e.status))).toEqual(["accepted"]);
    expect(s.state.reservedCash).toBeGreaterThan(0n);
    s.venueOrders.set(H, { status: "matched", sizeMatched: 10n * M } as VenueOrder);
    await s.advance(POLL_DELAYS_MS[0]);
    s.router.onTrade("a1", trade());
    expect(s.router.order(id)!.status).toBe("filled");
    expect(s.state.reservedCash).toBe(0n);
    expect(s.events.map((e) => ("kind" in e ? "fill" : e.status))).toEqual(["accepted", "fill", "filled"]);
  });

  it("paper: a refused resend into a venue that just went down keeps the order unknown and polls", async () => {
    let down = true;
    const s = init({
      host: {
        accountKind: () => "paper",
        // The host suspends the account shortly after the venue drops; the refused resend comes first.
        suspended: () => down && suspended,
        venue: {
          order: async (_a, id) => (down ? Promise.reject(new Error("ECONNREFUSED")) : (s.venueOrders.get(id) ?? null)),
        },
      },
    });
    let suspended = false;
    const id = s.place();
    s.sign();
    lost(s, id);
    s.pool.resends[0]!.cb.onResult(
      [
        {
          clientOrderId: id,
          ok: false,
          error: new VenueError("network", "connect ECONNREFUSED 127.0.0.1:7391", 0),
          lost: false,
        },
      ],
      T,
      null,
    );
    expect(s.router.order(id)!.status).toBe("unknown");
    suspended = true;
    // Past the unknown window the final GET still fails: a paper order waits for the venue instead of `rejected`.
    for (let i = 0; i < 12; i++) await s.advance(8_000);
    for (const c of s.pool.cancels)
      c.cb({
        ok: false,
        result: null,
        error: new VenueError("network", "down", 0),
        rateLimit: null,
        timings: T,
      } as never);
    await s.advance(8_000);
    expect(s.router.order(id)!.status).toBe("unknown");
    down = false;
    s.venueOrders.set(H, { status: "live", sizeMatched: 0n } as VenueOrder);
    for (let i = 0; i < 4 && s.router.order(id)!.status === "unknown"; i++) {
      await s.advance(8_000);
      for (const c of s.pool.cancels.splice(0))
        c.cb({ ok: true, result: { canceled: [], notCanceled: {} }, error: null, rateLimit: null, timings: T });
      await s.advance(0);
    }
    expect(s.router.order(id)!.status).toBe("open");
  });

  it("paper: final GETs failing while the venue is up are bounded, then rejected", async () => {
    const s = init({
      host: {
        accountKind: () => "paper",
        suspended: () => false,
        venue: { order: async () => Promise.reject(new VenueError("auth", "401 Unauthorized", 401)) },
      },
    });
    const id = s.place();
    s.sign();
    lost(s, id);
    s.pool.resends[0]!.cb.onResult(
      [{ clientOrderId: id, ok: false, error: new VenueError("network", "connect ECONNREFUSED", 0), lost: false }],
      T,
      null,
    );
    for (let i = 0; i < 12 + 2 * FINAL_CHECK_RETRIES && s.router.order(id)!.status === "unknown"; i++) {
      await s.advance(8_000);
      for (const c of s.pool.cancels.splice(0))
        c.cb({
          ok: false,
          result: null,
          error: new VenueError("auth", "401", 401),
          rateLimit: null,
          timings: T,
        } as never);
      await s.advance(0);
    }
    expect(s.router.order(id)!.status).toBe("rejected");
  });

  it("a resend still queued when the bot is halted is not sent; the first copy is looked up", async () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.limiter.hold = true;
    lost(s, id);
    expect(s.limiter.held).toHaveLength(1);
    s.state.halted = true; // a pause or the kill switch, while the resend waits for the rate limit
    s.venueOrders.set(H, { status: "cancelled", sizeMatched: 0n } as VenueOrder);
    s.limiter.held[0]!.run();
    expect(s.pool.resends).toHaveLength(0);
    await s.advance(POLL_DELAYS_MS[0]);
    expect(s.router.order(id)!.status).toBe("cancelled");
  });

  /** The answer to the resend: refused, whatever the reason. */
  const refused = (s: ReturnType<typeof setup>, id: string, error: VenueError, result = false) =>
    s.pool.resends[0]!.cb.onResult(
      [
        result
          ? {
              clientOrderId: id,
              ok: true,
              result: {
                ok: false,
                orderId: null,
                status: null,
                makingAmount: null,
                takingAmount: null,
                tradeIds: [],
                transactionHashes: [],
                errorMsg: error.message,
                error,
              },
            }
          : { clientOrderId: id, ok: false, error, lost: false },
      ],
      T,
      null,
    );

  it.each([
    ["never left this machine", new VenueError("network", "connect ECONNREFUSED", 0), false],
    ["was rate limited", new VenueError("rate_limit", "Too Many Requests", 429), false],
    ["found the balance taken by the first copy", new VenueError("balance", "not enough balance / allowance"), true],
    ["is a duplicate", new VenueError("validation", "Duplicated", 400, null, "duplicated"), true],
  ])(
    "a resend that %s says nothing about the first copy: the order stays reserved until the venue is asked",
    async (_, error, result) => {
      const s = init();
      const id = s.place();
      s.sign();
      const reserved = s.state.reservedCash;
      lost(s, id);
      refused(s, id, error, result);
      expect(s.router.order(id)!.status).toBe("unknown");
      expect(s.state.reservedCash).toBe(reserved);
      s.venueOrders.set(H, { status: "live", sizeMatched: 0n } as VenueOrder);
      await s.advance(POLL_DELAYS_MS[0]);
      expect(s.router.order(id)!.status).toBe("open");
    },
  );

  it("a FAK resend that finds no liquidity does not close an order whose first copy was filled", async () => {
    const s = init();
    const id = s.place(marketBuy());
    s.sign();
    lost(s, id);
    refused(s, id, new VenueError("fok_killed", "no orders found to match with FAK order", 400), true);
    expect(s.router.order(id)!.status).toBe("unknown");
    s.venueOrders.set(H, { status: "matched", sizeMatched: 10n * M } as VenueOrder);
    await s.advance(POLL_DELAYS_MS[0]);
    expect(s.router.order(id)!.status).toBe("filled");
  });

  it("an outage longer than the window keeps the order unknown, then cancels it by id", async () => {
    let down = true;
    const s = init({
      host: {
        venue: {
          order: async (_a, id) =>
            down ? Promise.reject(new VenueError("network", "fetch failed", 0)) : (s.venueOrders.get(id) ?? null),
        },
      },
    });
    const id = s.place();
    s.sign();
    const reserved = s.state.reservedCash;
    s.clock.ns += 2_000_000_000n; // older than the resend window
    lost(s, id);
    const answerCancels = () => {
      for (const c of s.pool.cancels.splice(0))
        c.cb(
          down
            ? { ok: false, result: null, error: new VenueError("network", "down", 0), rateLimit: null, timings: T }
            : { ok: true, result: { canceled: [H], notCanceled: {} }, error: null, rateLimit: null, timings: T },
        );
    };
    for (let i = 0; i < 30; i++) {
      await s.advance(8_000);
      answerCancels();
      await s.advance(0);
    }
    expect(s.router.order(id)!.status).toBe("unknown");
    expect(s.state.reservedCash).toBe(reserved);
    down = false;
    s.venueOrders.set(H, { status: "cancelled", sizeMatched: 0n } as VenueOrder);
    await s.advance(8_000);
    answerCancels();
    await s.advance(0);
    expect(s.router.order(id)!.status).toBe("cancelled");
    expect(s.state.reservedCash).toBe(0n);
  });

  it("an order with a booked fill the venue no longer knows ends cancelled, not rejected", async () => {
    const s = init();
    const id = s.place(marketBuy());
    s.sign();
    s.clock.ns += 2_000_000_000n; // older than the resend window
    lost(s, id);
    s.router.onTrade("a1", trade());
    for (let i = 0; i < 10 && s.pool.cancels.length === 0; i++) await s.advance(8_000);
    s.pool.cancels[0]!.cb({
      ok: true,
      result: { canceled: [], notCanceled: {} },
      error: null,
      rateLimit: null,
      timings: T,
    });
    await s.advance(0);
    expect(s.router.order(id)!).toMatchObject({ status: "cancelled", filled: 10n * M, rejectReason: null });
    expect(s.state.reservedCash).toBe(0n);
  });

  it("worker loss sends the journaled orders into the procedure", () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.pool.lost!([id]);
    expect(s.router.order(id)!.status).toBe("unknown");
    expect(s.pool.resends).toHaveLength(1);
  });

  describe("an order whose id was lost with its worker (the journal cannot be read)", () => {
    const WINDOW_MS = DEFAULT_ROUTER_CONFIG.unknownWindowMs;
    const errorLogs = (s: ReturnType<typeof setup>) => s.logs.filter((l) => l.level === "ERROR").map((l) => l.message);
    /** `find`: what a search of the account's open orders and trades does. */
    const start = (find: (s: ReturnType<typeof setup>) => Promise<void>) => {
      const searches: number[] = [];
      const s = init({
        host: {
          venue: {
            order: async () => null,
            findLost: () => {
              searches.push(s.clock.t);
              return find(s);
            },
          },
        },
      });
      const id = s.place();
      const reserved = s.state.reservedCash;
      expect(reserved).toBeGreaterThan(0n);
      s.pool.lost!([id]);
      return { ...s, s, id, reserved, searches, order: () => s.router.order(id)! };
    };

    it("is not taken for unsent: it keeps its reserve and is searched for, then ends loudly", async () => {
      const x = start(async () => {});
      expect(x.pool.resends).toHaveLength(0);
      expect(x.logs.at(-1)).toMatchObject({ level: "WARN", message: expect.stringContaining("may be live") });
      await x.advance(POLL_DELAYS_MS[0]);
      expect(x.searches).toHaveLength(1);
      while (x.clock.t + 8_000 < NOW + WINDOW_MS) {
        expect(x.order().status).toBe("unknown");
        expect(x.state.reservedCash).toBe(x.reserved);
        await x.advance(8_000);
      }
      expect(errorLogs(x.s)).toEqual([]);
      for (let i = 0; i < 2; i++) await x.advance(8_000);
      expect(x.order()).toMatchObject({ status: "rejected", rejectReason: "Network error" });
      expect(x.searches.at(-1)! - NOW).toBeGreaterThanOrEqual(WINDOW_MS);
      expect(errorLogs(x.s)).toEqual([expect.stringContaining("no open order or trade that fits it")]);
      expect(x.state.reservedCash).toBe(0n);
      expect(x.events.at(-1)).toMatchObject({ status: "rejected", reason: "Network error" });
    });

    it("found on the venue it is an ordinary order again: a cancel asked meanwhile goes out by its id", async () => {
      let id = "";
      const x = start(async (s) => {
        if (s.clock.t - NOW > 1_000)
          s.router.identify(id, { id: HASH, status: "live", sizeMatched: 0n } as unknown as VenueOrder);
      });
      id = x.id;
      x.router.cancelAll(x.rt, undefined, "kill switch");
      expect(x.pool.cancels).toHaveLength(0);
      for (let i = 0; i < 3; i++) await x.advance(1_000);
      expect(x.order()).toMatchObject({ status: "pending_cancel", exchangeOrderId: H });
      expect(x.state.reservedCash).toBe(x.reserved);
      expect(x.pool.cancels.map((c) => c.ids)).toEqual([[H]]);
    });

    it("an outage keeps it unknown past the window; other errors of the search are bounded", async () => {
      let err: Error = new VenueError("network", "fetch failed", 0);
      const x = start(() => Promise.reject(err));
      for (let i = 0; i < 30; i++) await x.advance(8_000);
      expect(x.order().status).toBe("unknown");
      expect(x.state.reservedCash).toBe(x.reserved);
      err = new VenueError("auth", "401 Unauthorized", 401);
      for (let i = 0; i < FINAL_CHECK_RETRIES; i++) await x.advance(8_000);
      expect(x.order().status).toBe("unknown");
      await x.advance(8_000);
      expect(x.order().status).toBe("rejected");
      expect(errorLogs(x.s)).toEqual([expect.stringContaining("could not be searched (401 Unauthorized)")]);
    });

    it("a trade of our key waits for the search instead of becoming an unattributed fill", async () => {
      let found = false;
      let id = "";
      const x = start(async (s) => {
        if (found)
          s.router.identify(id, { id: HASH, status: "matched", sizeMatched: 10n * M } as unknown as VenueOrder);
      });
      id = x.id;
      x.router.onTrade("a1", trade());
      for (let i = 0; i < 16; i++) await x.advance(1_000);
      expect(x.kinds("trade")).toEqual([]);
      found = true;
      for (let i = 0; i < 9; i++) await x.advance(1_000);
      expect(x.order()).toMatchObject({ status: "filled", filled: 10n * M });
      expect(x.kinds("trade")).toEqual([expect.objectContaining({ row: expect.objectContaining({ botId: "b1" }) })]);
      expect(x.warned).toEqual([]);
      expect(x.state.reservedCash).toBe(0n);
    });
  });
});

describe("OrderRouter — misc", () => {
  it("counts metrics: submitted, final statuses, gate rejects and the limiter wait", async () => {
    const s = init();
    s.limiter.hold = true;
    const a = s.place();
    await s.advance(7);
    s.limiter.held[0]!.run();
    expect(s.waits).toEqual([7]);
    s.sign();
    s.result(a, { status: "matched", takingAmount: 10n * M, makingAmount: 5n * M });
    s.e.bot.status = "paused";
    s.place();
    expect(s.counted).toEqual(["submitted", "filled", "rejected"]);
  });

  it("builds a MARKET BUY intent sized in USD", () => {
    const s = init({ market: market() });
    s.e.asks.set("t-up", 550_000n);
    s.place(marketBuy());
    expect(s.pool.submits[0]!.intents[0]).toMatchObject({ kind: "market", sizeMicros: 5n * M, tif: "FAK" });
    expect(account().apiKey).toBe("k");
  });
});

describe("OrderRouter — reconciliation", () => {
  const venue = (over: Partial<VenueOrder> = {}): VenueOrder =>
    ({ id: HASH, status: "live", sizeMatched: 0n, owner: KEY, ...over }) as VenueOrder;
  const unattributed = (s: ReturnType<typeof setup>) =>
    s
      .kinds("trade")
      .map((r) => (r as { row: Record<string, unknown> }).row)
      .filter((r) => r.botId === null);

  it("writes a manual taker fill of the wallet unattributed, once per settlement status", () => {
    const s = init();
    const ev = trade({ takerOrderId: "0xmanual" as never, owner: "web-ui-key" });
    s.router.onTrade("a1", ev);
    s.router.onTrade("a1", ev);
    s.router.onTrade("a1", trade({ takerOrderId: "0xmanual" as never, owner: "web-ui-key", status: "MINED" }));
    const rows = unattributed(s);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      botId: null,
      positionId: null,
      exchangeOrderId: "0xmanual",
      side: "BUY",
      liquidityRole: "taker",
      sharesMicros: 10n * M,
      settlementStatus: "matched",
    });
    expect(rows[1]).toMatchObject({ id: rows[0]!.id, settlementStatus: "mined" });
    expect(s.state.positions.size).toBe(0);
    expect(s.warned).toEqual([]);
  });

  it("recognises a manual maker fill by the wallet and takes the maker's side", () => {
    const s = init();
    s.router.onTrade(
      "a1",
      trade({
        takerOrderId: "0xt" as never,
        owner: "x",
        traderSide: "MAKER",
        maker: [
          {
            orderId: "0xmm" as never,
            owner: "web",
            makerAddress: "0xWALLET" as never,
            side: "SELL",
            matchedAmount: 3n * M,
          },
        ],
      }),
    );
    expect(unattributed(s)).toEqual([
      expect.objectContaining({ exchangeOrderId: "0xmm", side: "SELL", liquidityRole: "maker", sharesMicros: 3n * M }),
    ]);
  });

  it("an order of our key that never gets attributed is written unattributed with a warning", async () => {
    const s = init();
    s.router.onTrade("a1", trade({ takerOrderId: "0xlost" as never }));
    expect(unattributed(s)).toHaveLength(0);
    await s.advance(DEFAULT_ROUTER_CONFIG.pendingAttributionMs);
    expect(unattributed(s)).toEqual([expect.objectContaining({ exchangeOrderId: "0xlost", side: "BUY" })]);
    expect(s.warned).toHaveLength(1);
  });

  it("seeded settled fills block a second booking of a replayed trade", () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    s.router.trades.seed("a1", [{ tradeId: "tr1", exchangeOrderId: HASH, rec: null, pos: null }]);
    expect(s.router.trades.isBooked("a1", "tr1", H)).toBe(true);
    s.router.onTrade("a1", trade());
    expect(s.state.positions.size).toBe(0);
    expect(s.kinds("trade")).toHaveLength(0);
    // A manual fill with the same key is not written either.
    s.router.trades.seed("a1", [{ tradeId: "tr9", exchangeOrderId: "0xmanual", rec: null, pos: null }]);
    s.router.onTrade("a1", trade({ id: "tr9", takerOrderId: "0xmanual" as never, owner: "web" }));
    expect(unattributed(s)).toHaveLength(0);
  });

  it("replays a venue trade like a user-channel event, booking it once", () => {
    const s = init();
    const id = s.place();
    s.sign();
    s.result(id, { status: "live" });
    const ev = trade();
    const v = { ...ev, status: "MATCHED", makerOrders: ev.makerOrders } as unknown as Parameters<
      typeof s.router.trades.replay
    >[1];
    s.router.trades.replay("a1", v);
    s.router.trades.replay("a1", v);
    expect(s.state.positions.get("t-up")!.shares).toBe(10n * M);
    expect(s.router.trades.isBooked("a1", "tr1", H)).toBe(true);
    expect(s.kinds("trade")).toHaveLength(1);
  });

  it("finalises a local order by the venue record: live → open, unknown hash → cancelled / rejected", () => {
    const s = init();
    const a = s.place();
    s.sign();
    s.result(a, { status: "live" });
    expect(s.router.liveOf("a1").map((o) => o.id)).toEqual([a]);
    expect(s.router.byExchangeId(HASH)?.id).toBe(a);
    s.router.reconcile(a, null);
    expect(s.router.order(a)?.status).toBe("cancelled");
    expect(s.events.at(-1)).toMatchObject({ status: "cancelled" });
    expect(s.state.reservedCash).toBe(0n);

    const b = s.place();
    s.sign(1, "0x" + "bb".repeat(32));
    s.router.reconcile(b, null);
    expect(s.router.order(b)?.status).toBe("rejected");
    expect(s.events.at(-1)).toMatchObject({ status: "rejected", reason: "Network error" });
    expect(s.router.liveOf("a1")).toEqual([]);
  });

  it("restores a journal orphan: tracked, reserved, open by the venue, then fills book to it", () => {
    const s = init();
    const o = order({
      id: "c-orphan",
      status: "reconciling",
      exchangeOrderId: H,
      submittedAt: NOW,
      clientSeq: s.state.nextClientSeq++,
    });
    s.router.restoreOrder(s.rt, o, venue());
    expect(s.router.order("c-orphan")?.status).toBe("open");
    expect(s.state.reservedCash).toBe(5n * M);
    expect(s.kinds("order").at(-1)).toMatchObject({ row: { id: "c-orphan", status: "open" } });
    s.router.onTrade("a1", trade());
    expect(s.state.positions.get("t-up")!.shares).toBe(10n * M);
    expect(s.router.order("c-orphan")?.status).toBe("filled");
  });
});
