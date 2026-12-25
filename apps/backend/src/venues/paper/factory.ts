import type { Logger } from "pino";
import type { Registry } from "prom-client";
import type { EngineConfig } from "../../config/env.js";
import { WorkerPaperVenue } from "./host.js";
import type { PaperVenue } from "./types.js";

export interface PaperVenueDeps {
  /** Venue endpoints of the engine (live Polymarket, or the sim exchange on loopback): the paper book is the external one. */
  endpoints: { marketWsUrl: string; clobUrl: string; gammaUrl: string; dataUrl: string };
  log: Logger;
  registry: Registry;
}

/**
 * The kernel's single switch point for the paper venue. `null` with `PAPER_ENABLED=false`.
 *
 * Every mode (live, `VENUE_MODE=sim`, e2e) runs `WorkerPaperVenue`: the sim exchange in a worker thread with its
 * store in Postgres (epoch-fenced through `paper_meta`), the latency model per `PAPER_LATENCY`, worker restarts,
 * and real EIP-712 signature checks against `PAPER_CONTRACTS`. `InProcessPaperVenue` exists for unit / integration
 * tests only, which pass it to the kernel explicitly (`ownPaperVenue`); nothing here reaches the test-only options
 * (`verifySignatures`, `rateLimits`).
 */
export function createPaperVenue(c: EngineConfig, d: PaperVenueDeps): PaperVenue | null {
  if (!c.PAPER_ENABLED) return null;
  return new WorkerPaperVenue({
    databaseUrl: c.DATABASE_URL,
    databasePassword: c.DATABASE_PASSWORD,
    host: c.PAPER_VENUE_HOST,
    port: c.PAPER_VENUE_PORT,
    latency: c.PAPER_LATENCY,
    marketWsUrl: d.endpoints.marketWsUrl,
    clobUrl: d.endpoints.clobUrl,
    gammaUrl: d.endpoints.gammaUrl,
    dataUrl: d.endpoints.dataUrl,
    log: d.log,
    registry: d.registry,
  });
}
