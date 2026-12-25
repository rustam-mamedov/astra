/**
 * Messages between the paper host (`host.ts`, engine thread) and its worker (`worker.ts`). They
 * cross the thread boundary by structured clone: bigint, Map and Set survive, class instances do not (errors travel
 * as `{ code, message }`).
 */
import type { LatencyMode } from "./latency.js";
import type { PaperRuntimeStats } from "./runtime.js";
import type { PaperKey, PaperMarketParams, PaperVenueErrorCode, RttCalibration } from "./types.js";

export interface PaperWorkerData {
  databaseUrl: string;
  databasePassword?: string | undefined;
  host: string;
  /** 0 on the first start in tests; restarts get the port of the first bind. */
  port: number;
  latency: LatencyMode;
  /** The worker's own market WS; `null` = none (every marketable order is refused: market data unavailable). */
  marketWsUrl: string | null;
  /** Upstream REST origins (market state, resolutions, `/book` resync, `/time`); absent = not polled. */
  clobUrl?: string | undefined;
  gammaUrl?: string | undefined;
  dataUrl?: string | undefined;
  mineMs?: number | undefined;
  confirmMs?: number | undefined;
  heartbeatWindowMs?: number | undefined;
  deadManMs?: number | undefined;
  /** Tests: no Standard-tier rate limits. */
  rateLimits?: boolean | undefined;
  /** Tests: accept unsigned orders. */
  verifySignatures?: boolean | undefined;
  statsIntervalMs?: number | undefined;
}

/** The RPCs of `PaperVenue` the worker answers. */
export type PaperRpcMethod =
  | "registerKey"
  | "createWallet"
  | "deposit"
  | "withdraw"
  | "closeWallet"
  | "balances"
  | "positions"
  | "redeemable"
  | "redeem"
  | "tokenBalances";

/** host → worker */
export type ToWorker =
  | { type: "init"; keys: PaperKey[]; markets: PaperMarketParams[]; calibration: RttCalibration | null }
  | { type: "rpc"; id: number; method: PaperRpcMethod; args: unknown[] }
  | { type: "retain"; params: PaperMarketParams[] }
  | { type: "release"; ids: string[] }
  | { type: "params"; params: PaperMarketParams[] }
  | { type: "calibration"; calibration: RttCalibration }
  | { type: "stop" }
  /** Tests: the worker exits inside (`inCommit`, the transaction never commits) or right after its next commit. */
  | { type: "crash"; when: "inCommit" | "afterCommit" };

/** worker → host */
export type FromWorker =
  | {
      type: "listening";
      port: number;
      /** Worker wall clock when the state was restored and the keys loaded (before the listen). */
      restoredAt: number;
      epoch: bigint;
      loaded: {
        wallets: number;
        orders: number;
        trades: number;
        deadMan: string[];
        skipped: number;
        rejectedKeys: number;
      };
    }
  | { type: "rpc"; id: number; ok: true; value: unknown }
  | { type: "rpc"; id: number; ok: false; code: PaperVenueErrorCode | "internal"; message: string }
  | { type: "log"; level: "info" | "warn" | "error"; msg: string; fields?: Record<string, unknown> }
  | { type: "stats"; stats: PaperRuntimeStats }
  | { type: "fatal"; error: string }
  | { type: "stopped" };
