import type { Dispatcher } from "undici";
import { z } from "zod";
import { classifyVenueError } from "../errors.js";
import { HttpTransport } from "../transport.js";
import { GEOBLOCK_URL } from "./constants.js";

/**
 * Geographic restriction check: `GET https://polymarket.com/api/geoblock` →
 * `{ blocked: boolean, ip: string, country: string, region: string }` (checked 2026-09-26).
 * `ip` is returned to the caller but must not be logged at INFO — use `geoblockLogFields`.
 */

export interface GeoblockResult {
  blocked: boolean;
  /** ISO 3166-1 alpha-2 as reported (may be empty). */
  country: string;
  region: string;
  ip: string | null;
}

export class GeoblockFormatError extends Error {
  override readonly name = "GeoblockFormatError";
}

const schema = z.object({
  blocked: z.boolean(),
  country: z.string().nullish(),
  region: z.string().nullish(),
  ip: z.string().nullish(),
});

export function parseGeoblock(body: unknown): GeoblockResult {
  const r = schema.safeParse(body);
  if (!r.success)
    throw new GeoblockFormatError(
      `Malformed geoblock response: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  return {
    blocked: r.data.blocked,
    country: r.data.country ?? "",
    region: r.data.region ?? "",
    ip: r.data.ip ?? null,
  };
}

/** A transport for the geoblock host (`service: "geoblock"`). */
export function geoblockTransport(dispatcher?: Dispatcher): HttpTransport {
  return new HttpTransport({
    origin: new URL(GEOBLOCK_URL).origin,
    service: "geoblock",
    connections: 1,
    dispatcher,
  });
}

type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Asks the venue whether this host's IP is blocked. Accepts a geoblock `HttpTransport` or a `fetch`. */
export async function checkGeoblock(source: HttpTransport | FetchLike, signal?: AbortSignal): Promise<GeoblockResult> {
  if (source instanceof HttpTransport) {
    const res = await source.get(new URL(GEOBLOCK_URL).pathname, undefined, {
      route: "GET /api/geoblock",
      signal,
    });
    return parseGeoblock(res.body);
  }
  const res = await source(GEOBLOCK_URL, { signal, headers: { accept: "application/json" } });
  if (!res.ok)
    throw classifyVenueError({
      status: res.status,
      message: `Geoblock check failed: HTTP ${res.status}`,
    });
  return parseGeoblock(await res.json());
}

/** Countries blocked outright or close-only for the API. `blocked:true` covers the rest (regions, provinces). */
export const RESTRICTED_COUNTRIES: ReadonlySet<string> = new Set([
  "IR",
  "SY",
  "CU",
  "KP",
  "US",
  "GB",
  "FR",
  "DE",
  "IT",
  "PL",
  "BE",
  "AU",
  "SG",
  "TW",
  "TH",
  "RU",
  "BY",
]);

/** `true` when trading from this host is not allowed: blocked, or a close-only country. */
export const geoRestricted = (r: GeoblockResult): boolean =>
  r.blocked || RESTRICTED_COUNTRIES.has(r.country.toUpperCase());

/** Account status message while the host is restricted. */
export const geoblockedMessage = (r: GeoblockResult): string =>
  `Server location is geoblocked (${r.country || "unknown"})`;

/** Loggable fields (no IP). */
export const geoblockLogFields = (r: GeoblockResult) => ({
  blocked: r.blocked,
  country: r.country,
  region: r.region,
});
