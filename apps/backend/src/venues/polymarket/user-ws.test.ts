import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { captureLogger, sleep, TestWsServer, waitFor } from "../ws/test-server.js";
import {
  parseUserOrder,
  parseUserTrade,
  UserWs,
  type UserOrderEvent,
  type UserTradeEvent,
  type UserWsOptions,
} from "./user-ws.js";

// Fake credentials: never real ones.
// Built at runtime so fake values are not literals next to credential keys (secret scanners flag those).
const CREDS = {
  apiKey: "k-test-4f1c",
  secret: Buffer.alloc(32, 5).toString("base64url") + "=",
  passphrase: Buffer.alloc(32, 6).toString("hex"),
};
const M1 = "0xAAAA000000000000000000000000000000000000000000000000000000000001";
const M2 = "0xaaaa000000000000000000000000000000000000000000000000000000000002";

let server: TestWsServer;
const clients: UserWs[] = [];

beforeEach(async () => {
  server = await TestWsServer.start();
  server.onMessage = (conn, text) => {
    if (text === "PING") {
      conn.send("PONG");
      return true;
    }
  };
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await server.close();
});

function make(over: Partial<UserWsOptions> = {}): UserWs {
  const c = new UserWs({ url: server.url, credentials: CREDS, backoff: { initialMs: 10, maxMs: 50 }, ...over });
  clients.push(c);
  return c;
}

describe("UserWs", () => {
  it("authenticates with the auth frame and lower-cased markets", async () => {
    const c = make({ markets: [M1] });
    c.start();
    const s = await server.conn(0);
    expect(await s.json(0)).toEqual({
      auth: { apiKey: CREDS.apiKey, secret: CREDS.secret, passphrase: CREDS.passphrase },
      type: "user",
      markets: [M1.toLowerCase()],
    });
  });

  it("adds / removes markets with operation frames and resolves once sent", async () => {
    const c = make({ markets: [M1] });
    c.start();
    const s = await server.conn(0);
    await s.message(0);
    await waitFor(() => c.state === "open");
    await c.addMarkets([M2, M1]);
    expect(await s.json(1)).toEqual({ operation: "subscribe", markets: [M2] });
    await c.setMarkets([M2]);
    expect(await s.json(2)).toEqual({ operation: "unsubscribe", markets: [M1.toLowerCase()] });
    expect(c.subscribedMarkets()).toEqual([M2]);
    await c.addMarkets([M2]); // no-op
    await sleep(20);
    expect(s.messages).toHaveLength(3);
    expect(server.conns).toHaveLength(1);
  });

  it("defers addMarkets while disconnected until the next auth frame, then reports the reconnect", async () => {
    let reconnected = 0;
    const c = make({ markets: [M1], onReconnected: () => reconnected++ });
    c.start();
    const s0 = await server.conn(0);
    await s0.message(0);
    s0.socket.terminate();
    await waitFor(() => c.state === "reconnecting");
    let resolved = false;
    const p = c.addMarkets([M2]).then(() => (resolved = true));
    expect(resolved).toBe(false);
    const s1 = await server.conn(1);
    expect(await s1.json(0)).toMatchObject({ type: "user", markets: [M1.toLowerCase(), M2] });
    await p;
    expect(reconnected).toBe(1);
  });

  it("rejects a deferred addMarkets when the client is closed before its auth frame is out", async () => {
    let failSend: ((err: Error) => void) | undefined;
    const c = make({
      createSocket: (url, opts) => {
        const socket = new WebSocket(url, opts);
        // Holds the auth frame back until the test fails it.
        socket.send = ((_data: string, cb: (err?: Error) => void) => (failSend = cb)) as typeof socket.send;
        return socket;
      },
    });
    const added = c.addMarkets([M1]);
    const outcome = expect(added).rejects.toThrow("send failed");
    c.start();
    await waitFor(() => failSend !== undefined);
    await c.close();
    failSend!(new Error("socket closed"));
    await outcome;
  });

  it("emits parsed order and trade events", async () => {
    const orders: UserOrderEvent[] = [];
    const trades: UserTradeEvent[] = [];
    const c = make({ markets: [M1], onOrder: (o) => orders.push(o), onTrade: (t) => trades.push(t) });
    c.start();
    const s = await server.conn(0);
    await s.message(0);
    s.send([
      {
        event_type: "order",
        id: "0x01",
        type: "PLACEMENT",
        status: "LIVE",
        price: "0.52",
        original_size: "5",
        size_matched: "0",
        side: "BUY",
        market: M2,
        asset_id: "123",
      },
      { event_type: "trade", id: "t-1", price: "0.52", size: "5", side: "SELL", status: "MATCHED" },
    ]);
    await waitFor(() => orders.length === 1 && trades.length === 1);
    expect(orders[0]).toMatchObject({ price: 520_000n, originalSize: 5_000_000n, sizeMatched: 0n, status: "live" });
    expect(trades[0]).toMatchObject({ price: 520_000n, size: 5_000_000n, status: "MATCHED" });
  });

  it("never logs credentials (text echoes, bad events, reconnects) and hides them from inspect", async () => {
    const { logger, lines } = captureLogger();
    const c = make({ markets: [M1], logger, onOrder: () => {} });
    c.start();
    const s0 = await server.conn(0);
    await s0.message(0);
    s0.send(`INVALID AUTH ${CREDS.apiKey} ${CREDS.secret} ${CREDS.passphrase}`);
    s0.send({ event_type: "order", status: "LIVE", owner: CREDS.apiKey });
    await waitFor(() => lines.length >= 2);
    s0.socket.close(4002, "x");
    const s1 = await server.conn(1);
    await s1.message(0);
    await c.close();
    await waitFor(() => lines.some((l) => l.includes("reconnecting")));
    expect(lines.length).toBeGreaterThan(2);
    const out = [...lines, inspect(c, { depth: 10, showHidden: true }), JSON.stringify(c)].join("\n");
    for (const v of Object.values(CREDS)) expect(out).not.toContain(v);
    expect(lines.some((l) => l.includes("[REDACTED]"))).toBe(true);
  });
});

describe("user event parsing", () => {
  it("parses an order event into micros with null-safe optional fields", () => {
    const o = parseUserOrder({
      event_type: "order",
      id: "0xff",
      type: "UPDATE",
      status: "ORDER_STATUS_MATCHED",
      price: "0.52",
      original_size: "5",
      size_matched: "2.5",
      side: "sell",
      order_type: "IOC",
      created_at: "1790377186",
      expiration: "0",
      associate_trades: ["t1"],
      order_owner: "owner-1",
      timestamp: "1790377186123",
    });
    expect(o).toMatchObject({
      id: "0xff",
      type: "UPDATE",
      status: "matched",
      rawStatus: "ORDER_STATUS_MATCHED",
      price: 520_000n,
      originalSize: 5_000_000n,
      sizeMatched: 2_500_000n,
      side: "SELL",
      orderType: null,
      owner: "owner-1",
      createdAt: 1790377186000,
      expiration: 0,
      associateTrades: ["t1"],
      timestamp: 1790377186123,
      market: null,
      makerAddress: null,
      outcome: null,
    });
    expect(parseUserOrder({ id: "0x1", type: "CANCELLATION" }).status).toBe("cancelled");
    expect(parseUserOrder({ id: "0x1", status: "CANCELED" }).status).toBe("cancelled");
    expect(parseUserOrder({ id: "0x1", status: "WHATEVER" }).status).toBe("unknown");
    expect(() => parseUserOrder({ status: "LIVE" })).toThrow("without id");
  });

  it("reads statuses like the REST client does", () => {
    // `INVALID` is a dead order on both channels; the engine would keep an unknown one as live.
    expect(parseUserOrder({ id: "0x1", type: "UPDATE", status: "INVALID" }).status).toBe("cancelled");
    expect(parseUserTrade({ id: "t", status: "MATCHED_NOT_BROADCASTED" }).status).toBe("MATCHED");
    expect(parseUserTrade({ id: "t", status: "WHATEVER" })).toMatchObject({ status: null, rawStatus: "WHATEVER" });
  });

  it("parses a trade event with maker orders, prefixed status and second timestamps", () => {
    const t = parseUserTrade({
      event_type: "trade",
      type: "TRADE",
      id: "28c4d2eb",
      taker_order_id: "0xabc",
      market: M2,
      asset_id: "5215",
      side: "BUY",
      size: "5",
      price: "0.52",
      fee_rate_bps: "",
      status: "TRADE_STATUS_CONFIRMED",
      matchtime: "1790377186",
      last_update: "1790377190",
      outcome: "Up",
      owner: "k",
      trader_side: "MAKER",
      transaction_hash: "0xdead",
      maker_orders: [
        {
          order_id: "0x9",
          matched_amount: "2",
          price: "0.48",
          outcome: "Down",
          outcome_index: 1,
          side: "SELL",
          fee_rate_bps: "0",
        },
      ],
    });
    expect(t).toMatchObject({
      id: "28c4d2eb",
      takerOrderId: "0xabc",
      size: 5_000_000n,
      price: 520_000n,
      feeRateBps: null,
      status: "CONFIRMED",
      matchTime: 1790377186000,
      lastUpdate: 1790377190000,
      traderSide: "MAKER",
      transactionHash: "0xdead",
      bucketIndex: null,
      makerAddress: null,
    });
    expect(t.makerOrders[0]).toEqual({
      orderId: "0x9",
      owner: null,
      makerAddress: null,
      assetId: null,
      matchedAmount: 2_000_000n,
      price: 480_000n,
      priceRaw: "0.48",
      side: "SELL",
      outcome: "Down",
      outcomeIndex: 1,
      feeRateBps: 0,
    });
    // A maker's execution price is a ratio of its amounts, with more decimals than a tick.
    const odd = parseUserTrade({
      id: "y",
      price: "0.043",
      maker_orders: [{ order_id: "0x1", matched_amount: "23.255814", price: "0.042999999914" }],
    });
    expect(odd.makerOrders[0]).toMatchObject({
      price: 43_000n,
      priceRaw: "0.042999999914",
      matchedAmount: 23_255_814n,
    });
    expect(parseUserTrade({ id: "z", price: "0.0425005" }).price).toBe(42_500n); // half-even at the micro
    const bare = parseUserTrade({ id: "x" });
    expect(bare).toMatchObject({
      size: null,
      price: null,
      side: null,
      status: null,
      traderSide: null,
      makerOrders: [],
    });
  });
});
