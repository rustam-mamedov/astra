import WebSocket from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { venueMetrics } from "../metrics.js";
import { backoffDelay, DropReporter, ResilientWs, type ResilientWsOptions, type WsState } from "./resilient-ws.js";
import { captureLogger, sleep, TestWsServer, waitFor } from "./test-server.js";

let server: TestWsServer;
const clients: ResilientWs[] = [];

beforeEach(async () => {
  server = await TestWsServer.start();
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await server.close();
});

function make(over: Partial<ResilientWsOptions> = {}): ResilientWs {
  const ws = new ResilientWs({ name: "t", url: server.url, backoff: { initialMs: 10, maxMs: 50 }, ...over });
  clients.push(ws);
  return ws;
}

describe("backoffDelay", () => {
  it("grows exponentially from 100 ms, capped at 5 s, with jitter in [cap/2, cap]", () => {
    expect(backoffDelay(0, 100, 5_000, () => 0)).toBe(100);
    expect(backoffDelay(0, 100, 5_000, () => 1)).toBe(100);
    expect(backoffDelay(3, 100, 5_000, () => 0)).toBe(400);
    expect(backoffDelay(3, 100, 5_000, () => 1)).toBe(800);
    expect(backoffDelay(20, 100, 5_000, () => 0)).toBe(2_500);
    expect(backoffDelay(20, 100, 5_000, () => 0.999)).toBeLessThanOrEqual(5_000);
    expect(backoffDelay(1_000, 100, 5_000, () => 1)).toBe(5_000);
  });
});

describe("DropReporter", () => {
  it("counts every drop and logs WARN at most once per interval with the drop count", async () => {
    const { Registry } = await import("prom-client");
    const registry = new Registry();
    const metrics = venueMetrics(registry);
    const warns: { obj: Record<string, unknown>; msg?: string }[] = [];
    const logger = {
      debug() {},
      info() {},
      error() {},
      warn: (obj: object, msg?: string) => warns.push({ obj: obj as Record<string, unknown>, msg }),
    };
    let now = 1_000_000;
    const r = new DropReporter("user", logger, metrics, 60_000, () => now);
    r.drop({ event: "trade" }, "user ws event dropped");
    for (let i = 0; i < 5; i++) {
      now += 10_000;
      r.drop({ event: "order" }, "user ws event dropped");
    }
    expect(warns).toHaveLength(1);
    expect(warns[0]).toEqual({ obj: { ws: "user", event: "trade", dropped: 1 }, msg: "user ws event dropped" });
    now += 10_000; // 60 s after the first WARN
    r.drop({ event: "order" }, "user ws event dropped");
    expect(warns).toHaveLength(2);
    expect(warns[1]!.obj.dropped).toBe(6);
    const counter = await registry.getSingleMetric("astra_ws_events_dropped_total")!.get();
    expect(counter.values.find((v) => v.labels.ws === "user")?.value).toBe(7);
  });
});

describe("ResilientWs", () => {
  it("reconnects with backoff after the server drops it and runs onOpen again (resubscribe hook)", async () => {
    const metrics = venueMetrics();
    const states: WsState[] = [];
    const opens: number[] = [];
    const closes: number[] = [];
    const ws = make({
      metrics,
      onOpen: () => {
        opens.push(Date.now());
        ws.send("subscribe");
      },
      onClose: (code) => closes.push(code),
      onStateChange: (s) => states.push(s),
    });
    ws.start();
    const c0 = await server.conn(0);
    expect(await c0.message(0)).toBe("subscribe");
    c0.socket.close(4002, "bye");
    const c1 = await server.conn(1);
    expect(await c1.message(0)).toBe("subscribe");
    expect(closes).toEqual([4002]);
    expect(states).toEqual(["connecting", "open", "reconnecting", "open"]);
    expect(ws.connectionCount).toBe(2);
    expect((await metrics.wsReconnects.get()).values[0]?.value).toBe(1);
    expect((await metrics.wsConnected.get()).values[0]?.value).toBe(1);
  });

  it("keeps backing off while the server is unreachable", async () => {
    const created: number[] = [];
    const ws = make({
      url: "ws://127.0.0.1:1/ws",
      random: () => 0,
      backoff: { initialMs: 10, maxMs: 40 },
      createSocket: (url, opts) => {
        created.push(Date.now());
        return new WebSocket(url, opts);
      },
    });
    ws.start();
    await waitFor(() => created.length >= 4, 2_000);
    const gaps = created.slice(1).map((t, i) => t - created[i]!);
    // 10, 10 (cap 20 / 2), 20 (cap 40 / 2): non-decreasing and at least the initial delay.
    expect(gaps[0]).toBeGreaterThanOrEqual(9);
    expect(gaps[2]).toBeGreaterThanOrEqual(19);
    expect(ws.state).not.toBe("open");
  });

  it("sends PING every interval, swallows PONG and reconnects after 2 missed pongs", async () => {
    const received: string[] = [];
    let answer = true;
    server.onMessage = (conn, text) => {
      if (text === "PING") {
        if (answer) conn.send("PONG");
        return true;
      }
    };
    const ws = make({
      keepalive: { kind: "text", ping: "PING", pong: "PONG", intervalMs: 20, maxMissed: 2 },
      onMessage: (t) => received.push(t),
    });
    ws.start();
    await server.conn(0);
    await sleep(120);
    expect(server.conns).toHaveLength(1);
    expect(received).toEqual([]);
    answer = false;
    const t0 = Date.now();
    await server.conn(1, 1_000);
    // Ping at t, missed at t+20 (1), t+40 (2) → terminate.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(35);
  });

  it("recycles a silent connection with frame keepalive", async () => {
    const ws = make({ keepalive: { kind: "frames", silenceMs: 60 } });
    ws.start();
    await server.conn(0);
    await server.conn(1, 1_000);
    expect(server.conns[0]!.closed).toBe(true);
  });

  it("stops for good when the close policy says so (4001)", async () => {
    const stopped: number[] = [];
    const ws = make({
      closePolicy: (code) => (code === 4001 ? { action: "stop" } : undefined),
      onStopped: (code) => stopped.push(code),
    });
    ws.start();
    (await server.conn(0)).socket.close(4001, "unauthorized");
    await waitFor(() => stopped.length === 1);
    await sleep(80);
    expect(ws.state).toBe("stopped");
    expect(server.conns).toHaveLength(1);
  });

  it("honours a policy delay (4003-style) and reconnects", async () => {
    const ws = make({ closePolicy: (code) => (code === 4003 ? { action: "reconnect", delayMs: 60 } : undefined) });
    ws.start();
    const c0 = await server.conn(0);
    const t0 = Date.now();
    c0.socket.close(4003, "rate");
    await server.conn(1);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
  });

  it("closes gracefully without reconnecting; send is refused when closed or oversized", async () => {
    const ws = make({ maxSendBytes: 8 });
    ws.start();
    const c0 = await server.conn(0);
    await waitFor(() => ws.isOpen);
    expect(ws.send("0123456789")).toBe(false);
    expect(ws.send("ok")).toBe(true);
    expect(await c0.message(0)).toBe("ok");
    await ws.close();
    expect(ws.state).toBe("stopped");
    expect(ws.send("x")).toBe(false);
    await expect(ws.sendAsync("x")).rejects.toThrow("not connected");
    await sleep(50);
    expect(server.conns).toHaveLength(1);
  });

  it("uses the injected socket factory and re-evaluates a url function per connect", async () => {
    let n = 0;
    const urls: string[] = [];
    const ws = make({
      url: () => `${server.url}?n=${n++}`,
      createSocket: (url, opts) => {
        urls.push(url);
        expect(opts.perMessageDeflate).toBe(false);
        return new WebSocket(url, opts);
      },
    });
    ws.start();
    (await server.conn(0)).socket.terminate();
    await server.conn(1);
    expect(urls).toEqual([`${server.url}?n=0`, `${server.url}?n=1`]);
    expect(server.conns.map((c) => c.path)).toEqual(["/ws?n=0", "/ws?n=1"]);
  });

  it("parses JSON losslessly and never logs sent frames", async () => {
    const { logger, lines } = captureLogger();
    const values: unknown[] = [];
    const ws = make({ logger, onJson: (v) => values.push(v) });
    ws.start();
    const c0 = await server.conn(0);
    await waitFor(() => ws.isOpen);
    ws.send('{"auth":{"secret":"s3cr3t"}}');
    c0.send('{"price":0.1,"n":7}');
    await waitFor(() => values.length === 1);
    expect(values[0]).toEqual({ price: "0.1", n: 7 });
    c0.socket.terminate();
    await server.conn(1);
    expect(lines.join("\n")).not.toContain("s3cr3t");
  });

  it("reconnect() drops the socket and connects again", async () => {
    const onOpen = vi.fn();
    const ws = make({ onOpen });
    ws.start();
    await server.conn(0);
    await waitFor(() => onOpen.mock.calls.length === 1);
    ws.reconnect("test");
    await server.conn(1);
    await waitFor(() => onOpen.mock.calls.length === 2);
  });
});
