import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ONE, toDec } from "@astra/shared";
import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  maxUint256,
  multicall3Abi,
  type Hex as ViemHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { GammaClient } from "../src/venues/polymarket/gamma.js";
import { ManualMarketData, startSimExchange } from "../src/venues/sim/exchange/index.js";
import { startReplayServer } from "../src/venues/sim/replay/index.js";
import { SimWallets } from "../src/venues/sim/wallets.js";
import { HttpTransport } from "../src/venues/transport.js";
import type { Address, ClobCredentials, Hex } from "../src/venues/types.js";
import { generateBenchSession, type BenchMarket } from "./session.js";

/**
 * The venue side of the benchmark, in a child process so that its event loop does not share the engine's:
 * the replay server with the generated session and the sim exchange in bench mode (fixed latency, no matching,
 * every n-th order filled). Parent ⇄ child over IPC: `start` → `ready`, then `stop` (or the parent exits).
 *
 * Also a loopback stub of the venue's read side (`upstreamUrl`, see `startUpstream`) — what the
 * production `PolymarketAccounts` (restart trials) and the paper worker (`WorkerPaperVenue`) read beyond the CLOB and
 * the market WS, so neither needs the real Polymarket.
 */
export interface VenueStart {
  type: "start";
  markets: number;
  rate: number;
  durationSec: number;
  latencyMs: number;
  fillEvery: number;
  accounts: number;
}

export interface BenchAccount {
  walletAddress: Address;
  signerAddress: Address;
  privateKey: Hex;
  clobCreds: ClobCredentials;
}

export interface VenueReady {
  type: "ready";
  clobUrl: string;
  userWsUrl: string;
  marketWsUrl: string;
  gammaUrl: string;
  polyboltUrl: string;
  binanceUrl: string;
  /** `startUpstream`: Data API, Polygon JSON-RPC, CLOB `/time` + `/book` (paper worker). */
  upstreamUrl: string;
  markets: BenchMarket[];
  accounts: BenchAccount[];
}

const SELECTOR = {
  balanceOf: "0x70a08231", // ERC-20 balanceOf(address)
  allowance: "0xdd62ed3e", // ERC-20 allowance(address,address)
  isApprovedForAll: "0xe985e9c5", // CTF isApprovedForAll(address,address)
  balanceOf1155: "0x00fdd58e", // CTF balanceOf(address,uint256)
} as const;

const u256 = (v: bigint): ViemHex => encodeAbiParameters([{ type: "uint256" }], [v]);

/**
 * The read side of the venue on loopback, backed by the child's `SimWallets` (the sim exchange's books of the
 * throwaway accounts), in the formats the production clients parse:
 * - Data API `GET /v2/positions` (one page), `/v2/value`, `/v2/resolutions` (none resolve);
 * - Polygon JSON-RPC `eth_call` — Multicall3 `aggregate3` or a direct call: pUSD `balanceOf` = the wallet's cash,
 *   allowances max, CTF approvals true, CTF `balanceOf` = its shares, anything else 0;
 * - CLOB `GET /time` and `GET /book` (proxied to the replay server) for the paper worker's clock sync and book resync.
 */
async function startUpstream(
  wallets: SimWallets,
  replayOrigin: string,
): Promise<{ url: string; close(): Promise<void> }> {
  const call = (data: ViemHex): { success: boolean; returnData: ViemHex } => {
    const sel = data.slice(0, 10);
    const args = `0x${data.slice(10)}` as ViemHex;
    if (sel === SELECTOR.balanceOf) {
      const [owner] = decodeAbiParameters([{ type: "address" }], args);
      return { success: true, returnData: u256(wallets.balance(owner as Address)) };
    }
    if (sel === SELECTOR.allowance) return { success: true, returnData: u256(maxUint256) };
    if (sel === SELECTOR.isApprovedForAll) return { success: true, returnData: u256(1n) };
    if (sel === SELECTOR.balanceOf1155) {
      const [owner, id] = decodeAbiParameters([{ type: "address" }, { type: "uint256" }], args);
      return { success: true, returnData: u256(wallets.shares(owner as Address, id.toString())) };
    }
    return { success: true, returnData: u256(0n) };
  };
  const ethCall = (data: ViemHex): ViemHex => {
    try {
      const d = decodeFunctionData({ abi: multicall3Abi, data });
      if (d.functionName === "aggregate3") {
        const calls = d.args[0] as readonly { callData: ViemHex }[];
        return encodeFunctionResult({
          abi: multicall3Abi,
          functionName: "aggregate3",
          result: calls.map((c) => call(c.callData)),
        });
      }
    } catch {
      // Not a Multicall3 call: a direct contract read.
    }
    return call(data).returnData;
  };
  const rpc = (m: { id?: unknown; method?: string; params?: unknown[] }) => {
    const result =
      m.method === "eth_call"
        ? ethCall(
            (m.params?.[0] as { data?: ViemHex; input?: ViemHex }).data ?? (m.params?.[0] as { input: ViemHex }).input,
          )
        : m.method === "eth_chainId"
          ? "0x89"
          : m.method === "eth_blockNumber"
            ? "0x1"
            : null;
    return { jsonrpc: "2.0", id: m.id ?? null, result };
  };
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const body = (req: IncomingMessage) =>
    new Promise<string>((ok, fail) => {
      let s = "";
      req.setEncoding("utf8");
      req.on("data", (c: string) => (s += c));
      req.on("end", () => ok(s));
      req.on("error", fail);
    });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://bench");
    void (async () => {
      if (req.method === "POST") {
        const m = JSON.parse(await body(req)) as Parameters<typeof rpc>[0] | Parameters<typeof rpc>[0][];
        return json(res, 200, Array.isArray(m) ? m.map(rpc) : rpc(m));
      }
      const user = (url.searchParams.get("user") ?? "0x0000000000000000000000000000000000000000") as Address;
      switch (url.pathname) {
        case "/v2/positions":
          return json(res, 200, {
            data: wallets.positions(user).map((p) => ({
              token_id: p.assetId,
              condition_id: p.conditionId,
              current_size: toDec(p.size),
              avg_price: toDec(p.avgPrice),
              current_price: toDec(p.curPrice),
              current_value: toDec(p.currentValue),
              outcome: p.outcome,
              outcome_index: p.outcomeIndex,
              redeemable: p.redeemable,
              negative_risk: p.negRisk,
              slug: p.slug,
              end_date: p.endDate,
            })),
            pagination: { has_more: false, next_cursor: null },
          });
        case "/v2/value":
          return json(res, 200, {
            data: { value: toDec(wallets.positions(user).reduce((a, p) => a + p.currentValue, 0n)) },
          });
        case "/v2/resolutions":
          return json(res, 200, { data: [] });
        case "/time":
          return json(res, 200, Math.floor(Date.now() / 1000));
        case "/book": {
          const r = await fetch(`${replayOrigin}/book${url.search}`);
          res.writeHead(r.status, { "content-type": "application/json" });
          return res.end(await r.text());
        }
        default:
          return json(res, 404, { error: "not found" });
      }
    })().catch((err: unknown) => json(res, 500, { error: String(err) }));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}

async function start(o: VenueStart): Promise<VenueReady> {
  const session = generateBenchSession({ markets: o.markets, rate: o.rate, durationSec: o.durationSec });
  const replay = await startReplayServer({ records: session.records, speed: 1, loop: true, loopGapMs: 1 });
  const conditionOf = new Map(session.markets.flatMap((m) => m.tokens.map((t) => [t, m.conditionId] as const)));
  const gamma = new GammaClient(new HttpTransport({ origin: replay.gammaUrl, service: "gamma", connections: 1 }));
  const wallets = new SimWallets(1_000_000n * ONE);
  const sim = await startSimExchange({
    wallets,
    marketData: new ManualMarketData().factory,
    lookupMarket: async (tokenId) => {
      const cid = conditionOf.get(tokenId);
      if (!cid) return null;
      for await (const m of gamma.markets({ conditionIds: [cid], limit: 1 })) return m;
      return null;
    },
    // The engine's own limiter keeps it within the Standard tier; the bench measures the engine, not 429 handling.
    rateLimits: false,
    bench: { latencyMs: o.latencyMs, fillEvery: o.fillEvery },
  });
  const accounts: BenchAccount[] = [];
  for (let i = 0; i < o.accounts; i++) {
    // Throwaway keys of this run only (never a real wallet).
    const privateKey = `0x${randomBytes(32).toString("hex")}` as Hex;
    const signerAddress = privateKeyToAccount(privateKey).address;
    const walletAddress = privateKeyToAccount(`0x${randomBytes(32).toString("hex")}`).address;
    const clobCreds: ClobCredentials = {
      apiKey: randomUUID(),
      secret: randomBytes(32).toString("base64url"),
      passphrase: randomBytes(16).toString("hex"),
    };
    wallets.registerKey(clobCreds, signerAddress, walletAddress);
    accounts.push({ walletAddress, signerAddress, privateKey, clobCreds });
  }
  const upstream = await startUpstream(wallets, replay.gammaUrl);
  const close = async () => {
    await upstream.close();
    await sim.close();
    await replay.close();
    process.exit(0);
  };
  process.on("message", (m: { type?: string }) => {
    if (m?.type === "stop") void close();
  });
  process.on("disconnect", () => void close());
  return {
    type: "ready",
    clobUrl: sim.clobUrl,
    userWsUrl: sim.userWsUrl,
    marketWsUrl: replay.marketWsUrl,
    gammaUrl: replay.gammaUrl,
    polyboltUrl: replay.polyboltUrl,
    binanceUrl: replay.binanceUrl,
    upstreamUrl: upstream.url,
    markets: session.markets,
    accounts,
  };
}

process.once("message", (m: VenueStart) => {
  start(m).then(
    (ready) => process.send!(ready),
    (err: unknown) => {
      console.error("bench venue failed:", err);
      process.exit(1);
    },
  );
});
