import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureLogger, sleep, TestWsServer, waitFor, type ServerConn } from "../ws/test-server.js";
import {
  PolyboltClient,
  polyboltClosePolicy,
  subscriptionKey,
  type PolyboltOptions,
  type PolyboltPrice,
} from "./polybolt.js";

// Fake credentials: never real ones.
const CREDS = { apiKey: "k-test-77aa", secret: "c2VjcmV0LXBi", passphrase: "pp-test-31bc" };

let server: TestWsServer;
const clients: PolyboltClient[] = [];
/** When false the server does not answer auth. */
let autoAuth = true;

type Frame = { op: string; rid: string; subscriptions?: { channel: string; filter: Record<string, unknown> }[] };

beforeEach(async () => {
  autoAuth = true;
  server = await TestWsServer.start();
  server.onMessage = (conn, text) => {
    const f = JSON.parse(text) as Frame;
    if (f.op === "auth" && autoAuth) conn.send({ op: "authed", rid: f.rid });
    if (f.op === "subscribe" || f.op === "unsubscribe") {
      for (const s of f.subscriptions ?? []) conn.send({ op: `${f.op}d`, rid: f.rid, channel: s.channel });
    }
  };
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await server.close();
});

function make(over: Partial<PolyboltOptions> = {}): PolyboltClient {
  const c = new PolyboltClient({
    url: server.url,
    credentials: CREDS,
    backoff: { initialMs: 10, maxMs: 50 },
    random: () => 0,
    ...over,
  });
  clients.push(c);
  return c;
}

const frames = (conn: ServerConn) => conn.messages.map((m) => JSON.parse(m) as Frame);

const update = (
  channel: string,
  seq: number,
  payload: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({
  v: 1,
  channel,
  seq,
  ts: 1790377186100,
  payload,
  ...extra,
});

describe("polyboltClosePolicy", () => {
  it("maps close codes", () => {
    expect(polyboltClosePolicy(4001)).toEqual({ action: "stop" });
    expect(polyboltClosePolicy(4003, () => 0.5)).toEqual({ action: "reconnect", delayMs: 5_000 });
    const d = polyboltClosePolicy(4008, () => 0);
    expect(d).toEqual({ action: "reconnect", delayMs: 30_000 });
    expect(polyboltClosePolicy(4002)).toBeUndefined();
    expect(polyboltClosePolicy(1006)).toBeUndefined();
  });
});

describe("PolyboltClient", () => {
  it("authenticates first and subscribes only after authed", async () => {
    autoAuth = false;
    const c = make();
    c.subscribeBtc();
    const s = await server.conn(0);
    const auth = await s.json(0);
    expect(auth).toEqual({ op: "auth", rid: "a1", auth: CREDS });
    await sleep(40);
    expect(s.messages).toHaveLength(1);
    s.send({ op: "authed", rid: "a1" });
    const sub = await s.json(1);
    expect(sub).toEqual({
      op: "subscribe",
      rid: "s2",
      subscriptions: [
        { channel: "price.crypto", filter: { symbol: "btcusd" } },
        { channel: "price.crypto.twap", filter: { symbol: "btcusd", window_seconds: 60 } },
      ],
    });
    expect(c.isAuthed).toBe(true);
  });

  it("parses updates and snapshots at REF_SCALE from full_accuracy_value", async () => {
    const prices: PolyboltPrice[] = [];
    const c = make({ onPrice: (p) => prices.push(p) });
    const [spot, twap] = c.subscribeBtc();
    const s = await server.conn(0);
    await s.message(1);
    s.send(
      update(
        "price.crypto",
        0,
        {
          symbol: "btcusd",
          data: [
            { timestamp: 1790377185000, value: 84000.1, full_accuracy_value: "84000.1" },
            { timestamp: 1790377186000, value: 84083.12345678, full_accuracy_value: "84083.123456785" },
          ],
        },
        { snapshot: true },
      ),
    );
    s.send(
      update("price.crypto", 1, {
        symbol: "BTCUSD",
        value: 84083.2,
        full_accuracy_value: "84083.200000005",
        timestamp: 1790377187000,
        received_at: 1790377187010,
        is_carried_forward: false,
      }),
    );
    s.send(
      update("price.crypto.twap", 7, {
        symbol: "btcusd",
        window_seconds: 60,
        value: 84050,
        full_accuracy_value: "84050.00000001",
        timestamp: 1790377187000,
      }),
    );
    await waitFor(() => prices.length === 3);
    // Half-even at 8 dp: …56785 → …5678, …00005 → …0000.
    expect(prices[0]).toMatchObject({ key: spot, snapshot: true, value: 8408312345678n, timestamp: 1790377186000 });
    expect(prices[0]!.history.map((p) => p.value)).toEqual([8400010000000n, 8408312345678n]);
    expect(prices[1]).toMatchObject({
      key: spot,
      snapshot: false,
      value: 8408320000000n,
      receivedAt: 1790377187010,
      carriedForward: false,
      seq: 1,
    });
    expect(prices[2]).toMatchObject({ key: twap, windowSeconds: 60, value: 8405000000001n });
    expect(c.lastUpdateMs(spot!)).not.toBeNull();
  });

  it("resubscribes a channel on a seq gap", async () => {
    const gaps: [string, number, number][] = [];
    const c = make({ onGap: (ch, e, g) => gaps.push([ch, e, g]) });
    c.subscribeBtc();
    const s = await server.conn(0);
    await s.message(1);
    s.send(update("price.crypto", 10, { symbol: "btcusd", full_accuracy_value: "1", timestamp: 1 }));
    s.send(update("price.crypto", 11, { symbol: "btcusd", full_accuracy_value: "1", timestamp: 2 }));
    s.send(update("price.crypto", 13, { symbol: "btcusd", full_accuracy_value: "1", timestamp: 3 }));
    await s.message(3);
    expect(gaps).toEqual([["price.crypto", 12, 13]]);
    const [, , unsub, resub] = frames(s);
    expect(unsub).toMatchObject({
      op: "unsubscribe",
      subscriptions: [{ channel: "price.crypto", filter: { symbol: "btcusd" } }],
    });
    expect(resub).toMatchObject({
      op: "subscribe",
      subscriptions: [{ channel: "price.crypto", filter: { symbol: "btcusd" } }],
    });
    // The twap channel was left alone.
    expect(s.messages).toHaveLength(4);
  });

  it("stops on 4001 and reconnects (re-auth + resubscribe) on 4003", async () => {
    const stopped: number[] = [];
    const c = make({ onStopped: (code) => stopped.push(code) });
    c.subscribeBtc();
    const s0 = await server.conn(0);
    await s0.message(1);
    s0.socket.close(4003, "rate limited");
    const s1 = await server.conn(1);
    expect(await s1.json(0)).toMatchObject({ op: "auth" });
    expect(await s1.json(1)).toMatchObject({ op: "subscribe" });
    s1.socket.close(4001, "unauthorized");
    await waitFor(() => stopped.length === 1);
    await sleep(60);
    expect(stopped).toEqual([4001]);
    expect(c.state).toBe("stopped");
    expect(server.conns).toHaveLength(2);
  });

  it("throttles operation frames to maxFramesPerSec and splits frames by size", async () => {
    const c = make({ maxFramesPerSec: 3, maxFrameBytes: 120 });
    // Six keys queued before auth: one subscribe operation split into six frames.
    for (let i = 0; i < 6; i++) c.subscribe("price.crypto", { symbol: `s${i}` });
    const s = await server.conn(0);
    await s.message(0);
    const t0 = Date.now();
    await s.message(3);
    await sleep(100);
    expect(s.messages).toHaveLength(1 + 3);
    await s.message(6, 2_000);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    for (const f of frames(s).slice(1)) expect(f.subscriptions).toHaveLength(1);
    for (const m of s.messages) expect(Buffer.byteLength(m)).toBeLessThanOrEqual(120);
  });

  it("enforces the subscription limit and unsubscribes lazily after the linger", async () => {
    const c = make({ maxSubscriptions: 2, lingerMs: 60 });
    c.subscribe("price.crypto", { symbol: "btcusd" });
    c.subscribe("price.crypto", { symbol: "ethusd" });
    expect(() => c.subscribe("price.crypto", { symbol: "solusd" })).toThrow(RangeError);
    const s = await server.conn(0);
    await s.message(1);
    c.subscribe("price.crypto", { symbol: "BTCUSD" }); // same key, ref 2
    c.unsubscribe("price.crypto", { symbol: "btcusd" });
    c.unsubscribe("price.crypto", { symbol: "btcusd" });
    await sleep(30);
    expect(s.messages).toHaveLength(2);
    expect(await s.json(2)).toMatchObject({ op: "unsubscribe", subscriptions: [{ filter: { symbol: "btcusd" } }] });
    expect(c.subscriptions()).toEqual([subscriptionKey("price.crypto", { symbol: "ethusd" })]);
  });

  it("drops a rejected subscription and reports the code", async () => {
    const errors: [string, string | null][] = [];
    server.onMessage = (conn, text) => {
      const f = JSON.parse(text) as Frame;
      if (f.op === "auth") conn.send({ op: "authed", rid: f.rid });
      if (f.op === "subscribe") {
        conn.send({ op: "subscribed", rid: f.rid, channel: "price.crypto" });
        conn.send({ op: "error", rid: f.rid, channel: "price.crypto", code: "bad_filter" });
      }
    };
    const c = make({ onError: (code, key) => errors.push([code, key]) });
    c.subscribe("price.crypto", { symbol: "btcusd" });
    const bad = c.subscribe("price.crypto", { symbol: "nope" });
    await waitFor(() => errors.length === 1);
    expect(errors).toEqual([["bad_filter", bad]]);
    expect(c.subscriptions()).toEqual([subscriptionKey("price.crypto", { symbol: "btcusd" })]);
  });

  it("stops on a fatal auth error and never logs credentials", async () => {
    const { logger, lines } = captureLogger();
    server.onMessage = (conn, text) => {
      const f = JSON.parse(text) as Frame;
      if (f.op === "auth") conn.send({ op: "error", rid: f.rid, code: "auth_invalid" });
    };
    const stopped: number[] = [];
    const c = make({ logger, onStopped: (code) => stopped.push(code) });
    c.subscribeBtc();
    await waitFor(() => stopped.length === 1);
    expect(c.state).toBe("stopped");
    expect(lines.join("\n")).toContain("auth_invalid");
    const out = [...lines, JSON.stringify(c)].join("\n");
    for (const v of Object.values(CREDS)) expect(out).not.toContain(v);
  });
});
