import { classifyVenueError } from "../venues/errors.js";
import type { MarketResolvedEvent } from "../venues/polymarket/market-ws.js";
import type { Resolution } from "../venues/polymarket/data-api.js";
import { GammaStore } from "../venues/sim/replay/gamma.js";
import type { HttpRequest, HttpResponse, HttpTransport, Query } from "../venues/transport.js";
import type { Hex, VenueMarket } from "../venues/types.js";

/**
 * Gamma of a backtest: the replay server's `GammaStore` (fed by the `gamma` records as their time comes)
 * behind the production `GammaClient`, through a transport that answers in-process. What the catalog sees at
 * virtual time t is what Gamma showed at t: an event exists from its listing, turns `closed` at its `closedTime`.
 */

export function gammaTransport(store: GammaStore): HttpTransport {
  const t = {
    async get<T = unknown>(path: string, query?: Query, extra: Partial<HttpRequest> = {}): Promise<HttpResponse<T>> {
      const url = new URL(path, "http://gamma");
      for (const [k, v] of Object.entries(query ?? {}))
        if (v !== undefined && v !== null) url.searchParams.append(k, String(v));
      const res = store.handle("GET", url);
      const status = res?.status ?? 404;
      if (!res || (status >= 400 && !extra.accept?.includes(status))) {
        throw classifyVenueError({ status, message: `gamma replay: ${status} ${url.pathname}`, body: res?.body });
      }
      return {
        status,
        body: res.body as T,
        headers: {},
        text: "",
        rateLimit: { remaining: null, reset: null, tier: null, warning: false, retryAfterMs: null },
        durationMs: 0,
      };
    },
  };
  return t as unknown as HttpTransport;
}

/**
 * The catalog's Data API `/v2/resolutions` over the tape: a market resolved on the market channel is `resolved`
 * with the winner's payout 1 (Up/Down markets never void here; a voided one would need its Gamma `outcomePrices`).
 */
export function tapeResolutions(
  resolved: ReadonlyMap<string, MarketResolvedEvent>,
  marketOf: (conditionId: string) => Pick<VenueMarket, "tokens"> | undefined,
): (ids: readonly string[]) => Promise<Resolution[]> {
  return async (ids) => {
    const out: Resolution[] = [];
    for (const id of ids) {
      const ev = resolved.get(id.toLowerCase());
      const m = marketOf(id);
      if (!ev?.winningAssetId || !m) continue;
      const idx = m.tokens.findIndex((t) => t.tokenId === ev.winningAssetId);
      if (idx !== 0 && idx !== 1) continue;
      out.push({
        conditionId: id as Hex,
        questionId: null,
        status: "resolved",
        kind: "resolved",
        payouts: idx === 0 ? [1_000_000n, 0n] : [0n, 1_000_000n],
        winnerIndex: idx,
        wasDisputed: false,
        resolvedAt: ev.timestamp,
        lastUpdatedAt: ev.timestamp,
        transactionHash: null,
      });
    }
    return out;
  };
}

export { GammaStore };
