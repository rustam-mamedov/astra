import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { cachedGet, cacheState, httpGet, writeAtomic } from "./http.js";

/**
 * Telonex: historical Polymarket data as daily Parquet files, one file per asset, channel and UTC day.
 *
 *   GET https://api.telonex.io/v1/availability/polymarket?slug=&outcome=     (public) → asset / market ids, days
 *   GET https://api.telonex.io/v1/downloads/polymarket/{channel}/{YYYY-MM-DD}?slug=&outcome= | ?asset_id=
 *       Authorization: Bearer <key> → 302 to a presigned Parquet URL; 404 = no data that day
 *
 * Channels used: `book_snapshot_25` (a row per change of the top 25 levels), `trades`, and `crypto_prices`
 * (Chainlink ticks Polymarket broadcasts, `asset_id` = `btcusd` …, from 2026-04-02). The key comes from
 * `TELONEX_API_KEY` only and is never written anywhere.
 */

const API = "https://api.telonex.io";

export type TelonexChannel =
  "book_snapshot_5" | "book_snapshot_25" | "book_snapshot_full" | "trades" | "quotes" | "crypto_prices";

export type TelonexIdent = { slug: string; outcome: string } | { assetId: string };

export interface Availability {
  asset_id: string;
  market_id: string;
  slug: string;
  outcome: string;
  outcome_id: number;
  /** `to_date` is exclusive. */
  channels: Record<string, { from_date: string; to_date: string }>;
}

export class TelonexKeyMissing extends Error {
  constructor() {
    super("TELONEX_API_KEY is not set (Telonex downloads need an API key: https://telonex.io)");
  }
}

function identQuery(id: TelonexIdent): URLSearchParams {
  return new URLSearchParams("assetId" in id ? { asset_id: id.assetId } : { slug: id.slug, outcome: id.outcome });
}

function identName(id: TelonexIdent): string {
  return "assetId" in id ? id.assetId : `${id.slug}_${id.outcome}`;
}

export class Telonex {
  constructor(
    private readonly cacheDir: string,
    private readonly key: string | undefined = process.env.TELONEX_API_KEY,
  ) {}

  get hasKey(): boolean {
    return !!this.key;
  }

  /** Public availability of one outcome (cached: a past window's ranges do not change). */
  async availability(slug: string, outcome: string): Promise<Availability | null> {
    const path = join(this.cacheDir, "telonex", "availability", `${slug}_${outcome}.json`);
    try {
      return JSON.parse(await readFile(path, "utf8")) as Availability;
    } catch {
      /* not cached */
    }
    const body = await httpGet(`${API}/v1/availability/polymarket?${identQuery({ slug, outcome })}`);
    if (!body) return null;
    const a = JSON.parse(body.toString("utf8")) as Availability;
    await writeAtomic(path, JSON.stringify(a));
    return a;
  }

  /** The cached Parquet file of one asset-day (downloaded on first use); `null` when Telonex has none. */
  async file(channel: TelonexChannel, date: string, id: TelonexIdent): Promise<string | null> {
    const path = join(this.cacheDir, "telonex", channel, date, `${identName(id)}.parquet`);
    const url = `${API}/v1/downloads/polymarket/${channel}/${date}?${identQuery(id)}`;
    const state = await cacheState(path);
    if (state === "file") return path;
    if (state === "missing") return null;
    if (!this.key) throw new TelonexKeyMissing();
    return cachedGet(url, path, { headers: { Authorization: `Bearer ${this.key}` } });
  }
}
