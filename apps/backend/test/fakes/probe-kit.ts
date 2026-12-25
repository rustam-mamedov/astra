import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress } from "viem";
import type { ProbeOptions } from "../../src/probes/context.js";
import type { ProbeResult } from "../../src/probes/result.js";
import { main } from "../../src/probes/run.js";
import type { OnchainClient } from "../../src/venues/polymarket/onchain.js";
import type { FakeMarket } from "./fake-clob.js";
import type { ProbeVenue } from "./probe-services.js";

/** Test helpers for the probe dry-runs (imported by `*.test.ts` only). */

export const CHEAP: FakeMarket = {
  conditionId: `0x${"cd".repeat(32)}`,
  tokens: [
    "1111111111111111111111111111111111111111111111111111111111111111111111111111",
    "2222222222222222222222222222222222222222222222222222222222222222222222222222",
  ],
  tickSize: "0.01",
  minOrderSize: "5",
  negRisk: false,
  bids: [{ price: "0.10", size: "100" }],
  asks: [{ price: "0.15", size: "200" }],
  fee: { rate: "0.07", exponent: 1 },
};

export const FAST: Partial<Omit<ProbeOptions, "maxRiskMicros">> = {
  pollMs: 20,
  pollTimeoutMs: 1_000,
  latencySamples: 5,
  connectSamples: 2,
  p3Samples: 3,
  p5AgesSec: [5, 3600],
  p8Sizes: [2, 4, 8],
  p8WaitMs: 300,
  p1WatchMs: 300,
  p2WaitMs: 700,
  p2HeartbeatMs: 100,
  scanMarkets: 10,
};

/** Market WS fake: PONG, one `book` per subscribed asset, closes (1009) on more than `maxPerMessage` at once. */
export function wireMarketWs(v: ProbeVenue, maxPerMessage = Infinity): void {
  v.ws.onMessage = (conn, text) => {
    if (text === "PING") {
      conn.send("PONG");
      return true;
    }
    const msg = JSON.parse(text) as { assets_ids?: string[] };
    const assets = msg.assets_ids ?? [];
    if (assets.length > maxPerMessage) {
      conn.socket.close(1009, "too many assets");
      return true;
    }
    conn.send(assets.map((a) => ({ event_type: "book", asset_id: a, market: CHEAP.conditionId, bids: [], asks: [] })));
    return true;
  };
}

export interface RunOutput {
  code: number;
  stdout: string[];
  stderr: string[];
  results: ProbeResult[];
  files: string[];
  /** Everything the run printed or wrote. */
  everything: string;
}

export async function runCli(
  v: ProbeVenue,
  args: string[],
  o: {
    env?: NodeJS.ProcessEnv;
    options?: Partial<Omit<ProbeOptions, "maxRiskMicros">>;
    onSignal?: (h: (s: NodeJS.Signals) => void) => () => void;
    exit?: (c: number) => void;
    onchain?: OnchainClient;
  } = {},
): Promise<RunOutput> {
  const out = await mkdtemp(join(tmpdir(), "astra-probes-"));
  const stdout: string[] = [];
  const stderr: string[] = [];
  try {
    const code = await main([...args, "--out", out, ...v.urlFlags], {
      env: o.env ?? v.env,
      stdout: (l) => stdout.push(l),
      stderr: (l) => stderr.push(l),
      options: { ...FAST, ...o.options },
      onSignal: o.onSignal,
      exit: o.exit,
      signalGraceMs: 50,
      onchain: o.onchain,
    });
    const files = (await readdir(out)).sort();
    const texts = await Promise.all(files.map((f) => readFile(join(out, f), "utf8")));
    return {
      code,
      stdout,
      stderr,
      results: texts.map((t) => JSON.parse(t) as ProbeResult),
      files,
      everything: [...stdout, ...stderr, ...texts].join("\n"),
    };
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

/** Polygon reads of the smoke against the FakeClob balances: a deployed wallet with every approval set. */
export function fakeOnchain(v: ProbeVenue): OnchainClient {
  const pusd = async () => v.clob.balances.get(`${getAddress(v.wallet)}:COLLATERAL:`) ?? 0n;
  const approvals = {
    collateral: { exchange: 1n, negRiskExchange: 1n },
    ctf: { exchange: true, negRiskExchange: true, ctfAdapter: true, negRiskAdapter: true },
    ok: true,
  };
  const stub = {
    getCode: async () => "0x01",
    contractOwner: async () => v.signer,
    pusdBalance: pusd,
    balancesAndApprovals: async () => ({ cash: await pusd(), approvals }),
  };
  return stub as unknown as OnchainClient;
}
