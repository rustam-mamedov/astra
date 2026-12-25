import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { HttpTransport } from "../venues/transport.js";
import type { ProbeContext } from "./context.js";
import { errorText, stats, type LatencyStats, type ProbeResult } from "./result.js";
import { openMarketWs, subscribeMsg } from "./ws-client.js";

/**
 * Latency from this host to the CLOB — TCP connect, TLS handshake, `GET /time` over one keep-alive connection
 * (`latencySamples`, first request reported as cold), WS open and first message after a market subscription.
 * Output: a markdown table; FINDING when HTTP p50 > 60 ms.
 * No account, no orders; money at risk: none.
 */

const P50_LIMIT_MS = 60;

function timeConnect(url: URL, tls: boolean, timeoutMs = 5_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const port = Number(url.port || (url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80));
    const t0 = performance.now();
    const sock = tls
      ? tlsConnect({ host: url.hostname, port, servername: url.hostname, ALPNProtocols: ["http/1.1"] }, () => done())
      : netConnect({ host: url.hostname, port }, () => done());
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`connect timeout after ${timeoutMs} ms`));
    }, timeoutMs);
    function done() {
      clearTimeout(timer);
      const ms = performance.now() - t0;
      sock.destroy();
      resolve(ms);
    }
    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function wsToken(ctx: ProbeContext): Promise<string | null> {
  try {
    if (ctx.options.market) {
      const m = ctx.options.market;
      if (/^0x[0-9a-fA-F]{64}$/.test(m))
        return (await ctx.services.clob.clobMarket(m as `0x${string}`)).tokenIds[0] ?? null;
      return (await ctx.services.gamma.marketBySlug(m))?.tokens[0]?.tokenId ?? null;
    }
    for await (const g of ctx.services.gamma.marketsKeyset(
      { closed: false, active: true },
      { pageSize: 20, max: 50, signal: ctx.signal },
    )) {
      if (g.acceptingOrders && g.tokens[0]) return g.tokens[0].tokenId;
    }
  } catch (err) {
    ctx.log(`latency: no WS token: ${errorText(err)}`);
  }
  return null;
}

const fmt = (s: LatencyStats) => (s.n ? `${s.p50} / ${s.p99}` : "-");

export async function run(ctx: ProbeContext): Promise<ProbeResult> {
  const { endpoints } = ctx.services;
  const clobUrl = new URL(endpoints.clob);
  const https = clobUrl.protocol === "https:";
  const errors: string[] = [];
  const sample = async (n: number, f: () => Promise<number>): Promise<number[]> => {
    const out: number[] = [];
    for (let i = 0; i < n && !ctx.signal.aborted; i++) {
      try {
        out.push(await f());
      } catch (err) {
        if (errors.length < 10) errors.push(errorText(err));
      }
    }
    return out;
  };

  try {
    const g = await ctx.services.geoblock();
    ctx.rec.note("geoblock", { blocked: g.blocked, country: g.country, region: g.region });
  } catch (err) {
    ctx.rec.note("geoblock", { error: errorText(err) });
  }

  const tcp = stats(await sample(ctx.options.connectSamples, () => timeConnect(clobUrl, false)));
  const tls = https ? stats(await sample(ctx.options.connectSamples, () => timeConnect(clobUrl, true))) : null;

  const t = new HttpTransport({ origin: endpoints.clob, service: "clob", connections: 1 });
  let cold: number | null = null;
  let http: LatencyStats;
  try {
    try {
      cold = Number((await t.get("/time")).durationMs.toFixed(2));
    } catch (err) {
      errors.push(`cold GET /time: ${errorText(err)}`);
    }
    http = stats(await sample(ctx.options.latencySamples, async () => (await t.get("/time")).durationMs));
  } finally {
    await t.close();
  }

  const token = await wsToken(ctx);
  const wsOpen: number[] = [];
  const wsFirst: number[] = [];
  const wsClose: unknown[] = [];
  if (token) {
    for (let i = 0; i < ctx.options.connectSamples && !ctx.signal.aborted; i++) {
      const ws = await openMarketWs(endpoints.ws);
      try {
        if (ws.openMs === null) {
          if (errors.length < 10) errors.push(`ws: ${ws.errors[0] ?? ws.close?.code ?? "not opened"}`);
          continue;
        }
        const sent = performance.now();
        let firstAt: number | null = null;
        ws.send(subscribeMsg([token]));
        await ws.until(() => ws.events > 0 && (firstAt ??= performance.now()) > 0, 5_000, ctx.signal);
        wsOpen.push(ws.openMs);
        if (firstAt !== null) wsFirst.push(firstAt - sent);
        if (ws.close) wsClose.push(ws.close);
      } finally {
        ws.terminate();
      }
    }
  } else errors.push("ws: no token to subscribe to");
  const ws = { open: stats(wsOpen), firstMessage: stats(wsFirst) };

  const table = [
    `| metric (ms) | n | p50 / p99 | min | max |`,
    `|---|---|---|---|---|`,
    `| TCP connect | ${tcp.n} | ${fmt(tcp)} | ${tcp.min ?? "-"} | ${tcp.max ?? "-"} |`,
    ...(tls ? [`| TLS handshake (TCP + TLS) | ${tls.n} | ${fmt(tls)} | ${tls.min ?? "-"} | ${tls.max ?? "-"} |`] : []),
    `| HTTP GET /time, cold | 1 | ${cold ?? "-"} | | |`,
    `| HTTP GET /time, keep-alive | ${http.n} | ${fmt(http)} | ${http.min ?? "-"} | ${http.max ?? "-"} |`,
    `| WS open | ${ws.open.n} | ${fmt(ws.open)} | ${ws.open.min ?? "-"} | ${ws.open.max ?? "-"} |`,
    `| WS first message after subscribe | ${ws.firstMessage.n} | ${fmt(ws.firstMessage)} | ${ws.firstMessage.min ?? "-"} | ${ws.firstMessage.max ?? "-"} |`,
  ].join("\n");
  ctx.rec.note("target", { clob: endpoints.clob, ws: endpoints.ws });
  ctx.rec.note("tcp", tcp);
  if (tls) ctx.rec.note("tls", tls);
  ctx.rec.note("http", { cold, keepAlive: http });
  ctx.rec.note("ws", { ...ws, closes: wsClose.slice(0, 5) });
  ctx.rec.note("errors", errors);
  ctx.rec.note("table", table);

  if (http.n === 0) return ctx.rec.finish("FAIL", `No successful GET /time: ${errors[0] ?? "unknown"}`);
  const p50 = http.p50 ?? 0;
  if (p50 > P50_LIMIT_MS) return ctx.rec.finish("FINDING", `HTTP p50 ${p50} ms > ${P50_LIMIT_MS} ms\n${table}`);
  return ctx.rec.finish(
    ws.open.n === 0 ? "FINDING" : "PASS",
    `HTTP p50 ${p50} ms, p99 ${http.p99} ms${ws.open.n === 0 ? "; WS not measured" : ""}\n${table}`,
  );
}
