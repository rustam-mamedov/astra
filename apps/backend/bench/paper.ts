import { randomUUID } from "node:crypto";
import { ONE } from "@astra/shared";
import type { Logger } from "pino";
import { Registry } from "prom-client";
import type { SecretBox } from "../src/crypto/envelope.js";
import type { Db } from "../src/db/client.js";
import * as s from "../src/db/schema.js";
import { HeartbeatChain } from "../src/engine/accounts/heartbeat-chain.js";
import { LatencyRecorder, type LatencySegment, type LatencySink } from "../src/engine/latency.js";
import type { TradingStack } from "../src/engine/trading.js";
import { newPaperKey, PaperAccounts, paperCreds, paperKeyOf } from "../src/venues/paper/account-venue.js";
import { WorkerPaperVenue } from "../src/venues/paper/host.js";
import type { AccountCredentials } from "../src/venues/types.js";
import type { VenueReady } from "./venue.js";

/**
 * Run B of the paper comparison: paper accounts and their venue next to the live profile.
 *
 * - The venue is the production `WorkerPaperVenue` (worker thread, Postgres store, commit queue, latency model,
 *   market refresh). It is constructed here and not by `createPaperVenue`, which takes its endpoints from the engine
 *   configuration: its market WS is the bench replay server, its CLOB `/book` + `/time` and Data API
 *   `/v2/resolutions` the venue child's loopback stub, never the real Polymarket.
 * - Accounts are created the way `AccountService.createPaper` does (row with sealed secrets, `createWallet`,
 *   `registerKey`, `PaperAccounts.open`, `TradingStack.opened(…, "paper")`), so the restart trials' kernel opens them
 *   from the database like production. The load phase has no `AccountService` (neither has the live side): each
 *   paper account gets the production `HeartbeatChain` against `PaperAccounts.heartbeat` and an emulation of the
 *   periodic sync (balances, positions, close-only every `ACCOUNT_SYNC_INTERVAL_MS`, cash into the core).
 */

/** Paper bots per paper account (the live profile's 5); ≤ 4 accounts. */
const PAPER_BOTS_PER_ACCOUNT = 5;
const PAPER_MAX_ACCOUNTS = 4;
/** Every n-th placement of a paper bot takes liquidity (bench strategy `takeEvery`), so the paper venue fills. */
export const PAPER_TAKE_EVERY = 5;
const PAPER_INITIAL_CASH = 1_000_000n * ONE;

export function paperAccountCount(bots: number): number {
  return Math.min(PAPER_MAX_ACCOUNTS, Math.max(1, Math.ceil(bots / PAPER_BOTS_PER_ACCOUNT)));
}

/**
 * Splits the samples of run B: a paper bot's (by `botId`) and a paper account's user-WS trades
 * (`fill_to_accounting`, no bot id: `lastTradeAccount` is set by a wrapper of `core.router.onTrade`, which the
 * trading stack calls right before it records the sample) go to `paper`; everything else — including the frames
 * of the shared market WS, whose callbacks now fan out to the paper bots too — to `live`.
 */
export class SplitLatency implements LatencySink {
  readonly live = new LatencyRecorder();
  readonly paper = new LatencyRecorder();
  readonly paperBots = new Set<string>();
  readonly paperAccounts = new Set<string>();
  lastTradeAccount: string | null = null;

  start(): void {
    this.live.start();
    this.paper.start();
  }

  stop(): void {
    this.live.stop();
    this.paper.stop();
  }

  record(segment: LatencySegment, ns: bigint, botId?: string): void {
    const paper =
      segment === "fill_to_accounting"
        ? this.lastTradeAccount !== null && this.paperAccounts.has(this.lastTradeAccount)
        : botId !== undefined && this.paperBots.has(botId);
    (paper ? this.paper : this.live).record(segment, ns, botId);
  }

  strategyCallback(): void {}

  exchangeRtt(endpoint: string, ns: bigint): void {
    // Paper orders are not timed as venue RTT (`orders.ts`: live accounts only).
    this.live.exchangeRtt(endpoint, ns);
  }

  /** Routes `fill_to_accounting` by account: wraps the router's `onTrade` of this stack. */
  attach(stack: TradingStack): void {
    const router = stack.core.router;
    const onTrade = router.onTrade.bind(router);
    router.onTrade = (accountId, ev) => {
      this.lastTradeAccount = accountId;
      return onTrade(accountId, ev);
    };
  }
}

export interface PaperVenueUrls {
  marketWsUrl: string;
  gammaUrl: string;
  upstreamUrl: string;
}

export function paperVenueUrls(v: VenueReady): PaperVenueUrls {
  return { marketWsUrl: v.marketWsUrl, gammaUrl: v.gammaUrl, upstreamUrl: v.upstreamUrl };
}

/** A production paper venue on the bench's replay data (`PAPER_LATENCY=model`, Standard-tier limits, signatures checked). */
export function benchPaperVenue(databaseUrl: string, urls: PaperVenueUrls, log: Logger): WorkerPaperVenue {
  return new WorkerPaperVenue({
    databaseUrl,
    port: 0,
    latency: "model",
    marketWsUrl: urls.marketWsUrl,
    gammaUrl: urls.gammaUrl,
    clobUrl: urls.upstreamUrl,
    dataUrl: urls.upstreamUrl,
    log,
    // Kept apart from the engine's metrics.
    registry: new Registry(),
  });
}

export interface PaperAccount {
  id: string;
  name: string;
  creds: AccountCredentials;
}

/** Inserts `n` paper accounts as `AccountService.createPaper` does and creates their wallets in the paper venue. */
export async function createPaperAccounts(
  db: Db,
  box: SecretBox,
  venue: WorkerPaperVenue,
  n: number,
): Promise<PaperAccount[]> {
  if (!(await venue.ready(10_000))) throw new Error("paper venue did not start within 10 s");
  const out: PaperAccount[] = [];
  for (let i = 0; i < n; i++) {
    const key = newPaperKey();
    const id = randomUUID();
    const name = `Bench paper ${i + 1}`;
    const clobCreds = paperCreds(key.privateKey);
    await db.insert(s.accounts).values({
      id,
      name,
      kind: "paper",
      platform: "polymarket",
      walletAddress: key.address,
      walletType: "EOA",
      signerAddress: key.address,
      secrets: box.seal(id, {
        privateKey: key.privateKey,
        relayerApiKey: "paper",
        clobCreds: JSON.stringify(clobCreds),
      }),
      secretsMask: { privateKey: "paper", relayerApiKey: "paper" },
      approvalsOk: true,
      status: "connected",
      realCashMicros: PAPER_INITIAL_CASH,
    });
    await venue.createWallet(
      { opId: randomUUID(), requestHash: `bench:${id}` },
      { accountId: id, wallet: key.address, initialCash: PAPER_INITIAL_CASH },
    );
    out.push({
      id,
      name,
      creds: {
        walletAddress: key.address,
        signerAddress: key.address,
        privateKey: key.privateKey,
        relayerApiKey: "paper",
        clobCreds,
      },
    });
  }
  return out;
}

export interface PaperSession {
  heartbeats: { ok: number; failed: number };
  syncs: { ok: number; failed: number };
  stop(): Promise<void>;
}

/**
 * Opens the paper accounts in the trading stack (as `AccountService.openPaper`) and runs their heartbeat chains
 * and the sync emulation until `stop()`.
 */
export async function openPaperAccounts(
  stack: TradingStack,
  venue: WorkerPaperVenue,
  accounts: readonly PaperAccount[],
  syncIntervalMs: number,
  log: Logger,
): Promise<PaperSession> {
  const pa = new PaperAccounts({ venue });
  const heartbeats = { ok: 0, failed: 0 };
  const syncs = { ok: 0, failed: 0 };
  const chains: HeartbeatChain[] = [];
  const handles: { id: string; h: ReturnType<PaperAccounts["open"]> }[] = [];
  for (const a of accounts) {
    await venue.registerKey(paperKeyOf(a.id, a.creds));
    const h = pa.open(a.id, a.creds);
    stack.opened(a.id, h, a.creds, "paper");
    stack.setRealCash(a.id, PAPER_INITIAL_CASH, Date.now());
    stack.state(a.id, { status: "connected", message: null, closedOnly: false });
    const chain = new HeartbeatChain({
      send: async (hid) => {
        const r = await pa.heartbeat(h, hid);
        if (r.accepted) heartbeats.ok++;
        else heartbeats.failed++;
        return r;
      },
      onWarn: (failures, err) =>
        log.warn({ accountId: a.id, failures, err: String(err) }, "bench paper heartbeat failing"),
    });
    chain.start();
    chains.push(chain);
    handles.push({ id: a.id, h });
  }
  const sync = async () => {
    for (const { id, h } of handles) {
      try {
        const readAt = Date.now();
        const [b] = await Promise.all([pa.balances(h), pa.positions(h), pa.closedOnly()]);
        stack.setRealCash(id, b.cash, readAt);
        syncs.ok++;
      } catch (err) {
        syncs.failed++;
        log.warn({ accountId: id, err: String(err) }, "bench paper sync failed");
      }
    }
  };
  // As `AccountService.start`: a first sync right away, then every interval.
  void sync();
  const timer = setInterval(() => void sync(), syncIntervalMs);
  timer.unref();
  return {
    heartbeats,
    syncs,
    stop: async () => {
      clearInterval(timer);
      await Promise.all(chains.map((c) => c.stop()));
      await pa.shutdown();
    },
  };
}
